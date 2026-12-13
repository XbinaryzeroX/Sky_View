// Incident replay: everything Sky_View recorded inside one area during one time window, put on one timeline, and a
// standalone briefing of it. Built only from what was recorded (movement fixes, fire detections, history events and
// watch notices); periods with no recording are stated as gaps, never filled in.
import { z } from 'zod';
import { areaWatchContains, type WatchGeometry } from './areaWatch';
import { BRIEFING_STYLE, briefingSourceUrl, formatTime } from './briefing';
import { escapeHtml } from './sanitize';
import type { TrafficWatchEvent } from './trafficWatch';
import type { HistoryRecord } from './types';

export const MAX_INCIDENT_SPAN_MS = 7 * 86400_000;
export const MAX_INCIDENT_OBJECTS = 400;
export const MAX_INCIDENT_TIMELINE = 600;
/** Fixes further apart than this split a recorded span: replay has nothing in between. */
export const INCIDENT_GAP_MS = 10 * 60_000;

const lon = z.number().finite().min(-180).max(180);
const lat = z.number().finite().min(-85).max(85);
export const incidentQuerySchema = z.object({
  /** A drawn area, or null to use `box`. */
  areaId: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/).nullable(),
  /** [west, south, east, north]; west may exceed east across the date line. */
  box: z.tuple([lon, lat, lon, lat]).nullable(),
  from: z.string().datetime(),
  to: z.string().datetime(),
}).strict()
  .refine((q) => q.areaId !== null || q.box !== null, 'Choose an area or a box.')
  .refine((q) => q.box === null || q.box[1] < q.box[3], 'The box must have its south edge below its north edge.')
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), 'The start must be before the end.')
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= MAX_INCIDENT_SPAN_MS, 'Choose a window of 7 days or less.');
export type IncidentQuery = z.infer<typeof incidentQuerySchema>;

export type IncidentLayer = 'aircraft' | 'aircraftMil' | 'vessels' | 'transit' | 'rail';
const LAYER_NOUN: Record<string, string> = { aircraft: 'Aircraft', aircraftMil: 'Military-flagged aircraft', vessels: 'Ship', transit: 'Transit vehicle', rail: 'Train' };

export interface IncidentFix { layer: string; rid: string; t: string; lat: number; lon: number; altM: number | null; heading: number | null }
export interface IncidentObject {
  layer: string;
  rid: string;
  label: string;
  detail: string | null;
  firstSeen: string;
  lastSeen: string;
  fixes: number;
  /** Highest reported altitude inside the area, metres (aircraft only). */
  maxAltM: number | null;
}
export interface IncidentFire { id: string; lat: number; lon: number; acquiredAt: string; retrievedAt: string; label: string; source: string; frpMW: number | null }
export interface IncidentHazard { kind: 'alert' | 'quake'; title: string; time: string; severity: string | null; magnitude: number | null; lat: number; lon: number; url: string | null }
export interface IncidentEntry { t: string; kind: 'arrive' | 'leave' | 'fire' | 'quake' | 'alert' | 'notice'; text: string; lat: number | null; lon: number | null }

export interface IncidentReport {
  areaId: string | null;
  areaName: string;
  box: [number, number, number, number];
  from: string;
  to: string;
  generatedAt: string;
  objects: IncidentObject[];
  /** Objects left out of `objects` beyond MAX_INCIDENT_OBJECTS (the busiest are kept). */
  objectsOmitted: number;
  fires: IncidentFire[];
  hazards: IncidentHazard[];
  notices: TrafficWatchEvent[];
  timeline: IncidentEntry[];
  timelineOmitted: number;
  coverage: {
    fixes: number;
    /** Stretches with at least one recorded fix inside the area, merged across gaps shorter than INCIDENT_GAP_MS. */
    spans: { from: string; to: string }[];
    /** The fix query hit its row limit, so the latest part of the window may be missing. */
    truncated: boolean;
  };
}

export interface IncidentInputs {
  query: IncidentQuery;
  areaName: string;
  box: [number, number, number, number];
  area: Pick<WatchGeometry, 'bbox' | 'geometry'> | null;
  fixes: readonly IncidentFix[];
  fixLimitHit: boolean;
  labels: ReadonlyMap<string, { label: string; detail: string | null }>;
  fires: readonly { id: string; lat: number; lon: number; acquiredAt: string; retrievedAt: string; label: string; source: string; props: Record<string, unknown> }[];
  history: readonly HistoryRecord[];
  notices: readonly TrafficWatchEvent[];
  now: Date;
}

function inBoxLon(box: readonly [number, number, number, number], lonV: number): boolean {
  return box[0] <= box[2] ? lonV >= box[0] && lonV <= box[2] : lonV >= box[0] || lonV <= box[2];
}

/** Assembles the report. Pure: all rows come from the store, and the area polygon (if any) refines the box. */
export function buildIncidentReport(i: IncidentInputs): IncidentReport {
  const inside = (la: number, lo: number) => (i.area ? areaWatchContains(i.area, la, lo) : la >= i.box[1] && la <= i.box[3] && inBoxLon(i.box, lo));
  const fixes = i.fixes.filter((f) => inside(f.lat, f.lon));
  const objects = new Map<string, IncidentObject>();
  const times: number[] = [];
  for (const f of fixes) {
    const key = `${f.layer}\0${f.rid}`;
    const o = objects.get(key);
    times.push(Date.parse(f.t));
    const alt = f.layer.startsWith('aircraft') && f.altM !== null ? f.altM : null;
    if (!o) {
      const named = i.labels.get(key) ?? (f.layer === 'aircraftMil' ? i.labels.get(`aircraft\0${f.rid}`) : f.layer === 'aircraft' ? i.labels.get(`aircraftMil\0${f.rid}`) : undefined);
      objects.set(key, { layer: f.layer, rid: f.rid, label: named?.label ?? f.rid, detail: named?.detail ?? null, firstSeen: f.t, lastSeen: f.t, fixes: 1, maxAltM: alt });
    } else {
      if (f.t < o.firstSeen) o.firstSeen = f.t;
      if (f.t > o.lastSeen) o.lastSeen = f.t;
      o.fixes++;
      if (alt !== null && (o.maxAltM === null || alt > o.maxAltM)) o.maxAltM = alt;
    }
  }
  const allObjects = [...objects.values()].sort((a, b) => a.firstSeen.localeCompare(b.firstSeen) || a.label.localeCompare(b.label));
  const kept = allObjects.length > MAX_INCIDENT_OBJECTS
    ? new Set([...allObjects].sort((a, b) => b.fixes - a.fixes).slice(0, MAX_INCIDENT_OBJECTS))
    : null;
  const listed = kept ? allObjects.filter((o) => kept.has(o)) : allObjects;

  const fires: IncidentFire[] = i.fires.filter((f) => inside(f.lat, f.lon)).map((f) => ({
    id: f.id, lat: f.lat, lon: f.lon, acquiredAt: f.acquiredAt, retrievedAt: f.retrievedAt, label: f.label, source: f.source,
    frpMW: typeof f.props.frpMW === 'number' ? f.props.frpMW : null,
  }));
  const hazards: IncidentHazard[] = i.history.filter((h) => h.lat !== null && h.lon !== null && inside(h.lat, h.lon)).map((h) => ({
    kind: h.kind, title: h.title, time: h.eventTime ?? h.firstObservedAt, severity: h.severity, magnitude: h.magnitude, lat: h.lat!, lon: h.lon!, url: h.sourceUrl,
  }));
  const notices = i.notices.filter((n) => (i.query.areaId ? n.areaId === i.query.areaId : inside(n.lat, n.lon)));

  const entries: IncidentEntry[] = [];
  const from = i.query.from, to = i.query.to;
  for (const o of listed) {
    const noun = LAYER_NOUN[o.layer] ?? 'Object';
    const name = o.label === o.rid ? `${noun} ${o.rid}` : `${noun} ${o.label}`;
    // First and last fixes inside the window; a fix at the window edge may mean it was already there or stayed.
    entries.push({ t: o.firstSeen, kind: 'arrive', text: `${name} first recorded inside${o.detail ? ` (${o.detail})` : ''}`, lat: null, lon: null });
    if (o.lastSeen !== o.firstSeen) entries.push({ t: o.lastSeen, kind: 'leave', text: `${name} last recorded inside`, lat: null, lon: null });
  }
  for (const f of fires) entries.push({ t: f.acquiredAt, kind: 'fire', text: `${f.label} (satellite overpass time)`, lat: f.lat, lon: f.lon });
  for (const h of hazards) entries.push({ t: h.time, kind: h.kind, text: h.kind === 'quake' ? `Earthquake: ${h.title}` : `Alert: ${h.title}`, lat: h.lat, lon: h.lon });
  for (const n of notices) entries.push({ t: n.detectedAt, kind: 'notice', text: `Watch notice: ${n.label} entered ${n.areaName}`, lat: n.lat, lon: n.lon });
  const timeline = entries.filter((e) => e.t >= from && e.t <= to).sort((a, b) => a.t.localeCompare(b.t) || a.kind.localeCompare(b.kind));

  times.sort((a, b) => a - b);
  const spans: { from: string; to: string }[] = [];
  let start = NaN, last = NaN;
  for (const t of times) {
    if (!Number.isFinite(t)) continue;
    if (Number.isFinite(last) && t - last <= INCIDENT_GAP_MS) { last = t; continue; }
    if (Number.isFinite(start)) spans.push({ from: new Date(start).toISOString(), to: new Date(last).toISOString() });
    start = t; last = t;
  }
  if (Number.isFinite(start)) spans.push({ from: new Date(start).toISOString(), to: new Date(last).toISOString() });

  return {
    areaId: i.query.areaId, areaName: i.areaName, box: i.box, from, to, generatedAt: i.now.toISOString(),
    objects: listed, objectsOmitted: allObjects.length - listed.length, fires, hazards, notices,
    timeline: timeline.slice(0, MAX_INCIDENT_TIMELINE), timelineOmitted: Math.max(0, timeline.length - MAX_INCIDENT_TIMELINE),
    coverage: { fixes: fixes.length, spans, truncated: i.fixLimitHit },
  };
}

function counts(r: IncidentReport): string {
  const air = r.objects.filter((o) => o.layer.startsWith('aircraft')).length;
  const sea = r.objects.filter((o) => o.layer === 'vessels').length;
  const other = r.objects.length - air - sea;
  return [`${air} aircraft`, `${sea} ships`, other ? `${other} other vehicles` : null, `${r.fires.length} fire detections`, `${r.hazards.length} alerts and earthquakes`, `${r.notices.length} watch notices`].filter(Boolean).join(' · ');
}

/** Plain summary line for the panel. */
export function incidentSummary(r: IncidentReport): string {
  return counts(r);
}

/** A standalone HTML briefing: no scripts, no remote resources, every value escaped. */
export function incidentBriefingHtml(r: IncidentReport, timeZone?: string): string {
  const t = (iso: string) => escapeHtml(formatTime(iso, timeZone));
  const parts: string[] = [];
  parts.push(`<h1>Sky_View incident replay: ${escapeHtml(r.areaName)}</h1>`);
  parts.push(`<p class="muted">${t(r.from)} to ${t(r.to)}. Generated ${t(r.generatedAt)}.</p>`);
  parts.push(`<p class="note">Built only from what this copy of Sky_View recorded while it was running: movement fixes from layers that were on or from watches of this area, fire detections it downloaded, and history it kept. Anything not recorded is missing, not absent. This is not an official report.</p>`);
  parts.push(`<h2>Summary</h2><p>${escapeHtml(counts(r))}.</p>`);
  const [w, s, e, n] = r.box;
  parts.push(`<p class="small muted">Area bounds: ${escapeHtml(`${s.toFixed(3)}° to ${n.toFixed(3)}° latitude, ${w.toFixed(3)}° to ${e.toFixed(3)}° longitude`)}${r.areaId ? '; positions are tested against the drawn outline' : ''}.</p>`);
  parts.push('<h2>Recording coverage</h2>');
  if (!r.coverage.spans.length) parts.push('<p>No movement was recorded inside this area in this window.</p>');
  else parts.push(`<p>${r.coverage.fixes.toLocaleString('en-US')} recorded fixes in ${r.coverage.spans.length} stretch${r.coverage.spans.length === 1 ? '' : 'es'} (fixes more than 10 minutes apart start a new stretch):</p><ul>${r.coverage.spans.map((sp) => `<li>${t(sp.from)} to ${t(sp.to)}</li>`).join('')}</ul>`);
  if (r.coverage.truncated) parts.push('<p class="note">The recording limit for one report was reached; the end of the window may be missing. Choose a shorter window.</p>');
  parts.push('<h2>Timeline</h2>');
  if (!r.timeline.length) parts.push('<p>Nothing was recorded in this window.</p>');
  else parts.push(`<table><thead><tr><th>Time</th><th>What was recorded</th></tr></thead><tbody>${r.timeline.map((en) => `<tr><td>${t(en.t)}</td><td>${escapeHtml(en.text)}</td></tr>`).join('')}</tbody></table>`);
  if (r.timelineOmitted) parts.push(`<p class="small muted">${r.timelineOmitted} later entries are not listed.</p>`);
  if (r.objects.length) {
    parts.push('<h2>Vehicles recorded inside</h2>');
    parts.push(`<table><thead><tr><th>Name</th><th>Kind</th><th>First recorded</th><th>Last recorded</th><th>Fixes</th></tr></thead><tbody>${r.objects.map((o) => `<tr><td>${escapeHtml(o.label)}${o.detail ? `<br><span class="small muted">${escapeHtml(o.detail)}</span>` : ''}${o.label !== o.rid ? `<br><span class="small muted">${escapeHtml(o.rid)}</span>` : ''}</td><td>${escapeHtml(LAYER_NOUN[o.layer] ?? o.layer)}${o.maxAltM !== null ? `<br><span class="small muted">highest ${escapeHtml(Math.round(o.maxAltM * 3.28084).toLocaleString('en-US'))} ft reported</span>` : ''}</td><td>${t(o.firstSeen)}</td><td>${t(o.lastSeen)}</td><td>${o.fixes}</td></tr>`).join('')}</tbody></table>`);
    if (r.objectsOmitted) parts.push(`<p class="small muted">${r.objectsOmitted} more vehicles with fewer fixes are not listed.</p>`);
  }
  if (r.fires.length) {
    parts.push('<h2>Fire detections</h2><p class="small muted">Satellite hot pixels (NASA FIRMS). A detection is not a confirmed wildfire.</p>');
    parts.push(`<table><thead><tr><th>Overpass time</th><th>Position</th><th>Radiative power</th><th>Downloaded</th></tr></thead><tbody>${r.fires.map((f) => `<tr><td>${t(f.acquiredAt)}</td><td>${escapeHtml(`${f.lat.toFixed(4)}, ${f.lon.toFixed(4)}`)}</td><td>${f.frpMW === null ? 'not reported' : escapeHtml(`${f.frpMW.toFixed(1)} MW`)}</td><td>${t(f.retrievedAt)}</td></tr>`).join('')}</tbody></table>`);
  }
  if (r.hazards.length) {
    parts.push('<h2>Alerts and earthquakes</h2><p class="small muted">Only records with a point inside the area are listed; zone-only alerts without a point are not.</p>');
    parts.push(`<table><thead><tr><th>Time</th><th>Record</th><th>Source</th></tr></thead><tbody>${r.hazards.map((h) => {
      const url = briefingSourceUrl(h.url);
      return `<tr><td>${t(h.time)}</td><td>${escapeHtml(h.title)}${h.magnitude !== null ? ` <span class="small muted">M${escapeHtml(h.magnitude.toFixed(1))}</span>` : ''}${h.severity ? ` <span class="small muted">${escapeHtml(h.severity)}</span>` : ''}</td><td>${url ? `<a href="${escapeHtml(url)}">${h.kind === 'quake' ? 'USGS' : 'NWS'}</a>` : (h.kind === 'quake' ? 'USGS' : 'NWS')}</td></tr>`;
    }).join('')}</tbody></table>`);
  }
  if (r.notices.length) {
    parts.push('<h2>Watch notices</h2>');
    parts.push(`<table><thead><tr><th>Noticed</th><th>Object</th><th>Source time</th></tr></thead><tbody>${r.notices.map((n) => `<tr><td>${t(n.detectedAt)}</td><td>${escapeHtml(n.label)}${n.detail ? `<br><span class="small muted">${escapeHtml(n.detail)}</span>` : ''}</td><td>${t(n.observedAt)}</td></tr>`).join('')}</tbody></table>`);
  }
  parts.push('<h2>Sources</h2><ul class="small"><li>Aircraft: adsb.lol (ODbL 1.0) and other ADS-B networks as recorded; aircraft without ADS-B are not seen.</li><li>Ships: AIS sources configured in Sky_View (Fintraffic CC BY 4.0, AISStream).</li><li>Fires: NASA FIRMS VIIRS NOAA-20.</li><li>Alerts and earthquakes: NWS and USGS as recorded in history.</li></ul>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sky_View incident replay: ${escapeHtml(r.areaName)}</title><style>${BRIEFING_STYLE}</style></head><body>${parts.join('\n')}</body></html>`;
}
