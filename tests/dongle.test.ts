import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createDongle } from '../src/main/dongle';
import {
  aviationMode, DONGLE_META_KEY, DONGLE_SAMPLE_RATE, DONGLE_TUNE_OFFSET_HZ, dongleCanTune, dongleHostProblem, parseDongleSettings, parseRtlHeader, RTL_CMD,
  rtlCommand, tuneCommands,
} from '../src/shared/dongle';
import { synthIq, tonePower } from './dsp-helpers';

describe('rtl_tcp protocol', () => {
  it('encodes commands as one byte and a big-endian 32-bit value', () => {
    expect([...rtlCommand(RTL_CMD.frequency, 119_100_000)]).toEqual([0x01, 0x07, 0x19, 0x52, 0x60]);
    expect([...rtlCommand(RTL_CMD.ppm, -12)]).toEqual([0x05, 0xff, 0xff, 0xff, 0xf4]);
  });

  it('tunes above the channel and sets the sample rate, correction and gain', () => {
    const cmds = tuneCommands({ host: '127.0.0.1', port: 1234, gainDb: 33.8, ppm: 3, squelch: true }, 119_100_000).map((c) => [c[0], new DataView(c.buffer).getUint32(1)]);
    expect(cmds).toEqual([[0x02, DONGLE_SAMPLE_RATE], [0x05, 3], [0x08, 0], [0x03, 1], [0x04, 338], [0x01, 119_100_000 + DONGLE_TUNE_OFFSET_HZ]]);
    expect(tuneCommands({ host: '127.0.0.1', port: 1234, gainDb: null, ppm: 0, squelch: true }, 1e8).map((c) => c[0])).toEqual([0x02, 0x05, 0x08, 0x03, 0x01]);
  });

  it('reads the greeting and refuses anything else', () => {
    const head = new Uint8Array([0x52, 0x54, 0x4c, 0x30, 0, 0, 0, 5, 0, 0, 0, 29]);
    expect(parseRtlHeader(head)).toEqual({ tuner: 'R820T', gainSteps: 29 });
    expect(parseRtlHeader(new TextEncoder().encode('HTTP/1.1 200'))).toBeNull();
  });

  it('accepts only loopback and private IPv4 literals', () => {
    for (const ok of ['127.0.0.1', '192.168.1.20', '10.0.0.5', '172.20.1.1']) expect(dongleHostProblem(ok)).toBeNull();
    for (const bad of ['8.8.8.8', 'localhost', '192.168.1.300', '172.32.0.1', '0.0.0.0']) expect(dongleHostProblem(bad)).not.toBeNull();
    expect(parseDongleSettings('{"host":"8.8.8.8","port":1234,"gainDb":null,"ppm":0,"squelch":true}').configured).toBe(false);
    expect(parseDongleSettings('not json').configured).toBe(false);
  });

  it('picks AM for air-traffic bands and knows what a dongle can tune', () => {
    expect(aviationMode(119.1)).toBe('am');
    expect(aviationMode(243)).toBe('am');
    expect(aviationMode(156.8)).toBe('nfm');
    expect(dongleCanTune(118.7)).toBe(true);
    expect(dongleCanTune(8.891)).toBe(false);
  });
});

/** A stand-in for rtl_tcp: greeting, records commands, streams 8-bit I/Q of an AM tone on the tuned channel. */
function fakeRtlTcp(): Promise<{ server: Server; port: number; commands: [number, number][]; clients: () => number }> {
  const commands: [number, number][] = [];
  let clients = 0;
  const iq = synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 });
  const server = createServer((sock: Socket) => {
    clients++;
    sock.write(Buffer.from([0x52, 0x54, 0x4c, 0x30, 0, 0, 0, 5, 0, 0, 0, 29]));
    let pending = Buffer.alloc(0);
    sock.on('data', (d) => {
      pending = Buffer.concat([pending, d]);
      while (pending.length >= 5) { commands.push([pending[0], pending.readUInt32BE(1)]); pending = pending.subarray(5); }
    });
    let off = 0;
    const timer = setInterval(() => {
      // About 4× real time in 32 KiB chunks (odd sizes on purpose, as TCP may split anywhere).
      for (let k = 0; k < 4 && !sock.destroyed; k++) {
        const end = Math.min(iq.length, off + 32_767);
        sock.write(iq.subarray(off, end));
        off = end >= iq.length ? 0 : end;
      }
    }, 8);
    sock.on('close', () => { clients--; clearInterval(timer); });
    sock.on('error', () => clearInterval(timer));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port, commands, clients: () => clients })));
}

const memStore = () => { const m = new Map<string, string>(); return { getMeta: (k: string) => m.get(k) ?? null, setMeta: (k: string, v: string) => void m.set(k, v), m }; };
let open: Server[] = [];
afterEach(() => { for (const s of open) s.close(); open = []; });

describe('dongle service', () => {
  it('connects to rtl_tcp, tunes, and relays the demodulated channel as 16 kHz audio', async () => {
    const rtl = await fakeRtlTcp(); open.push(rtl.server);
    const store = memStore();
    const d = createDongle(store);
    await expect(d.tune({ mhz: 119.1, mode: 'am', label: 'KJFK Tower' })).rejects.toThrow('Set up your dongle');
    d.save({ host: '127.0.0.1', port: rtl.port, gainDb: null, ppm: 0, squelch: false });
    expect(await d.test()).toEqual({ ok: true, message: 'rtl_tcp answered. Tuner: R820T.' });
    const { token, status } = await d.tune({ mhz: 119.1, mode: 'am', label: 'KJFK Tower' });
    expect(token).toMatch(/^dg-[0-9a-f]{16}$/);
    expect(status).toMatchObject({ connected: true, tuner: 'R820T', mhz: 119.1, mode: 'am', label: 'KJFK Tower' });
    const res = d.relay(token, null);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (bytes < 2 * 16_000) { const { value, done } = await reader.read(); if (done) break; chunks.push(value); bytes += value.length; }
    const all = new Uint8Array(bytes); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
    const pcm = new Int16Array(all.buffer, 0, all.length >> 1);
    expect(tonePower(pcm, 16_000, 1000, 6000)).toBeGreaterThan(50 * tonePower(pcm, 16_000, 2700, 6000));
    expect(rtl.commands).toContainEqual([0x02, DONGLE_SAMPLE_RATE]);
    expect(rtl.commands).toContainEqual([0x01, 119_100_000 + DONGLE_TUNE_OFFSET_HZ]);
    expect(d.status().levelDb).not.toBeNull();

    // Retuning sends a new frequency on the same connection and retires the old token.
    const next = await d.tune({ mhz: 121.5, mode: 'am', label: 'Guard' });
    await new Promise((r) => setTimeout(r, 50));
    expect(rtl.commands.at(-1)).toEqual([0x01, 121_500_000 + DONGLE_TUNE_OFFSET_HZ]);
    expect(d.relay(token, null).status).toBe(404);
    expect(next.token).not.toBe(token);
    expect(rtl.clients()).toBe(1);

    d.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(rtl.clients()).toBe(0);
    expect(d.relay(next.token, null).status).toBe(404);
  });

  it('explains a refused address and a missing server without echoing the address', async () => {
    const store = memStore();
    const d = createDongle(store);
    expect(() => d.save({ host: '8.8.8.8', port: 1234, gainDb: null, ppm: 0, squelch: true })).toThrow('Use 127.0.0.1');
    // A port nothing listens on.
    const probe = await fakeRtlTcp(); const port = probe.port; probe.server.close();
    d.save({ host: '127.0.0.1', port, gainDb: null, ppm: 0, squelch: true });
    const r = await d.test();
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Nothing is listening');
    expect(r.message).not.toContain('127.0.0.1');
    // A stored address edited to the internet is refused at connect time too.
    store.setMeta(DONGLE_META_KEY, JSON.stringify({ host: '8.8.8.8', port: 1234, gainDb: null, ppm: 0, squelch: true }));
    expect(d.get().status.configured).toBe(false);
  });

  it('refuses a server that is not rtl_tcp', async () => {
    const server = createServer((sock) => { sock.write('HTTP/1.1 400 Bad Request\r\n\r\n'); });
    open.push(server);
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
    const d = createDongle(memStore());
    d.save({ host: '127.0.0.1', port, gainDb: null, ppm: 0, squelch: true });
    expect(await d.test()).toEqual({ ok: false, message: 'Something answered, but it is not rtl_tcp.' });
  });
});
