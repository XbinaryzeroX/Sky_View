// "Your radio receiver": the address rule, stored-channel parsing, airport frequency matching, the channel service and
// its stream relay (against an in-process server on 127.0.0.1, never the network), and the ATC panel's receiver button.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHandlers, dispatch, type PlatformServices } from '../src/main/handlers';
import { createReceiverRadio } from '../src/main/receiverRadio';
import { AtlasStore } from '../src/main/store';
import type { AppCore } from '../src/main/core';
import { DEFAULT_SETTINGS, IPC } from '../src/shared/ipc';
import { matchReceiverChannels, MAX_RECEIVER_CHANNELS, parseReceiverChannels, RECEIVER_META_KEY, receiverUrlProblem, type ReceiverChannel } from '../src/shared/receiverRadio';
import { tempDbPath } from './helpers';

vi.mock('../src/renderer/lib/api', () => ({ api: {}, errorText: (e: unknown) => String(e) }));

const ch = (over: Partial<ReceiverChannel> = {}): ReceiverChannel => ({ id: 'rx-0123456789ab', label: 'Tower', url: 'http://192.168.1.50:8000/airband', kind: 'airband', frequencyMhz: 118.7, ...over });

describe('receiver stream address rule', () => {
  it.each([
    'http://192.168.1.50:8000/airband',
    'http://10.0.0.7/stream.mp3',
    'https://172.20.1.1:8443/police',
    'http://127.0.0.1:8000/airband',
  ])('accepts %s', (u) => expect(receiverUrlProblem(u)).toBeNull());

  it.each([
    ['https://broadcastify.cdnstream1.com/12345', /private IP/],
    ['http://8.8.8.8/stream', /private IP/],
    ['http://raspberrypi.local:8000/airband', /private IP/],
    ['http://169.254.1.1/stream', /private IP/],
    ['http://192.168.1.300/stream', /./],
    ['http://172.32.0.1/stream', /private IP/],
    ['http://user:pass@192.168.1.50:8000/a', /password/],
    ['ftp://192.168.1.50/a', /http/],
    ['http://192.168.1.50:8000/listen.m3u', /playlist/],
    ['not a url', /full stream address/],
  ])('refuses %s', (u, why) => expect(receiverUrlProblem(u)).toMatch(why));
});

describe('stored receiver channels', () => {
  it('skips malformed, duplicate and no-longer-allowed rows', () => {
    const rows = [ch(), ch(), ch({ id: 'rx-bbbbbbbbbbbb', url: 'http://8.8.8.8/x' }), ch({ id: 'bad' }), ch({ id: 'rx-cccccccccccc', kind: 'spy' as never }), ch({ id: 'rx-dddddddddddd', frequencyMhz: -1 }), { id: 'rx-eeeeeeeeeeee' }, null];
    expect(parseReceiverChannels(JSON.stringify(rows)).map((c) => c.id)).toEqual(['rx-0123456789ab']);
    expect(parseReceiverChannels('{not json')).toEqual([]);
    expect(parseReceiverChannels(null)).toEqual([]);
  });
});

describe('matching receiver channels to airport frequencies', () => {
  const published = [['TWR', 'Tower', 118.7], ['GND', 'Ground', 121.9]] as const;
  it('matches the same channel, including its 8.33 kHz name, and nothing further away', () => {
    expect(matchReceiverChannels([ch()], published).map((m) => m.type)).toEqual(['TWR']);
    expect(matchReceiverChannels([ch({ frequencyMhz: 118.705 })], published)).toHaveLength(1);
    expect(matchReceiverChannels([ch({ frequencyMhz: 118.71 })], published)).toHaveLength(0);
  });
  it('ignores channels that are not airband or have no frequency', () => {
    expect(matchReceiverChannels([ch({ kind: 'police' }), ch({ frequencyMhz: null })], published)).toEqual([]);
  });
});

describe('receiver channel service', () => {
  it('adds, edits, lists and removes channels through IPC, and explains a refused address', async () => {
    const store = new AtlasStore(tempDbPath());
    const handlers = createHandlers({ settings: DEFAULT_SETTINGS } as AppCore, store, async () => { throw new Error('no network'); }, {} as PlatformServices);
    const saved = await dispatch(handlers, IPC.receiverSave, [{ id: null, label: ' KJFK Tower ', url: 'http://192.168.1.50:8000/jfk', kind: 'airband', frequencyMhz: 119.1 }]) as ReceiverChannel[];
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ label: 'KJFK Tower', kind: 'airband', frequencyMhz: 119.1 });
    expect(saved[0].id).toMatch(/^rx-[0-9a-f]{12}$/);
    const edited = await dispatch(handlers, IPC.receiverSave, [{ ...saved[0], label: 'JFK Tower', frequencyMhz: null }]) as ReceiverChannel[];
    expect(edited).toEqual([{ ...saved[0], label: 'JFK Tower', frequencyMhz: null }]);
    expect(await dispatch(handlers, IPC.receiverList, [])).toEqual(edited);
    await expect(dispatch(handlers, IPC.receiverSave, [{ id: null, label: 'Feed', url: 'https://broadcastify.cdnstream1.com/1234', kind: 'police', frequencyMhz: null }])).rejects.toThrow(/private IP/);
    expect(await dispatch(handlers, IPC.receiverRemove, [saved[0].id])).toEqual([]);
    expect(store.getMeta(RECEIVER_META_KEY)).toBe('[]');
    store.close();
  });

  it('keeps the number of channels bounded', () => {
    const meta = new Map<string, string>();
    const rx = createReceiverRadio({ getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => meta.set(k, v) }, () => 'test');
    for (let i = 0; i < MAX_RECEIVER_CHANNELS; i++) rx.save({ id: null, label: `C${i}`, url: `http://192.168.1.50:8000/c${i}`, kind: 'other', frequencyMhz: null });
    expect(() => rx.save({ id: null, label: 'One more', url: 'http://192.168.1.50:8000/x', kind: 'other', frequencyMhz: null })).toThrow(/up to 24/);
  });
});

describe('receiver stream relay', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/audio') { res.writeHead(200, { 'Content-Type': 'audio/mpeg; charset=binary' }); res.end(Buffer.from([0xff, 0xfb, 0x90, 0x00])); return; }
      if (req.url === '/page') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Router admin</h1>'); return; }
      if (req.url === '/moved') { res.writeHead(302, { Location: 'http://8.8.8.8/elsewhere' }); res.end(); return; }
      if (req.url === '/locked') { res.writeHead(401); res.end(); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function service(paths: string[]) {
    const meta = new Map<string, string>();
    const rx = createReceiverRadio({ getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => meta.set(k, v) }, () => 'test');
    const ids = paths.map((p) => rx.save({ id: null, label: p, url: base + p, kind: 'airband', frequencyMhz: null }).at(-1)!.id);
    return { rx, ids };
  }

  it('passes audio through with its type', async () => {
    const { rx, ids } = service(['/audio']);
    const res = await rx.relay(ids[0], null);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0xff, 0xfb, 0x90, 0x00]);
    expect(await rx.test(ids[0])).toEqual({ ok: true, message: expect.stringContaining('audio/mpeg') });
  });

  it('refuses web pages, redirects and password prompts without revealing the address', async () => {
    const { rx, ids } = service(['/page', '/moved', '/locked', '/missing']);
    const results = await Promise.all(ids.map((id) => rx.relay(id, null)));
    expect(results.map((r) => r.status)).toEqual([502, 502, 502, 502]);
    const texts = await Promise.all(results.map((r) => r.text()));
    expect(texts[0]).toMatch(/not with audio/);
    expect(texts[1]).toMatch(/redirected/);
    expect(texts[2]).toMatch(/password/);
    expect(texts[3]).toMatch(/mount point/);
    for (const t of texts) expect(t).not.toContain('127.0.0.1');
    const tested = await rx.test(ids[0]);
    expect(tested.ok).toBe(false);
    expect(tested.message).not.toContain(base);
  });

  it('refuses unknown ids and a stored address that no longer passes the rule', async () => {
    const meta = new Map<string, string>([[RECEIVER_META_KEY, JSON.stringify([ch({ url: 'http://8.8.8.8/x' })])]]);
    const rx = createReceiverRadio({ getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => meta.set(k, v) }, () => 'test');
    expect((await rx.relay('rx-0123456789ab', null)).status).toBe(404);
    expect((await rx.relay('../etc/passwd', null)).status).toBe(404);
  });

  it('reports a closed port plainly', async () => {
    const meta = new Map<string, string>();
    const rx = createReceiverRadio({ getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => meta.set(k, v) }, () => 'test');
    const [c] = rx.save({ id: null, label: 'Off', url: 'http://127.0.0.1:1/x', kind: 'police', frequencyMhz: null });
    expect(await rx.test(c.id)).toEqual({ ok: false, message: expect.stringMatching(/Nothing is listening/) });
  });
});

describe('ATC panel receiver button', () => {
  it('offers a saved airband channel that matches a nearby airport frequency', async () => {
    const { ReceiverMatches } = await import('../src/renderer/components/AtcListen');
    const airports = [{ icao: 'KJFK', name: 'John F Kennedy Intl', distanceKm: 4, frequencies: [['TWR', 'Tower', 119.1] as const], liveAtcUrl: null }];
    const html = renderToStaticMarkup(createElement(ReceiverMatches, { airports, channels: [ch({ frequencyMhz: 119.1 }), ch({ id: 'rx-ffffffffffff', frequencyMhz: 121.5 })] }));
    expect(html).toContain('Play KJFK Tower 119.100 from your receiver');
    expect(html).not.toContain('121.5');
    expect(renderToStaticMarkup(createElement(ReceiverMatches, { airports, channels: [] }))).toBe('');
  });
});
