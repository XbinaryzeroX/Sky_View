import { describe, expect, it, vi } from 'vitest';
import { TrafficWatcher } from '../src/main/layers/trafficWatcher';
import type { FetchContext, FetchResult } from '../src/main/layers/fetchers';
import { AtlasStore } from '../src/main/store';
import { compileWatchGeometry } from '../src/shared/areaWatch';
import type { AnnotationDocument } from '../src/shared/geojsonAnnotations';
import { DEFAULT_SETTINGS } from '../src/shared/ipc';
import type { GeoRecord, LayerId } from '../src/shared/layers';
import { checkFires, checkMovers, inUsFireCoverage, matchedKinds, militaryListOnly, noticeText, trafficKinds, TRAFFIC_REENTRY_MS, type Presence } from '../src/shared/trafficWatch';
import { tempDbPath } from './helpers';

const START = Date.parse('2026-12-13T12:00:00.000Z');
const area: AnnotationDocument = { id: 'harbour', kind: 'area', name: 'Harbour', color: '#ffd166', points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], visible: true, createdAt: '2026-12-13T00:00:00.000Z' };
const rec = (over: Partial<GeoRecord> & { id: string }, props: GeoRecord['props'] = {}): GeoRecord => ({
  lat: 0, lon: 0, altM: 3000, heading: 90, speedKts: 250, label: over.id.toUpperCase(), category: null, observedAt: new Date(START).toISOString(),
  sourceUrl: null, source: 'test fixture', ...over, props: { ...props },
});

describe('which kinds a record matches', () => {
  it('classifies aircraft from reported fields only', () => {
    expect(trafficKinds('aircraft', rec({ id: 'a' }))).toEqual(['anyAircraft']);
    expect(trafficKinds('aircraft', rec({ id: 'b' }, { militaryFlag: true }))).toEqual(['milAircraft', 'anyAircraft']);
    expect(trafficKinds('aircraftMil', rec({ id: 'c' }))).toEqual(['milAircraft', 'anyAircraft']);
    expect(trafficKinds('aircraft', rec({ id: 'e' }, { squawk: '7600', militaryFlag: true }))).toEqual(['emergency', 'milAircraft', 'anyAircraft']);
    expect(trafficKinds('aircraft', rec({ id: 'f' }, { squawk: '7700' }))).toEqual(['emergency', 'anyAircraft']);
    expect(trafficKinds('aircraft', rec({ id: 'g' }, { type: 'F16' }))).toEqual(['milAircraft', 'anyAircraft']);
  });

  it('classifies ships by their AIS type and fires as fires', () => {
    expect(trafficKinds('vessels', rec({ id: '1' }, { shipType: 84 }))).toEqual(['tanker', 'anyShip']);
    expect(trafficKinds('vessels', rec({ id: '2' }, { shipType: 70 }))).toEqual(['anyShip']);
    expect(trafficKinds('vessels', rec({ id: '4' }, { shipType: null }))).toEqual(['anyShip']);
    expect(trafficKinds('fires', rec({ id: 'x' }))).toEqual(['fire']);
  });

  it('keeps only the kinds a rule asked for', () => {
    expect(matchedKinds({ kinds: ['emergency'] }, 'aircraft', rec({ id: 'a' }))).toEqual([]);
    expect(matchedKinds({ kinds: ['emergency', 'milAircraft'] }, 'aircraft', rec({ id: 'e' }, { squawk: '7700', militaryFlag: true }))).toEqual(['emergency', 'milAircraft']);
    expect(militaryListOnly({ kinds: ['milAircraft', 'fire'] })).toBe(true);
    expect(militaryListOnly({ kinds: ['milAircraft', 'emergency'] })).toBe(false);
  });
});

describe('entering an area', () => {
  const g = compileWatchGeometry(area);
  const rule = { kinds: ['milAircraft' as const] };
  const mil = (id: string, lat: number, lon: number, at = START) => ({ layer: 'aircraftMil' as const, record: rec({ id, lat, lon, observedAt: new Date(at).toISOString() }) });

  it('records a baseline without notices, then reports a new arrival once', () => {
    const p: Presence = new Map();
    expect(checkMovers(rule, g, [mil('a', 0, 0)], p, START, true)).toMatchObject({ entered: [], inside: [{}] });
    expect(checkMovers(rule, g, [mil('a', 0, 0, START + 60_000), mil('b', 1, 1, START + 60_000)], p, START + 60_000, false).entered.map((e) => e.c.record.id)).toEqual(['b']);
    expect(checkMovers(rule, g, [mil('b', 1, 1, START + 120_000)], p, START + 120_000, false).entered).toEqual([]);
  });

  it('reports a re-entry only after the object was out of sight for 20 minutes', () => {
    const p: Presence = new Map();
    checkMovers(rule, g, [mil('a', 0, 0)], p, START, false);
    const t1 = START + TRAFFIC_REENTRY_MS - 1000;
    expect(checkMovers(rule, g, [mil('a', 0, 0, t1)], p, t1, false).entered).toEqual([]);
    const t2 = t1 + TRAFFIC_REENTRY_MS + 1000;
    expect(checkMovers(rule, g, [mil('a', 0, 0, t2)], p, t2, false).entered).toHaveLength(1);
  });

  it('ignores positions outside the outline, stale fixes and kinds not chosen', () => {
    const p: Presence = new Map();
    const res = checkMovers(rule, g, [
      mil('out', 5, 5),
      mil('stale', 0, 0, START - 11 * 60_000),
      { layer: 'aircraft', record: rec({ id: 'civil' }) },
    ], p, START, false);
    expect(res.inside).toEqual([]);
    expect(res.entered).toEqual([]);
  });

  it('does not count aircraft on the ground (taxiing at an airport) as arriving', () => {
    const p: Presence = new Map();
    const ground = { layer: 'aircraft' as const, record: rec({ id: 'taxi', altM: 0, speedKts: 12 }, { onGround: true, militaryFlag: true }) };
    expect(checkMovers(rule, g, [ground], p, START, false)).toEqual({ inside: [], entered: [] });
  });

  it('works across the date line', () => {
    const dl = compileWatchGeometry({ ...area, id: 'dl', points: [[179, -1], [-179, -1], [-179, 1], [179, 1]] });
    const p: Presence = new Map();
    expect(checkMovers(rule, dl, [mil('east', 0, -179.5), mil('west', 0, 179.5), mil('far', 0, 170)], p, START, false).entered.map((e) => e.c.record.id)).toEqual(['east', 'west']);
  });

  it('reports fire detections acquired after the watch started, once', () => {
    const fires = [rec({ id: 'old', observedAt: new Date(START - 1000).toISOString() }), rec({ id: 'new', observedAt: new Date(START + 1000).toISOString() }), rec({ id: 'away', lat: 9, observedAt: new Date(START + 1000).toISOString() })];
    expect(checkFires(g, fires, new Set(), START).fresh.map((f) => f.id)).toEqual(['new']);
    expect(checkFires(g, fires, new Set(['new']), START).fresh).toEqual([]);
    expect(checkFires(g, fires, new Set(), START).inside).toHaveLength(2);
  });

  it('writes a plain notice', () => {
    const n = noticeText([{ kind: 'emergency', label: 'BAW123', areaName: 'Harbour', detail: 'Squawk 7700 reported · 12,000 ft' }, { kind: 'milAircraft', label: 'X', areaName: 'Harbour', detail: '' }]);
    expect(n.title).toBe('Emergency code in Harbour');
    expect(n.body).toBe('BAW123 (Squawk 7700 reported · 12,000 ft) and 1 more. Seen by open feeds; not an official warning.');
  });

  it('knows when the default fire files cannot cover an area', () => {
    expect(inUsFireCoverage([-120, 35, -118, 37])).toBe(true);
    expect(inUsFireCoverage([-150, 60, -148, 62])).toBe(true);
    expect(inUsFireCoverage([20, 38, 22, 40])).toBe(false);
  });
});

function harness() {
  const clock = { ms: START };
  const store = new AtlasStore(tempDbPath());
  store.saveSettings({ ...DEFAULT_SETTINGS });
  store.putDoc('annotations', area.id, area, area.createdAt);
  const feeds: Partial<Record<LayerId, GeoRecord[] | Error>> = {};
  const calls: { layer: LayerId; ctx: FetchContext }[] = [];
  const fetcher = (layer: LayerId) => async (ctx: FetchContext): Promise<FetchResult> => {
    calls.push({ layer, ctx });
    const f = feeds[layer];
    if (f instanceof Error) throw f;
    return { records: f ?? [], skipped: 0, sourceUpdatedAt: null, note: null };
  };
  const notify = vi.fn();
  const onChange = vi.fn();
  const w = new TrafficWatcher({
    store, fetchJson: vi.fn(), fetchText: vi.fn(), getSettings: () => store.getSettings(), userAgent: () => 'test',
    sources: () => ({ backoff: new Map(), cache: new Map() }), isLayerOn: () => false, liveRecords: () => [], aisRecords: () => null,
    localReceiverUrl: () => null, notify, onChange, now: () => new Date(clock.ms),
    fetchers: { aircraft: fetcher('aircraft'), aircraftMil: fetcher('aircraftMil'), vessels: fetcher('vessels'), fires: fetcher('fires') },
  });
  // Drive checks by hand: start() would also arm a real timer.
  (w as unknown as { running: boolean }).running = true;
  const at = (offsetMs = 0) => new Date(clock.ms + offsetMs).toISOString();
  return { clock, store, feeds, calls, notify, onChange, w, at, advance: (ms: number) => { clock.ms += ms; } };
}

describe('traffic watcher service', () => {
  it('baselines, then saves a notice, records the fixes and shows one Windows notification', async () => {
    const h = harness();
    h.w.put({ areaId: 'harbour', kinds: ['emergency', 'milAircraft'], enabled: true, desktop: true });
    h.feeds.aircraft = [rec({ id: 'abc123', label: 'RCH123', observedAt: h.at() }, { militaryFlag: true, type: 'C17' })];
    await h.w.tick();
    expect(h.w.state().events).toEqual([]);
    expect(h.w.state().status[0].sources.air).toMatchObject({ ok: true, inside: 1, baseline: true });
    // The area query was centred on the area and asked once.
    expect(h.calls.filter((c) => c.layer === 'aircraft')).toHaveLength(1);
    expect(h.calls.find((c) => c.layer === 'aircraft')!.ctx.view).toMatchObject({ lat: 0, lon: 0 });

    h.advance(91_000);
    h.feeds.aircraft = [rec({ id: 'abc123', label: 'RCH123', observedAt: h.at() }, { militaryFlag: true }), rec({ id: 'd00d01', label: 'FORTE10', lat: 1, lon: 1, observedAt: h.at() }, { squawk: '7700' })];
    await h.w.tick();
    const events = h.w.state().events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ areaId: 'harbour', areaName: 'Harbour', kind: 'emergency', kinds: ['emergency'], layer: 'aircraft', rid: 'd00d01', label: 'FORTE10', read: false });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0][0]).toMatchObject({ title: 'Emergency code in Harbour', areaId: 'harbour', eventId: events[0].id });
    // What the check saw inside the area is kept for replay, with its name.
    expect(h.store.trackFor('aircraft', 'd00d01')).toHaveLength(1);
    expect(h.store.trackLabels([{ layer: 'aircraft', rid: 'd00d01' }]).get('aircraft\0d00d01')?.label).toBe('FORTE10');

    // Not due yet: no second request within 90 s.
    h.advance(30_000);
    await h.w.tick();
    expect(h.calls.filter((c) => c.layer === 'aircraft')).toHaveLength(2);
    h.w.read(events.map((e) => e.id));
    expect(h.w.state().events[0].read).toBe(true);
  });

  it('reports a failed check as failed, not as an empty area', async () => {
    const h = harness();
    h.w.put({ areaId: 'harbour', kinds: ['anyAircraft'], enabled: true, desktop: false });
    h.feeds.aircraft = new Error('adsb.lol: HTTP 500');
    await h.w.tick();
    const s = h.w.state().status[0].sources.air!;
    expect(s.ok).toBe(false);
    expect(s.error).toContain('HTTP 500');
    expect(h.w.state().events).toEqual([]);
  });

  it('reports each new fire detection once, also after a restart', async () => {
    const h = harness();
    h.w.put({ areaId: 'harbour', kinds: ['fire'], enabled: true, desktop: true });
    h.feeds.fires = [rec({ id: 'f-old', observedAt: new Date(START - 3600_000).toISOString() }), rec({ id: 'f-new', observedAt: new Date(START + 60_000).toISOString() }, { frpMW: 12.5 })];
    h.advance(120_000);
    await h.w.tick();
    expect(h.w.state().events.map((e) => [e.rid, e.detail])).toEqual([['f-new', '12.5 MW radiative power']]);
    expect(h.store.firesIn([-2, -2, 2, 2], new Date(START - 7200_000).toISOString(), h.at())).toHaveLength(2);
    // A new watcher (app restart) on the same database does not report it again.
    const again = new TrafficWatcher({
      store: h.store, fetchJson: vi.fn(), fetchText: vi.fn(), getSettings: () => h.store.getSettings(), userAgent: () => 'test',
      sources: () => ({ backoff: new Map(), cache: new Map() }), isLayerOn: () => false, liveRecords: () => [], aisRecords: () => null,
      localReceiverUrl: () => null, notify: vi.fn(), onChange: vi.fn(), now: () => new Date(h.clock.ms + 3600_000),
      fetchers: { fires: async () => ({ records: h.feeds.fires as GeoRecord[], skipped: 0, sourceUpdatedAt: null, note: null }) },
    });
    (again as unknown as { running: boolean }).running = true;
    await again.tick();
    expect(again.state().events).toHaveLength(1);
  });

  it('uses the live layer instead of a second request when that layer is on', async () => {
    const h = harness();
    const live = [rec({ id: '230000001', label: 'NORDIC TANKER' }, { shipType: 84 })];
    (h.w as unknown as { d: { isLayerOn: (id: LayerId) => boolean; liveRecords: (id: LayerId) => GeoRecord[] } }).d.isLayerOn = (id) => id === 'vessels';
    (h.w as unknown as { d: { liveRecords: (id: LayerId) => GeoRecord[] } }).d.liveRecords = (id) => (id === 'vessels' ? live : []);
    h.w.put({ areaId: 'harbour', kinds: ['tanker'], enabled: true, desktop: false });
    await h.w.tick();
    expect(h.calls).toEqual([]);
    expect(h.w.state().status[0].sources.sea).toMatchObject({ ok: true, inside: 1, baseline: true });
  });

  it('drops the watch and its notices with the area, and refuses an area that does not exist', async () => {
    const h = harness();
    h.w.put({ areaId: 'harbour', kinds: ['anyAircraft'], enabled: true, desktop: false });
    h.store.commitTrafficWatch([{ id: 'e1', areaId: 'harbour', areaName: 'Harbour', kind: 'anyAircraft', kinds: ['anyAircraft'], layer: 'aircraft', rid: 'x', label: 'X', detail: '', lat: 0, lon: 0, observedAt: h.at(), detectedAt: h.at(), source: 'test', read: false }], [], h.at());
    expect(h.store.trafficWatchEvents()).toHaveLength(1);
    expect(() => h.w.put({ areaId: 'nowhere', kinds: ['emergency'], enabled: true, desktop: true })).toThrow('no longer exists');
    h.store.deleteDoc('annotations', 'harbour');
    expect(h.store.trafficWatchRules()).toEqual([]);
    expect(h.store.trafficWatchEvents()).toEqual([]);
  });

  it('subscribes AISStream to watched sea areas', () => {
    const h = harness();
    h.w.put({ areaId: 'harbour', kinds: ['tanker'], enabled: true, desktop: false });
    expect(h.w.seaBoxes()).toEqual([[-2, -2, 2, 2]]);
  });
});
