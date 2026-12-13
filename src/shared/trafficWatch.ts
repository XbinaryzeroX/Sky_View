// Traffic watches on a drawn area: local notices when an aircraft, ship or fire detection of a chosen kind is first
// seen inside the area. These are observations from the same open feeds the map uses, never official warnings, and
// they are only as complete as those feeds: an aircraft without ADS-B or a ship with AIS off is never seen.
import { z } from 'zod';
import { aircraftClass, specialCode } from './aircraft';
import { areaWatchContains, type WatchGeometry } from './areaWatch';
import type { GeoRecord } from './layers';

export const TRAFFIC_KINDS = ['emergency', 'milAircraft', 'anyAircraft', 'tanker', 'anyShip', 'fire'] as const;
export type TrafficKind = (typeof TRAFFIC_KINDS)[number];

export const TRAFFIC_KIND_LABEL: Record<TrafficKind, string> = {
  emergency: 'Aircraft reporting an emergency code',
  milAircraft: 'Military aircraft',
  anyAircraft: 'Any aircraft',
  tanker: 'Tankers',
  anyShip: 'Any ship',
  fire: 'New fire detections',
};

/** Short words for a notice title. */
export const TRAFFIC_KIND_NOUN: Record<TrafficKind, string> = {
  emergency: 'Emergency code', milAircraft: 'Military aircraft', anyAircraft: 'Aircraft',
  tanker: 'Tanker', anyShip: 'Ship', fire: 'Fire detection',
};

export type TrafficSource = 'air' | 'sea' | 'fire';
export const KIND_SOURCE: Record<TrafficKind, TrafficSource> = {
  emergency: 'air', milAircraft: 'air', anyAircraft: 'air', tanker: 'sea', anyShip: 'sea', fire: 'fire',
};

export const MAX_TRAFFIC_WATCH_RULES = 20;
export const MAX_TRAFFIC_WATCH_EVENTS = 1000;
/** An object seen again after this long out of sight counts as entering again. Shorter gaps are usually coverage. */
export const TRAFFIC_REENTRY_MS = 20 * 60_000;
/** Positions older than this are not used to decide that something entered: they say where it was, not where it is. */
export const TRAFFIC_MAX_FIX_AGE_MS = 10 * 60_000;
/** A fire detection acquired more than this before the watch started is never reported. */
export const FIRE_MAX_AGE_MS = 24 * 3600_000;
/** Notices one check can add per area; the rest are counted, not dropped silently. */
export const MAX_EVENTS_PER_CHECK = 25;

const areaId = z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
const time = z.string().datetime();
const text = (max: number) => z.string().min(1).max(max).refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Control characters are unsupported.');

export const trafficWatchInputSchema = z.object({
  areaId,
  kinds: z.array(z.enum(TRAFFIC_KINDS)).min(1).max(TRAFFIC_KINDS.length).refine((k) => new Set(k).size === k.length, 'Each kind once.'),
  enabled: z.boolean(),
  desktop: z.boolean(),
}).strict();
export type TrafficWatchInput = z.infer<typeof trafficWatchInputSchema>;

export const trafficWatchRuleSchema = trafficWatchInputSchema.extend({ createdAt: time, updatedAt: time, armedAt: time }).strict();
export type TrafficWatchRule = z.infer<typeof trafficWatchRuleSchema>;

export const trafficWatchEventSchema = z.object({
  id: text(80),
  areaId,
  areaName: text(120),
  kind: z.enum(TRAFFIC_KINDS),
  /** Every chosen kind this object matched, e.g. a military aircraft reporting an emergency. */
  kinds: z.array(z.enum(TRAFFIC_KINDS)).min(1).max(TRAFFIC_KINDS.length),
  layer: z.enum(['aircraft', 'aircraftMil', 'vessels', 'fires']),
  rid: text(120),
  label: text(80),
  detail: z.string().max(200),
  lat: z.number().finite().min(-90).max(90),
  lon: z.number().finite().min(-180).max(180),
  /** The source's own time for this position or detection. */
  observedAt: time,
  /** When this app found it inside the area. */
  detectedAt: time,
  source: text(80),
  read: z.boolean(),
}).strict();
export type TrafficWatchEvent = z.infer<typeof trafficWatchEventSchema>;

export interface TrafficSourceStatus {
  at: string;
  ok: boolean;
  /** Objects of the chosen kinds inside the area at the last check. */
  inside: number;
  error: string | null;
  /** The first good check after arming records what is already there without notices. */
  baseline: boolean;
}

export interface TrafficWatchRuleStatus {
  areaId: string;
  sources: Partial<Record<TrafficSource, TrafficSourceStatus>>;
  /** Coverage limits that apply to this area, said plainly. */
  notes: string[];
  /** Notices left out because one check found more than MAX_EVENTS_PER_CHECK. */
  capped: number;
}

export interface TrafficWatchState {
  rules: TrafficWatchRule[];
  events: TrafficWatchEvent[];
  status: TrafficWatchRuleStatus[];
  error: string | null;
}

export const EMPTY_TRAFFIC_STATE: TrafficWatchState = { rules: [], events: [], status: [], error: null };

/** Which watch kinds a record matches, independent of what any rule chose. */
export function trafficKinds(layer: 'aircraft' | 'aircraftMil' | 'vessels' | 'fires', r: GeoRecord): TrafficKind[] {
  if (layer === 'fires') return ['fire'];
  if (layer === 'vessels') {
    const out: TrafficKind[] = [];
    const t = typeof r.props.shipType === 'number' ? r.props.shipType : null;
    // AIS ship types 80–89: tankers (ITU-R M.1371).
    if (t !== null && t >= 80 && t <= 89) out.push('tanker');
    out.push('anyShip');
    return out;
  }
  const out: TrafficKind[] = [];
  const code = specialCode(r);
  if (code && code.code !== 'reserved') out.push('emergency');
  const cls = aircraftClass(r);
  if (layer === 'aircraftMil' || r.props.militaryFlag === true || cls === 'fighter' || cls === 'military') out.push('milAircraft');
  out.push('anyAircraft');
  return out;
}

/** The kinds a rule asked for that this record matches, most specific first; empty when none. */
export function matchedKinds(rule: Pick<TrafficWatchRule, 'kinds'>, layer: 'aircraft' | 'aircraftMil' | 'vessels' | 'fires', r: GeoRecord): TrafficKind[] {
  const wanted = new Set(rule.kinds);
  return trafficKinds(layer, r).filter((k) => wanted.has(k));
}

export function ruleSources(rule: Pick<TrafficWatchRule, 'kinds'>): TrafficSource[] {
  return [...new Set(rule.kinds.map((k) => KIND_SOURCE[k]))];
}

/** Whether only the worldwide military list is needed for aircraft (no area query). */
export function militaryListOnly(rule: Pick<TrafficWatchRule, 'kinds'>): boolean {
  const air = rule.kinds.filter((k) => KIND_SOURCE[k] === 'air');
  return air.length > 0 && air.every((k) => k === 'milAircraft');
}

export interface TrafficCandidate { layer: 'aircraft' | 'aircraftMil' | 'vessels' | 'fires'; record: GeoRecord }

/** In-memory presence for one area and source: object key → last time it was seen inside (ms). */
export type Presence = Map<string, number>;

export interface TrafficCheck {
  /** Objects of the chosen kinds inside the area, with their matched kinds. */
  inside: { c: TrafficCandidate; kinds: TrafficKind[] }[];
  /** Those that entered: not seen inside within TRAFFIC_REENTRY_MS. Empty on a baseline check. */
  entered: { c: TrafficCandidate; kinds: TrafficKind[] }[];
}

/**
 * One check of moving objects (aircraft or ships) against one area. `presence` is updated in place. Positions older
 * than TRAFFIC_MAX_FIX_AGE_MS are ignored. When `baseline` is true nothing is reported as entering: what is already
 * inside when a watch starts did not "enter".
 */
export function checkMovers(rule: Pick<TrafficWatchRule, 'kinds'>, area: Pick<WatchGeometry, 'bbox' | 'geometry'>, candidates: readonly TrafficCandidate[], presence: Presence, now: number, baseline: boolean): TrafficCheck {
  const inside: TrafficCheck['inside'] = [];
  const entered: TrafficCheck['entered'] = [];
  const done = new Set<string>();
  for (const c of candidates) {
    if (c.layer === 'fires') continue;
    const key = moverKey(c);
    if (done.has(key)) continue;
    // An aircraft reported on the ground did not fly into the area: it appears and vanishes as receivers at an airport
    // pick it up while it taxis (seen in the 2026-12-13 London check). Ships are unaffected.
    if (c.layer !== 'vessels' && c.record.props.onGround === true) continue;
    const kinds = matchedKinds(rule, c.layer, c.record);
    if (!kinds.length) continue;
    const at = c.record.observedAt ? Date.parse(c.record.observedAt) : NaN;
    if (!Number.isFinite(at) || now - at > TRAFFIC_MAX_FIX_AGE_MS || at - now > 2 * 60_000) continue;
    if (!areaWatchContains(area, c.record.lat, c.record.lon)) continue;
    done.add(key);
    inside.push({ c, kinds });
    const last = presence.get(key);
    if (!baseline && (last === undefined || now - last > TRAFFIC_REENTRY_MS)) entered.push({ c, kinds });
    presence.set(key, now);
  }
  // Forget objects long out of sight so presence stays bounded.
  for (const [k, t] of presence) if (now - t > 6 * TRAFFIC_REENTRY_MS) presence.delete(k);
  return { inside, entered };
}

/** Aircraft from both aircraft layers share one key (the transponder address), ships their MMSI. */
export function moverKey(c: TrafficCandidate): string {
  return `${c.layer === 'vessels' ? 'sea' : c.layer === 'fires' ? 'fire' : 'air'}:${c.record.id}`;
}

/**
 * Fire detections inside the area acquired after the watch started (less the publisher's delay is not assumed) and
 * not reported before. `seen` holds fire ids already reported or baselined for this area.
 */
export function checkFires(area: Pick<WatchGeometry, 'bbox' | 'geometry'>, fires: readonly GeoRecord[], seen: ReadonlySet<string>, armedAt: number): { inside: GeoRecord[]; fresh: GeoRecord[] } {
  const inside: GeoRecord[] = [];
  const fresh: GeoRecord[] = [];
  for (const f of fires) {
    if (!areaWatchContains(area, f.lat, f.lon)) continue;
    inside.push(f);
    const at = f.observedAt ? Date.parse(f.observedAt) : NaN;
    if (!Number.isFinite(at) || at <= armedAt || seen.has(f.id)) continue;
    fresh.push(f);
  }
  return { inside, fresh };
}

/** A plain one-line description of the object for the notice, from reported fields only. */
export function trafficDetail(layer: TrafficCandidate['layer'], r: GeoRecord): string {
  const p = r.props;
  const bits: string[] = [];
  if (layer === 'fires') {
    if (typeof p.frpMW === 'number') bits.push(`${p.frpMW.toFixed(1)} MW radiative power`);
    if (typeof p.confidence === 'string' || typeof p.confidence === 'number') bits.push(`confidence ${p.confidence}`);
    if (typeof p.satellite === 'string') bits.push(p.satellite);
    return bits.join(' · ').slice(0, 200);
  }
  if (layer === 'vessels') {
    if (r.category) bits.push(r.category);
    else if (typeof p.shipType === 'number') bits.push(`AIS type ${p.shipType}`);
    if (typeof p.destinationReported === 'string' && p.destinationReported) bits.push(`reported destination ${p.destinationReported}`);
    if (r.speedKts !== null) bits.push(`${Math.round(r.speedKts)} kn`);
    return bits.join(' · ').slice(0, 200);
  }
  const code = specialCode(r);
  if (code) bits.push(code.label);
  if (typeof p.type === 'string' && p.type) bits.push(p.type);
  if (typeof p.registration === 'string' && p.registration) bits.push(p.registration);
  if (r.altM !== null) bits.push(`${Math.round(r.altM * 3.28084).toLocaleString('en-US')} ft`);
  if (r.speedKts !== null) bits.push(`${Math.round(r.speedKts)} kn`);
  return bits.join(' · ').slice(0, 200);
}

/** The text of a desktop notice for one or more events in one area. */
export function noticeText(events: readonly Pick<TrafficWatchEvent, 'kind' | 'label' | 'areaName' | 'detail'>[]): { title: string; body: string } {
  const first = events[0];
  const title = `${TRAFFIC_KIND_NOUN[first.kind]} in ${first.areaName}`.slice(0, 120);
  const lead = `${first.label}${first.detail ? ` (${first.detail})` : ''}`;
  const more = events.length > 1 ? ` and ${events.length - 1} more` : '';
  return { title, body: `${lead}${more}. Seen by open feeds; not an official warning.`.slice(0, 250) };
}

/**
 * Whether a box's centre lies in the U.S. regions of the default FIRMS files (contiguous U.S. and Hawaii, Alaska).
 * Used only to warn that the Global fire region is needed; it never filters data.
 */
export function inUsFireCoverage(b: readonly [number, number, number, number]): boolean {
  const lat = (b[1] + b[3]) / 2;
  let lon = (b[0] + b[2]) / 2;
  lon = lon > 180 ? lon - 360 : lon < -180 ? lon + 360 : lon;
  const boxes: [number, number, number, number][] = [[-125, 24, -66, 50], [-161, 18, -154, 23], [-170, 51, -129, 72]];
  return boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);
}
