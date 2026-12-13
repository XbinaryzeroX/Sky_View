import { describe, expect, it } from 'vitest';
import { incidentReport } from '../src/main/incident';
import { AtlasStore } from '../src/main/store';
import type { AnnotationDocument } from '../src/shared/geojsonAnnotations';
import { incidentBriefingHtml, incidentQuerySchema } from '../src/shared/incident';
import { DEFAULT_SETTINGS } from '../src/shared/ipc';
import type { GeoRecord } from '../src/shared/layers';
import { tempDbPath } from './helpers';

const T0 = Date.parse('2026-12-13T10:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
// A triangle: (0,0) is inside, (1.5, 1.5) is inside the bounding box but outside the outline.
const tri: AnnotationDocument = { id: 'strait', kind: 'area', name: 'Strait <b>West</b>', color: '#ffd166', points: [[-2, -2], [2, -2], [-2, 2]], visible: true, createdAt: at(0) };

function store() {
  const s = new AtlasStore(tempDbPath());
  s.saveSettings({ ...DEFAULT_SETTINGS });
  s.putDoc('annotations', tri.id, tri, tri.createdAt);
  return s;
}
const fire = (id: string, lat: number, lon: number, min: number): GeoRecord => ({ id, lat, lon, altM: null, heading: null, speedKts: null, label: 'Fire detection · 8.0 MW', category: 'Day detection', observedAt: at(min), sourceUrl: null, source: 'NASA FIRMS (VIIRS NOAA-20)', props: { frpMW: 8 } });

describe('incident query', () => {
  it('needs an area or a box, an ordered window and at most 7 days', () => {
    const ok = { areaId: 'strait', box: null, from: at(0), to: at(60) };
    expect(incidentQuerySchema.safeParse(ok).success).toBe(true);
    expect(incidentQuerySchema.safeParse({ ...ok, areaId: null }).success).toBe(false);
    expect(incidentQuerySchema.safeParse({ ...ok, to: at(-1) }).success).toBe(false);
    expect(incidentQuerySchema.safeParse({ ...ok, to: at(8 * 24 * 60) }).success).toBe(false);
    expect(incidentQuerySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});

describe('incident report', () => {
  it('keeps what was recorded inside the drawn outline, names it and puts it on one timeline', () => {
    const s = store();
    s.addTrackPoints('aircraft', [
      { rid: 'abc123', t: at(5), lat: 0, lon: 0, alt: 9000, heading: 90 },
      { rid: 'abc123', t: at(7), lat: -0.2, lon: 0.1, alt: 9500, heading: 90 },
      { rid: 'outside', t: at(6), lat: 1.5, lon: 1.5, alt: 1000, heading: 0 },
      { rid: 'late', t: at(200), lat: 0, lon: 0, alt: 1000, heading: 0 },
    ]);
    s.addTrackPoints('vessels', [{ rid: '230000001', t: at(40), lat: -1, lon: -1, alt: null, heading: 10 }]);
    s.putTrackLabels('aircraft', [{ rid: 'abc123', label: 'RCH123', detail: 'C17' }], at(5));
    s.addFireDetections([fire('f1', -0.5, -0.5, 30), fire('f-out', 1.6, 1.6, 31)], at(120));
    const r = incidentReport(s, { areaId: 'strait', box: null, from: at(0), to: at(60) }, new Date(T0 + 3 * 3600_000));
    expect(r.areaName).toBe('Strait <b>West</b>');
    expect(r.objects.map((o) => [o.layer, o.rid, o.label, o.fixes])).toEqual([['aircraft', 'abc123', 'RCH123', 2], ['vessels', '230000001', '230000001', 1]]);
    expect(r.objects[0].maxAltM).toBe(9500);
    expect(r.fires.map((f) => f.id)).toEqual(['f1']);
    expect(r.timeline.map((e) => [e.t, e.kind])).toEqual([[at(5), 'arrive'], [at(7), 'leave'], [at(30), 'fire'], [at(40), 'arrive']]);
    // Fixes 33 minutes apart are two recorded stretches, not one.
    expect(r.coverage.spans).toEqual([{ from: at(5), to: at(7) }, { from: at(40), to: at(40) }]);
    expect(r.coverage.truncated).toBe(false);
  });

  it('never reaches past the present and states an empty window as empty', () => {
    const s = store();
    const now = new Date(T0 + 30 * 60_000);
    const r = incidentReport(s, { areaId: 'strait', box: null, from: at(0), to: at(600) }, now);
    expect(r.to).toBe(now.toISOString());
    expect(r.objects).toEqual([]);
    expect(r.coverage.spans).toEqual([]);
    expect(incidentBriefingHtml(r)).toContain('No movement was recorded inside this area in this window.');
    expect(() => incidentReport(s, { areaId: 'gone', box: null, from: at(0), to: at(10) }, now)).toThrow('no longer exists');
  });

  it('reads a box across the date line', () => {
    const s = store();
    s.addTrackPoints('vessels', [
      { rid: 'east', t: at(1), lat: 0, lon: -179.5, alt: null, heading: null },
      { rid: 'west', t: at(2), lat: 0, lon: 179.5, alt: null, heading: null },
      { rid: 'far', t: at(3), lat: 0, lon: 170, alt: null, heading: null },
    ]);
    const r = incidentReport(s, { areaId: null, box: [179, -1, -179, 1], from: at(0), to: at(10) }, new Date(T0 + 3600_000));
    expect(r.objects.map((o) => o.rid).sort()).toEqual(['east', 'west']);
  });

  it('includes watch notices of the area and history points inside it', () => {
    const s = store();
    s.putTrafficWatchRule({ areaId: 'strait', kinds: ['emergency'], enabled: true, desktop: false, createdAt: at(0), updatedAt: at(0), armedAt: at(0) });
    s.commitTrafficWatch([{ id: 'n1', areaId: 'strait', areaName: 'Strait', kind: 'emergency', kinds: ['emergency'], layer: 'aircraft', rid: 'd1', label: 'FORTE10', detail: 'Q4', lat: 0, lon: 0, observedAt: at(9), detectedAt: at(10), source: 'test', read: false }], [], at(10));
    const r = incidentReport(s, { areaId: 'strait', box: null, from: at(0), to: at(60) }, new Date(T0 + 3600_000));
    expect(r.notices.map((n) => n.id)).toEqual(['n1']);
    expect(r.timeline.find((e) => e.kind === 'notice')?.text).toBe('Watch notice: FORTE10 entered Strait');
  });
});

describe('incident briefing', () => {
  it('is standalone and escapes every value', () => {
    const s = store();
    s.addTrackPoints('aircraft', [{ rid: 'abc123', t: at(5), lat: 0, lon: 0, alt: 9000, heading: 90 }]);
    s.putTrackLabels('aircraft', [{ rid: 'abc123', label: '<script>alert(1)</script>', detail: '<img src=x onerror=1>' }], at(5));
    const html = incidentBriefingHtml(incidentReport(s, { areaId: 'strait', box: null, from: at(0), to: at(60) }, new Date(T0 + 3600_000)));
    expect(html).not.toMatch(/<script|<img|onerror=1>/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Strait &lt;b&gt;West&lt;/b&gt;');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/(src|href)="https?:\/\/(?!earthquake\.usgs\.gov|alerts?\.weather\.gov|api\.weather\.gov)/);
    expect(html).toContain('This is not an official report.');
  });
});
