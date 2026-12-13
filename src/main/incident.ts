// Reads what the store recorded for one area and window and hands it to the pure report builder (shared/incident.ts).
import { compileWatchGeometry } from '../shared/areaWatch';
import type { AnnotationDocument } from '../shared/geojsonAnnotations';
import { buildIncidentReport, incidentQuerySchema, type IncidentQuery, type IncidentReport } from '../shared/incident';
import type { AtlasStore } from './store';

/** Fix rows read for one report (about 20 MB in memory at most). */
export const INCIDENT_FIX_LIMIT = 200_000;

const wrap = (x: number) => (x > 180 ? x - 360 : x < -180 ? x + 360 : x);

export function incidentReport(store: AtlasStore, value: IncidentQuery, now: Date): IncidentReport {
  const q = incidentQuerySchema.parse(value);
  if (Date.parse(q.from) > now.getTime()) throw new Error('The window starts in the future.');
  let areaName = 'Selected box';
  let box: [number, number, number, number];
  let area = null;
  if (q.areaId) {
    const annotation: AnnotationDocument | null = store.getAnnotation(q.areaId);
    if (!annotation) throw new Error('That area no longer exists.');
    area = compileWatchGeometry(annotation);
    areaName = area.areaName;
    const [w, s, e, n] = area.bbox;
    box = e - w >= 360 ? [-180, s, 180, n] : [wrap(w), s, wrap(e), n];
  } else {
    box = q.box!;
  }
  const to = q.to > now.toISOString() ? now.toISOString() : q.to;
  const fixes = store.trackPointsIn(box, q.from, to, INCIDENT_FIX_LIMIT);
  const keys = new Map<string, { layer: string; rid: string }>();
  for (const f of fixes) {
    keys.set(`${f.layer}\0${f.rid}`, { layer: f.layer, rid: f.rid });
    // Military-flagged aircraft share their address with the all-aircraft layer, so either label names them.
    if (f.layer === 'aircraftMil') keys.set(`aircraft\0${f.rid}`, { layer: 'aircraft', rid: f.rid });
    if (f.layer === 'aircraft') keys.set(`aircraftMil\0${f.rid}`, { layer: 'aircraftMil', rid: f.rid });
  }
  return buildIncidentReport({
    query: { ...q, to },
    areaName,
    box,
    area,
    fixes,
    fixLimitHit: fixes.length >= INCIDENT_FIX_LIMIT,
    labels: store.trackLabels([...keys.values()]),
    fires: store.firesIn(box, q.from, to),
    history: store.historyIn(box, q.from, to),
    notices: store.trafficWatchEventsBetween(q.from, to),
    now,
  });
}
