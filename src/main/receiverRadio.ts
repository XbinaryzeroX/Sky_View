// "Your radio receiver": the customer's saved stream channels and the relay that plays them at
// app://atlas/receiver-stream/<channel id>. This is the third reviewed direct network path in the main process (after the
// Lemmy image loader and the Radio Browser relay). It is the opposite of the Radio Browser relay: it connects only to the
// literal private IPv4 address the customer saved (no DNS, so nothing can rebind), follows no redirects (one could leave
// the network), passes through audio types only, sends no cookies or credentials, and allows a few streams at a time.

import { randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { isAudioType } from '../shared/radio';
import { MAX_RECEIVER_CHANNELS, parseReceiverChannels, RECEIVER_ID, RECEIVER_META_KEY, receiverUrlProblem, validFrequency, type ReceiverChannel, type ReceiverChannelInput } from '../shared/receiverRadio';
import { cleanText } from '../shared/normalize';

// Scanner listening runs for hours; the cap only bounds a stream someone forgot about.
const MAX_STREAM_MS = 12 * 3600_000;
const MAX_OPEN_STREAMS = 4;
const CONNECT_TIMEOUT_MS = 10_000;

export interface ReceiverStore {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export function createReceiverRadio(store: ReceiverStore, userAgent: () => string) {
  let open = 0;
  const list = (): ReceiverChannel[] => parseReceiverChannels(store.getMeta(RECEIVER_META_KEY));
  const write = (channels: ReceiverChannel[]) => store.setMeta(RECEIVER_META_KEY, JSON.stringify(channels));

  function save(input: ReceiverChannelInput): ReceiverChannel[] {
    const label = cleanText(input.label, 60);
    if (!label) throw new Error('Give the channel a name.');
    const problem = receiverUrlProblem(input.url.trim());
    if (problem) throw new Error(problem);
    if (!validFrequency(input.frequencyMhz)) throw new Error('Enter the frequency in MHz between 0.1 and 3000, or leave it empty.');
    const channels = list();
    const frequencyMhz = input.frequencyMhz === null ? null : Math.round(input.frequencyMhz * 10000) / 10000;
    if (input.id) {
      const i = channels.findIndex((c) => c.id === input.id);
      if (i < 0) throw new Error('That channel no longer exists.');
      channels[i] = { id: input.id, label, url: input.url.trim(), kind: input.kind, frequencyMhz };
    } else {
      if (channels.length >= MAX_RECEIVER_CHANNELS) throw new Error(`You can save up to ${MAX_RECEIVER_CHANNELS} channels. Remove one first.`);
      channels.push({ id: `rx-${randomBytes(6).toString('hex')}`, label, url: input.url.trim(), kind: input.kind, frequencyMhz });
    }
    write(channels);
    return channels;
  }

  function remove(id: string): ReceiverChannel[] {
    const channels = list().filter((c) => c.id !== id);
    write(channels);
    return channels;
  }

  function connect(url: string, signal: AbortSignal | null): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      // Re-checked at connect time: the stored value is trusted no more than the renderer that saved it.
      if (receiverUrlProblem(url)) { reject(new Error('refused')); return; }
      const u = new URL(url);
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
        method: 'GET',
        headers: { 'User-Agent': userAgent(), 'Icy-MetaData': '0', Accept: 'audio/*' },
        timeout: CONNECT_TIMEOUT_MS,
        signal: signal ?? undefined,
      });
      req.on('response', resolve);
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  /** Why a response cannot be played, or null when it is an audio stream. */
  function refusal(res: IncomingMessage): string | null {
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) return 'The receiver redirected to another address. Save the final stream address instead.';
    if (status === 401 || status === 403) return 'The receiver asked for a password. Password-protected streams are not supported.';
    if (status === 404) return 'The receiver has no stream at that address. Check the mount point (the part after the port).';
    if (status !== 200) return `The receiver answered HTTP ${status}.`;
    if (!isAudioType(res.headers['content-type'] ?? null)) return 'The receiver answered, but not with audio. Use the stream address, not its web page.';
    return null;
  }

  const failure = (e: unknown) => {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ECONNREFUSED' ? 'Nothing is listening at that address and port. Is the stream server running?'
      : (e as Error).message === 'timeout' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT' ? 'The receiver did not answer. Check that it is switched on and on this network.'
      : /certificate|self[- ]signed/i.test((e as Error).message) ? 'The receiver’s HTTPS certificate is not trusted. Use its http:// address on your own network.'
      : 'The receiver could not be reached.';
  };

  /** Connects, checks for audio and disconnects. Messages never contain the address. */
  async function test(id: string): Promise<{ ok: boolean; message: string }> {
    const c = list().find((x) => x.id === id);
    if (!c) return { ok: false, message: 'That channel no longer exists.' };
    try {
      const res = await connect(c.url, AbortSignal.timeout(CONNECT_TIMEOUT_MS + 2000));
      const why = refusal(res);
      const type = String(res.headers['content-type'] ?? '').split(';')[0];
      res.destroy();
      return why ? { ok: false, message: why } : { ok: true, message: `Connected. The receiver is sending audio (${type || 'unknown type'}).` };
    } catch (e) {
      return { ok: false, message: failure(e) };
    }
  }

  /** Answers app://atlas/receiver-stream/<id>. */
  async function relay(id: string, signal: AbortSignal | null): Promise<Response> {
    if (!RECEIVER_ID.test(id)) return new Response('Not found', { status: 404 });
    const c = list().find((x) => x.id === id);
    if (!c) return new Response('That channel no longer exists.', { status: 404 });
    if (open >= MAX_OPEN_STREAMS) return new Response('Too many receiver streams are open.', { status: 429 });
    let res: IncomingMessage;
    try { res = await connect(c.url, signal); } catch (e) { return new Response(failure(e), { status: 502 }); }
    const why = refusal(res);
    if (why) { res.destroy(); return new Response(why, { status: 502 }); }
    open++;
    const timer = setTimeout(() => res.destroy(), MAX_STREAM_MS);
    res.on('close', () => { clearTimeout(timer); open--; });
    signal?.addEventListener('abort', () => res.destroy(), { once: true });
    const type = String(res.headers['content-type'] ?? 'audio/mpeg').split(';')[0];
    return new Response(Readable.toWeb(res) as ReadableStream, { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }

  return { list, save, remove, test, relay };
}

export type ReceiverRadio = ReturnType<typeof createReceiverRadio>;
