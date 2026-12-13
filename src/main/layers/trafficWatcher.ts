// Traffic watches: while the app runs, checks each watched drawn area for aircraft, ships and fire detections of the
// chosen kinds, whether or not the map is looking there. A new arrival becomes a saved notice (and, if asked, a
// Windows notification); the fixes seen inside the area are recorded for replay. Checks reuse a live layer's records
// when that layer already covers the data, and otherwise poll slower than the live layers, sharing their rate-limit
// pauses. Only observations are used: nothing is extrapolated, and a failed check reports itself instead of "nothing".

import { randomUUID } from 'node:crypto';
import { compileWatchGeometry, type WatchGeometry } from '../../shared/areaWatch';
import type { AnnotationDocument } from '../../shared/geojsonAnnotations';
import type { GeoRecord, LayerId, ViewState } from '../../shared/layers';
import {
  checkFires, checkMovers, EMPTY_TRAFFIC_STATE, inUsFireCoverage, MAX_EVENTS_PER_CHECK, MAX_TRAFFIC_WATCH_RULES, militaryListOnly, noticeText, ruleSources,
  trafficDetail, trafficWatchEventSchema, trafficWatchInputSchema, type Presence, type TrafficCandidate, type TrafficSource, type TrafficWatchEvent,
  type TrafficWatchInput, type TrafficWatchRule, type TrafficWatchRuleStatus, type TrafficWatchState,
} from '../../shared/trafficWatch';
import type { Settings } from '../../shared/types';
import type { FetchJson, FetchText } from '../feeds/http';
import type { AtlasStore } from '../store';
import { FETCHERS, type FetchContext, type FetchResult, type SourceState } from './fetchers';

/** Seconds between checks. Live layers poll aircraft every 20 s, military every 60 s, ships every 60 s, fires every 30 min. */
export const TRAFFIC_INTERVAL_S = { areaAir: 90, milAir: 120, sea: 120, fire: 1800 } as const;
const TICK_MS = 15_000;
const ERROR_PAUSE_MS = 5 * 60_000;
/** adsb.lol answers one circle of at most 250 nm per request. */
const AIR_QUERY_MAX_NM = 250;
const NM_KM = 1.852;

export interface Notice { title: string; body: string; areaId: string; eventId: string }

export interface TrafficWatcherDeps {
  store: AtlasStore;
  fetchJson: FetchJson;
  fetchText: FetchText;
  getSettings: () => Settings;
  userAgent: () => string;
  sources: (id: LayerId) => SourceState;
  /** True when the live layer is on and its last refresh succeeded. */
  isLayerOn: (id: LayerId) => boolean;
  liveRecords: (id: LayerId) => GeoRecord[];
  /** Positions from the AISStream socket (which also subscribes to watched areas), or null without a key. */
  aisRecords: () => GeoRecord[] | null;
  localReceiverUrl: () => string | null;
  notify: (n: Notice) => void;
  onChange: () => void;
  now?: () => Date;
  log?: (m: string) => void;
  fetchers?: Partial<Record<LayerId, (ctx: FetchContext) => Promise<FetchResult>>>;
}

/** A view whose single adsb.lol circle covers the box (up to 250 nm). */
export function boxView(b: readonly [number, number, number, number]): ViewState {
  const [w, s, e, n] = b;
  const lon = (w + e) / 2;
  const wrap = (x: number) => (x > 180 ? x - 360 : x < -180 ? x + 360 : x);
  return { lat: (s + n) / 2, lon: wrap(lon), heightM: 400_000, bbox: [wrap(w), Math.max(-85, s), wrap(e), Math.min(85, n)] };
}

/** Largest distance from the box centre to a corner, km (flat approximation is enough to decide coverage). */
function boxRadiusKm(b: readonly [number, number, number, number]): number {
  const [w, s, e, n] = b;
  const lat = ((s + n) / 2) * Math.PI / 180;
  const dx = ((e - w) / 2) * 111.32 * Math.cos(lat);
  const dy = ((n - s) / 2) * 111.32;
  return Math.hypot(dx, dy);
}

interface Compiled { key: string; area: WatchGeometry }

export class TrafficWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private busy = false;
  private presence = new Map<string, Presence>();
  private baselined = new Set<string>();
  private compiled = new Map<string, Compiled>();
  private due = new Map<string, number>();
  private pausedUntil = new Map<string, number>();
  private statuses = new Map<string, TrafficWatchRuleStatus>();
  private lastNotice = new Map<string, number>();
  private pending = new Map<string, TrafficWatchEvent[]>();
  private shared: { mil: { at: number; records: GeoRecord[] } | null; sea: { at: number; records: GeoRecord[] } | null; fire: { at: number; records: GeoRecord[] } | null } = { mil: null, sea: null, fire: null };
  private sharedError = new Map<'mil' | 'sea' | 'fire', string>();
  private error: string | null = null;
  private cached: TrafficWatchState | null = null;
  private readonly now: () => Date;

  constructor(private readonly d: TrafficWatcherDeps) {
    this.now = d.now ?? (() => new Date());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    setTimeout(() => void this.tick(), 3_000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------- rules ----------

  state(): TrafficWatchState {
    if (this.cached) return this.cached;
    try {
      const rules = this.d.store.trafficWatchRules();
      this.cached = { rules, events: this.d.store.trafficWatchEvents(300), status: rules.map((r) => this.statuses.get(r.areaId) ?? { areaId: r.areaId, sources: {}, notes: this.notes(r), capped: 0 }), error: this.error };
      return this.cached;
    } catch {
      return { ...EMPTY_TRAFFIC_STATE, error: 'Traffic-watch storage is unavailable.' };
    }
  }

  private changed(): void {
    this.cached = null;
    this.d.onChange();
  }

  put(value: TrafficWatchInput): void {
    const input = trafficWatchInputSchema.parse(value);
    const annotation = this.d.store.getAnnotation(input.areaId) as AnnotationDocument | null;
    if (!annotation) throw new Error('The area no longer exists.');
    compileWatchGeometry(annotation);
    const rules = this.d.store.trafficWatchRules();
    const previous = rules.find((r) => r.areaId === input.areaId);
    if (!previous && rules.length >= MAX_TRAFFIC_WATCH_RULES) throw new Error(`You can watch up to ${MAX_TRAFFIC_WATCH_RULES} areas for traffic. Remove one first.`);
    const at = this.now().toISOString();
    const sameKinds = previous && previous.kinds.length === input.kinds.length && previous.kinds.every((k) => input.kinds.includes(k));
    const rearm = !previous || (!previous.enabled && input.enabled) || !sameKinds;
    this.d.store.putTrafficWatchRule({ ...input, createdAt: previous?.createdAt ?? at, updatedAt: at, armedAt: rearm ? at : previous.armedAt });
    if (rearm) this.reset(input.areaId);
    for (const s of ['air', 'sea', 'fire'] as const) this.due.delete(`${input.areaId}:${s}`);
    this.changed();
    if (this.running) setTimeout(() => void this.tick(), 500);
  }

  remove(areaId: string): boolean {
    const removed = this.d.store.deleteTrafficWatch(areaId);
    this.reset(areaId);
    this.statuses.delete(areaId);
    this.changed();
    return removed;
  }

  read(ids: readonly string[]): void {
    this.d.store.readTrafficWatchEvents(ids);
    this.changed();
  }

  /** Boxes the AISStream socket should subscribe to for watched areas with ship kinds. */
  seaBoxes(): [number, number, number, number][] {
    const out: [number, number, number, number][] = [];
    for (const r of this.enabledRules()) {
      if (!ruleSources(r).includes('sea')) continue;
      const c = this.area(r);
      if (!c) continue;
      const [w, s, e, n] = c.bbox;
      const wrap = (x: number) => (x > 180 ? x - 360 : x < -180 ? x + 360 : x);
      out.push([wrap(w), Math.max(-90, s), wrap(e), Math.min(90, n)]);
    }
    return out;
  }

  private reset(areaId: string): void {
    for (const s of ['air', 'sea', 'fire'] as const) {
      this.presence.delete(`${areaId}:${s}`);
      this.baselined.delete(`${areaId}:${s}`);
      this.pausedUntil.delete(`${areaId}:${s}`);
    }
    this.compiled.delete(areaId);
    this.pending.delete(areaId);
  }

  private enabledRules(): TrafficWatchRule[] {
    try { return this.d.store.trafficWatchRules().filter((r) => r.enabled); } catch { return []; }
  }

  private area(rule: TrafficWatchRule): WatchGeometry | null {
    const annotation = this.d.store.getAnnotation(rule.areaId) as AnnotationDocument | null;
    if (!annotation) return null;
    const key = JSON.stringify([annotation.kind, annotation.points, annotation.name]);
    const held = this.compiled.get(rule.areaId);
    if (held?.key === key) return held.area;
    try {
      const area = compileWatchGeometry(annotation);
      // A redrawn area starts a new watch period: what is inside the new outline did not "enter" it.
      if (held && JSON.stringify(held.area.geometry) !== JSON.stringify(area.geometry)) { this.reset(rule.areaId); }
      this.compiled.set(rule.areaId, { key, area });
      return area;
    } catch {
      return null;
    }
  }

  private notes(rule: TrafficWatchRule): string[] {
    const notes: string[] = [];
    const sources = ruleSources(rule);
    const area = this.compiled.get(rule.areaId)?.area ?? null;
    if (sources.includes('air')) {
      notes.push('Aircraft come from volunteer ADS-B receivers. Aircraft without a transponder, or with it off, are never seen; many military aircraft do not broadcast.');
      if (area && !militaryListOnly(rule) && boxRadiusKm(area.bbox) > AIR_QUERY_MAX_NM * NM_KM) notes.push('This area is larger than one 250 nm aircraft query, so only aircraft within 250 nm of its centre are checked.');
    }
    if (sources.includes('sea')) notes.push('Ships come from AIS: keyless coverage is Finnish and Baltic waters; elsewhere add an AISStream key in Providers (it then also listens to this area). Ships can switch AIS off.');
    if (sources.includes('fire')) {
      const s = this.d.getSettings();
      notes.push('Fire detections are satellite hot pixels, usually published about 3 hours after the overpass; a detection is not a confirmed wildfire.');
      if (area && s.firmsRegion !== 'global' && !inUsFireCoverage(area.bbox)) notes.push('This area is outside the U.S.: set Fire detections to Global in Layers, or no fires will be seen here.');
    }
    return notes;
  }

  // ---------- checks ----------

  /** One pass: runs every check that is due. Public for tests. */
  async tick(): Promise<void> {
    if (this.busy || !this.running) return;
    const rules = this.enabledRules();
    // Nothing to watch: no requests and no renderer update.
    if (!rules.length) return;
    this.busy = true;
    try {
      this.d.store.pruneTrafficSeen(new Date(this.now().getTime() - 3 * 86400_000).toISOString());
      const nowMs = this.now().getTime();
      const need = { mil: false, sea: false, fire: false };
      for (const r of rules) {
        const src = ruleSources(r);
        if (src.includes('air') && militaryListOnly(r)) need.mil = true;
        if (src.includes('air') && r.kinds.includes('milAircraft')) need.mil = true;
        if (src.includes('sea')) need.sea = true;
        if (src.includes('fire')) need.fire = true;
      }
      if (need.mil) await this.refreshShared('mil', nowMs);
      if (need.sea) await this.refreshShared('sea', nowMs);
      if (need.fire) await this.refreshShared('fire', nowMs);
      for (const rule of rules) {
        if (!this.running) return;
        const area = this.area(rule);
        if (!area) {
          this.setStatus(rule, 'air', { ok: false, error: 'The area outline is missing or no longer a valid area; draw it again.' }, nowMs);
          continue;
        }
        for (const source of ruleSources(rule)) await this.check(rule, area, source, nowMs);
      }
      this.flushNotices(nowMs);
    } catch (e) {
      this.error = 'Traffic watches could not be checked. Previous notices are kept.';
      this.d.log?.(`[traffic-watch] ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  private async refreshShared(which: 'mil' | 'sea' | 'fire', nowMs: number): Promise<void> {
    const layer: LayerId = which === 'mil' ? 'aircraftMil' : which === 'sea' ? 'vessels' : 'fires';
    // A live layer already polling this list is reused: no second request.
    if (this.d.isLayerOn(layer)) { this.shared[which] = { at: nowMs, records: this.d.liveRecords(layer) }; return; }
    const interval = (which === 'mil' ? TRAFFIC_INTERVAL_S.milAir : which === 'sea' ? TRAFFIC_INTERVAL_S.sea : TRAFFIC_INTERVAL_S.fire) * 1000;
    const held = this.shared[which];
    if (held && nowMs - held.at < interval) return;
    if ((this.pausedUntil.get(`shared:${which}`) ?? 0) > nowMs) return;
    try {
      const res = await this.fetch(layer, null);
      this.shared[which] = { at: nowMs, records: res };
      if (which === 'fire') this.d.store.addFireDetections(res, new Date(nowMs).toISOString());
    } catch (e) {
      this.pausedUntil.set(`shared:${which}`, nowMs + ERROR_PAUSE_MS);
      this.sharedError.set(which, e instanceof Error ? e.message.slice(0, 200) : String(e));
      this.d.log?.(`[traffic-watch] ${layer}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.sharedError.delete(which);
  }

  private async fetch(layer: LayerId, view: ViewState | null): Promise<GeoRecord[]> {
    const now = this.now();
    const fetcher = this.d.fetchers?.[layer] ?? FETCHERS[layer];
    const res = await fetcher({
      view,
      settings: this.d.getSettings(),
      fetchJson: this.d.fetchJson,
      fetchText: this.d.fetchText,
      userAgent: this.d.userAgent(),
      store: this.d.store,
      localReceiverUrl: layer === 'aircraft' ? this.d.localReceiverUrl() : null,
      sources: layer === 'aircraft' || layer === 'aircraftMil' ? this.d.sources(layer) : undefined,
      clock: () => this.now().getTime(),
      now,
    });
    if (res.failure) throw new Error(res.failure);
    // An incomplete reply with nothing in it is not "no aircraft": the area was simply not covered this time.
    if (res.incomplete && res.records.length === 0) throw new Error(res.incomplete.error);
    return res.records;
  }

  /** The records to check, null when no source has answered yet, or 'later' when the area query is not due. */
  private async candidates(rule: TrafficWatchRule, area: WatchGeometry, source: TrafficSource, nowMs: number): Promise<TrafficCandidate[] | null | 'later'> {
    if (source === 'sea') {
      const base = this.shared.sea?.records ?? [];
      const ais = this.d.aisRecords() ?? [];
      if (!this.shared.sea && !ais.length) return null;
      return [...base, ...ais].map((record) => ({ layer: 'vessels' as const, record }));
    }
    if (source === 'fire') return this.shared.fire ? this.shared.fire.records.map((record) => ({ layer: 'fires' as const, record })) : null;
    const mil = (this.shared.mil?.records ?? []).map((record) => ({ layer: 'aircraftMil' as const, record }));
    if (militaryListOnly(rule)) return this.shared.mil ? mil : null;
    const key = `${rule.areaId}:air`;
    if ((this.due.get(key) ?? 0) > nowMs) return 'later';
    this.due.set(key, nowMs + TRAFFIC_INTERVAL_S.areaAir * 1000);
    const records = await this.fetch('aircraft', boxView(area.bbox));
    return [...records.map((record) => ({ layer: 'aircraft' as const, record })), ...mil];
  }

  private async check(rule: TrafficWatchRule, area: WatchGeometry, source: TrafficSource, nowMs: number): Promise<void> {
    const key = `${rule.areaId}:${source}`;
    if ((this.pausedUntil.get(key) ?? 0) > nowMs) return;
    let cands: TrafficCandidate[] | null | 'later';
    try {
      cands = await this.candidates(rule, area, source, nowMs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/asked to wait|cooldown/.test(msg)) this.pausedUntil.set(key, nowMs + ERROR_PAUSE_MS);
      this.setStatus(rule, source, { ok: false, error: msg.slice(0, 200) }, nowMs);
      return;
    }
    if (cands === 'later') return;
    if (cands === null) {
      const which = source === 'air' ? 'mil' : source;
      this.setStatus(rule, source, { ok: false, error: this.sharedError.get(which) ?? (source === 'sea' ? 'No ship source answered yet.' : 'Waiting for the first fire download.') }, nowMs);
      return;
    }
    const at = new Date(nowMs).toISOString();
    const events: TrafficWatchEvent[] = [];
    const seenFires: { areaId: string; key: string }[] = [];
    let capped = 0;
    let inside = 0;
    const baseline = !this.baselined.has(key);
    if (source === 'fire') {
      const seen = this.d.store.trafficSeen(rule.areaId);
      const fires = cands.map((c) => c.record);
      const res = checkFires(area, fires, seen, Date.parse(rule.armedAt));
      inside = res.inside.length;
      for (const f of res.fresh) {
        seenFires.push({ areaId: rule.areaId, key: f.id.slice(0, 160) });
        if (events.length >= MAX_EVENTS_PER_CHECK) { capped++; continue; }
        const ev = this.event(rule, area, ['fire'], { layer: 'fires', record: f }, at);
        if (ev) events.push(ev);
      }
      this.d.store.addFireDetections(res.inside, at);
    } else {
      const presenceKey = key;
      const presence = this.presence.get(presenceKey) ?? new Map();
      this.presence.set(presenceKey, presence);
      const res = checkMovers(rule, area, cands, presence, nowMs, baseline);
      inside = res.inside.length;
      for (const hit of res.entered) {
        if (events.length >= MAX_EVENTS_PER_CHECK) { capped++; continue; }
        const ev = this.event(rule, area, hit.kinds, hit.c, at);
        if (ev) events.push(ev);
      }
      this.recordInside(res.inside.map((h) => h.c), at);
    }
    this.baselined.add(key);
    try {
      this.d.store.commitTrafficWatch(events, seenFires, at);
    } catch (e) {
      this.setStatus(rule, source, { ok: false, error: 'The notices could not be saved.' }, nowMs);
      this.d.log?.(`[traffic-watch] commit: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.setStatus(rule, source, { ok: true, error: null, inside, baseline: baseline && source !== 'fire', capped }, nowMs);
    if (events.length && rule.desktop) this.pending.set(rule.areaId, [...(this.pending.get(rule.areaId) ?? []), ...events]);
  }

  private event(rule: TrafficWatchRule, area: WatchGeometry, kinds: TrafficWatchEvent['kinds'], c: TrafficCandidate, at: string): TrafficWatchEvent | null {
    const r = c.record;
    const parsed = trafficWatchEventSchema.safeParse({
      id: randomUUID(), areaId: rule.areaId, areaName: area.areaName, kind: kinds[0], kinds, layer: c.layer,
      rid: r.id.slice(0, 120), label: (r.label || r.id).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80) || 'Unknown',
      detail: trafficDetail(c.layer, r).replace(/[\u0000-\u001f\u007f]/g, ' '),
      lat: r.lat, lon: r.lon, observedAt: r.observedAt ?? at, detectedAt: at,
      source: (r.source || 'open feed').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80), read: false,
    });
    return parsed.success ? parsed.data : null;
  }

  /** Fixes and labels of objects seen inside a watched area, so the area can be replayed later. */
  private recordInside(items: TrafficCandidate[], at: string): void {
    const by = new Map<string, TrafficCandidate[]>();
    for (const c of items) by.set(c.layer, [...(by.get(c.layer) ?? []), c]);
    try {
      for (const [layer, list] of by) {
        this.d.store.addTrackPoints(layer, list.filter((c) => c.record.observedAt).map(({ record: r }) => ({ rid: r.id, t: r.observedAt!, lat: r.lat, lon: r.lon, alt: r.altM, heading: r.heading, ground: typeof r.props.onGround === 'boolean' ? r.props.onGround : null })));
        this.d.store.putTrackLabels(layer, list.map(({ layer: l, record: r }) => ({ rid: r.id, label: r.label || r.id, detail: trafficDetail(l, r) || null })), at);
      }
    } catch (e) {
      this.d.log?.(`[traffic-watch] record: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private setStatus(rule: TrafficWatchRule, source: TrafficSource, s: { ok: boolean; error: string | null; inside?: number; baseline?: boolean; capped?: number }, nowMs: number): void {
    const held = this.statuses.get(rule.areaId) ?? { areaId: rule.areaId, sources: {}, notes: [], capped: 0 };
    const prev = held.sources[source];
    held.sources[source] = { at: new Date(nowMs).toISOString(), ok: s.ok, error: s.error, inside: s.ok ? (s.inside ?? 0) : (prev?.inside ?? 0), baseline: s.baseline ?? false };
    held.capped = (s.capped ?? 0) > 0 ? held.capped + (s.capped ?? 0) : held.capped;
    held.notes = this.notes(rule);
    this.statuses.set(rule.areaId, held);
    this.error = null;
  }

  /** At most one Windows notification per area per minute; later arrivals are folded into the next one. */
  private flushNotices(nowMs: number): void {
    for (const [areaId, events] of this.pending) {
      if (!events.length) continue;
      if (nowMs - (this.lastNotice.get(areaId) ?? 0) < 60_000) continue;
      const order = ['emergency', 'milAircraft', 'tanker', 'fire', 'anyAircraft', 'anyShip'];
      const sorted = [...events].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
      const text = noticeText(sorted);
      try { this.d.notify({ ...text, areaId, eventId: sorted[0].id }); } catch { /* the saved notice remains in the bell */ }
      this.lastNotice.set(areaId, nowMs);
      this.pending.set(areaId, []);
    }
  }

  /** Called by the layer manager after a live layer refresh, so watched kinds are seen at the live cadence. */
  liveRecordsChanged(id: LayerId, records: readonly GeoRecord[]): void {
    if (!this.running || (id !== 'aircraftMil' && id !== 'vessels' && id !== 'fires')) return;
    const which = id === 'aircraftMil' ? 'mil' : id === 'vessels' ? 'sea' : 'fire';
    this.shared[which] = { at: this.now().getTime(), records: [...records] };
  }
}
