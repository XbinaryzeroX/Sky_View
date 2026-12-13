// The customer's own USB radio dongle, through rtl_tcp: one TCP connection to the literal private or loopback IPv4
// address the customer saved (no DNS, nothing on the internet), tuned by rtl_tcp commands. The I/Q samples are
// demodulated here (shared/demod.ts) and the audio is served once, to one listener, at
// app://atlas/dongle-stream/<token> as raw 16 kHz signed 16-bit mono. This is the fourth reviewed direct network
// path in the main process (after the Lemmy image loader, the Radio Browser relay and the receiver relay).

import { randomBytes } from 'node:crypto';
import { Socket } from 'node:net';
import { Demodulator } from '../shared/demod';
import {
  DEFAULT_DONGLE, DONGLE_META_KEY, DONGLE_SAMPLE_RATE, DONGLE_TOKEN, DONGLE_TUNE_OFFSET_HZ, dongleHostProblem, dongleSettingsSchema, dongleTuneSchema,
  parseDongleSettings, parseRtlHeader, tuneCommands, type DongleSettings, type DongleStatus, type DongleTune,
} from '../shared/dongle';

const CONNECT_TIMEOUT_MS = 6_000;
const MAX_SESSION_MS = 12 * 3600_000;

export interface DongleStore {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export interface DongleDeps {
  /** Replaced in tests. */
  connect?: (host: string, port: number) => Socket;
  onChange?: () => void;
}

function failure(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ECONNREFUSED') return 'Nothing is listening at that address and port. Start rtl_tcp on that computer and try again.';
  if (code === 'EHOSTUNREACH' || code === 'ETIMEDOUT' || (e as Error)?.message === 'timeout') return 'The computer running rtl_tcp did not answer. Check that it is on and on this network.';
  if ((e as Error)?.message === 'not-rtl') return 'Something answered, but it is not rtl_tcp.';
  if ((e as Error)?.message === 'busy') return 'rtl_tcp accepts one client at a time and another program is connected to it.';
  return 'The dongle could not be reached.';
}

export function createDongle(store: DongleStore, deps: DongleDeps = {}) {
  const connect = deps.connect ?? ((host: string, port: number) => new Socket().connect({ host, port, family: 4 }));
  let socket: Socket | null = null;
  let tuner: string | null = null;
  let demod: Demodulator | null = null;
  let tune: DongleTune | null = null;
  let token: string | null = null;
  let error: string | null = null;
  let listener: ReadableStreamDefaultController<Uint8Array> | null = null;
  let sessionTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEmit = 0;

  const settings = () => parseDongleSettings(store.getMeta(DONGLE_META_KEY));

  function status(): DongleStatus {
    return { configured: settings().configured, connected: !!socket && !!tuner, tuner, mhz: tune?.mhz ?? null, mode: tune?.mode ?? null, label: tune?.label ?? null,
      levelDb: demod?.levelDb ?? null, squelchOpen: demod?.squelchOpen ?? false, error };
  }

  const changed = (force = false) => {
    const now = Date.now();
    // The level meter changes constantly; tell the renderer at most twice a second.
    if (!force && now - lastEmit < 500) return;
    lastEmit = now;
    deps.onChange?.();
  };

  function save(value: DongleSettings): DongleStatus {
    const s = dongleSettingsSchema.parse(value);
    const problem = dongleHostProblem(s.host);
    if (problem) throw new Error(problem);
    store.setMeta(DONGLE_META_KEY, JSON.stringify(s));
    // New settings apply on the next tune; a running session keeps its connection until then.
    return status();
  }

  function disconnect(reason: string | null): void {
    if (sessionTimer) clearTimeout(sessionTimer);
    sessionTimer = null;
    const s = socket;
    socket = null; tuner = null; demod = null;
    s?.destroy();
    if (listener) { try { listener.close(); } catch { /* already closed */ } }
    listener = null;
    token = null;
    error = reason;
    changed(true);
  }

  /** Opens the TCP connection and reads rtl_tcp's 12-byte greeting. */
  function open(s: DongleSettings): Promise<{ sock: Socket; tuner: string; rest: Buffer }> {
    return new Promise((resolve, reject) => {
      // Re-checked at connect time: the stored value is trusted no more than the renderer that saved it.
      if (dongleHostProblem(s.host)) { reject(new Error('refused')); return; }
      const sock = connect(s.host, s.port);
      let head = Buffer.alloc(0);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, CONNECT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        if (head.length < 12) return;
        clearTimeout(timer);
        sock.off('data', onData);
        sock.off('error', onError);
        sock.off('close', onClose);
        const parsed = parseRtlHeader(head.subarray(0, 12));
        if (!parsed) { sock.destroy(); reject(new Error('not-rtl')); return; }
        resolve({ sock, tuner: parsed.tuner, rest: head.subarray(12) });
      };
      const onError = (e: Error) => { clearTimeout(timer); reject(e); };
      // rtl_tcp closes a second client straight away.
      const onClose = () => { clearTimeout(timer); reject(new Error('busy')); };
      sock.on('data', onData);
      sock.once('error', onError);
      sock.once('close', onClose);
    });
  }

  /** Connects, reads the greeting and disconnects. Messages never contain the address. */
  async function test(): Promise<{ ok: boolean; message: string }> {
    const { settings: s, configured } = settings();
    if (!configured) return { ok: false, message: 'Save the dongle settings first.' };
    if (socket) return { ok: true, message: `Connected to rtl_tcp (${tuner ?? 'unknown'} tuner), tuned to ${tune?.mhz.toFixed(3)} MHz.` };
    try {
      const c = await open(s);
      c.sock.destroy();
      return { ok: true, message: `rtl_tcp answered. Tuner: ${c.tuner}.` };
    } catch (e) {
      return { ok: false, message: failure(e) };
    }
  }

  /** Tunes to a channel (connecting first if needed) and returns the token to play it at. */
  async function tuneTo(value: DongleTune): Promise<{ token: string; status: DongleStatus }> {
    const t = dongleTuneSchema.parse(value);
    const { settings: s, configured } = settings();
    if (!configured) throw new Error('Set up your dongle on the Radio page (Your receiver) first.');
    if (!socket) {
      let c: Awaited<ReturnType<typeof open>>;
      try { c = await open(s); } catch (e) { error = failure(e); changed(true); throw new Error(error); }
      socket = c.sock; tuner = c.tuner; error = null;
      socket.on('data', onSamples);
      socket.on('error', () => disconnect('The connection to rtl_tcp failed.'));
      socket.on('close', () => { if (socket === c.sock) disconnect('rtl_tcp closed the connection.'); });
      sessionTimer = setTimeout(() => disconnect('The dongle stopped after 12 hours.'), MAX_SESSION_MS);
    }
    tune = { ...t, mhz: Math.round(t.mhz * 1e4) / 1e4 };
    odd = null;
    demod = new Demodulator({ inputRate: DONGLE_SAMPLE_RATE, shiftHz: -DONGLE_TUNE_OFFSET_HZ, mode: t.mode, squelch: s.squelch });
    for (const cmd of tuneCommands(s, tune.mhz * 1e6)) socket.write(cmd);
    // A new token per tune: an old player cannot keep the new channel's audio.
    if (listener) { try { listener.close(); } catch { /* closed */ } }
    listener = null;
    token = `dg-${randomBytes(8).toString('hex')}`;
    changed(true);
    return { token, status: status() };
  }

  let odd: number | null = null;
  function onSamples(chunk: Buffer): void {
    // Nobody listening: drop samples rather than queue them.
    if (!demod || !listener) return;
    // Keep I and Q paired across TCP chunk boundaries.
    if (odd !== null) { chunk = Buffer.concat([Buffer.from([odd]), chunk]); odd = null; }
    if (chunk.length & 1) { odd = chunk[chunk.length - 1]; chunk = chunk.subarray(0, chunk.length - 1); }
    const pcm = demod.process(chunk);
    if (pcm.length) {
      try { listener.enqueue(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)); } catch { listener = null; }
    }
    changed();
  }

  /** Answers app://atlas/dongle-stream/<token>: one listener, for the current tune only. */
  function relay(id: string, signal: AbortSignal | null): Response {
    if (!DONGLE_TOKEN.test(id) || id !== token || !socket) return new Response('This dongle channel is no longer tuned. Tune again.', { status: 404 });
    if (listener) { try { listener.close(); } catch { /* closed */ } }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { listener = controller; },
      cancel() { if (token === id) stop(); },
    }, { highWaterMark: 64 });
    signal?.addEventListener('abort', () => { if (token === id) stop(); }, { once: true });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Audio-Format': 's16le;rate=16000;channels=1' } });
  }

  function stop(): DongleStatus {
    disconnect(null);
    tune = null;
    return status();
  }

  function get(): { settings: DongleSettings; status: DongleStatus } {
    const s = settings();
    return { settings: s.configured ? s.settings : DEFAULT_DONGLE, status: status() };
  }

  return { get, save, test, tune: tuneTo, stop, relay, status };
}

export type Dongle = ReturnType<typeof createDongle>;
