// Incident replay: choose a drawn area (or the current view) and a time window, see everything Sky_View recorded
// there on one timeline, play it on the map, and save it as a briefing. Built from recordings only.
import { useEffect, useRef, useState } from 'react';
import { Download, Play, RefreshCw } from 'lucide-react';
import { incidentQuerySchema, incidentSummary, MAX_INCIDENT_SPAN_MS, type IncidentEntry, type IncidentQuery, type IncidentReport } from '../../shared/incident';
import { localInput } from '../../shared/timeline';
import { api, errorText, type Annotation } from '../lib/api';
import { localTime, utcTime } from '../lib/format';
import { FloatingPanel } from './FloatingMapControls';

export interface IncidentStart { areaId: string | null; from: string; to: string }

const KIND_TAG: Record<IncidentEntry['kind'], string> = { arrive: 'In', leave: 'Out', fire: 'Fire', quake: 'Quake', alert: 'Alert', notice: 'Notice' };

export function IncidentPanel({ areas, initial, getViewBox, playing, onPlay, onStopPlay, onSeek, onClose }: {
  areas: Annotation[];
  initial: IncidentStart | null;
  getViewBox(): [number, number, number, number] | null;
  /** The report currently playing on the map, if it is this one. */
  playing: boolean;
  onPlay(query: IncidentQuery, report: IncidentReport): void;
  onStopPlay(): void;
  onSeek(t: string, lat: number | null, lon: number | null): void;
  onClose(): void;
}) {
  const now = Date.now();
  const [areaId, setAreaId] = useState<string>(initial?.areaId ?? areas[0]?.id ?? 'view');
  const [from, setFrom] = useState(localInput(initial ? Date.parse(initial.from) : now - 3 * 3600_000));
  const [to, setTo] = useState(localInput(initial ? Date.parse(initial.to) : now));
  const [report, setReport] = useState<IncidentReport | null>(null);
  const [query, setQuery] = useState<IncidentQuery | null>(null);
  const [busy, setBusy] = useState<'load' | 'html' | 'pdf' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const request = useRef(0);

  function build(): IncidentQuery | null {
    const f = new Date(from).getTime(), t = new Date(to).getTime();
    if (!Number.isFinite(f) || !Number.isFinite(t)) { setError('Enter a start and an end time.'); return null; }
    if (t <= f) { setError('The end must be after the start.'); return null; }
    if (t - f > MAX_INCIDENT_SPAN_MS) { setError('Choose a window of 7 days or less.'); return null; }
    const box = areaId === 'view' ? getViewBox() : null;
    if (areaId === 'view' && !box) { setError('The current view could not be read. Move the map a little and try again.'); return null; }
    const parsed = incidentQuerySchema.safeParse({ areaId: areaId === 'view' ? null : areaId, box, from: new Date(f).toISOString(), to: new Date(Math.min(t, Date.now())).toISOString() });
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? 'Check the area and times.'); return null; }
    return parsed.data;
  }

  async function load(q: IncidentQuery | null = build()) {
    if (!q) return;
    const id = ++request.current;
    setBusy('load'); setError(null); setSaved(null);
    try {
      const r = await api.incidentReport(q);
      // A later request (or a closed panel) wins over this reply.
      if (id !== request.current) return;
      setReport(r); setQuery(q);
    } catch (e) {
      if (id === request.current) setError(`The replay could not be built: ${errorText(e)}`);
    } finally { if (id === request.current) setBusy(null); }
  }

  useEffect(() => {
    if (initial) void load();
    return () => { request.current++; };
    // Opened from a notice or an area: build at once with the given window (load reads the current form state).
  }, [initial]);

  async function exportAs(format: 'html' | 'pdf') {
    if (!query) return;
    setBusy(format); setError(null); setSaved(null);
    try {
      const path = await api.incidentExport(query, format);
      if (path) setSaved(`Saved ${format.toUpperCase()} briefing.`);
    } catch (e) {
      setError(`The briefing could not be saved: ${errorText(e)}`);
    } finally { setBusy(null); }
  }

  const empty = report && !report.objects.length && !report.fires.length && !report.hazards.length && !report.notices.length;
  return <FloatingPanel className="floating-left incident-panel" title="Incident replay" onClose={onClose}>
    <form className="incident-form" onSubmit={(e) => { e.preventDefault(); void load(); }}>
      <label className="field"><span>Area</span>
        <select value={areaId} onChange={(e) => setAreaId(e.target.value)}>
          {areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          <option value="view">The current map view</option>
        </select>
      </label>
      <div className="incident-times">
        <label className="field"><span>From (local)</span><input type="datetime-local" step={60} value={from} max={localInput(now)} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="field"><span>To (local)</span><input type="datetime-local" step={60} value={to} max={localInput(now)} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn small-btn" disabled={busy !== null}><RefreshCw size={14} aria-hidden="true" /> {busy === 'load' ? 'Building…' : report ? 'Rebuild' : 'Build replay'}</button>
        {!areas.length && <span className="small muted">Draw an area in Tools to replay a precise outline.</span>}
      </div>
    </form>
    {error && <p className="error-line small" role="alert">{error}</p>}
    {report && <div className="incident-report" aria-live="polite">
      <p className="small"><strong>{report.areaName}</strong>, {localTime(report.from)} to {localTime(report.to)}</p>
      <p className="small">{incidentSummary(report)}.</p>
      {report.coverage.spans.length
        ? <p className="small muted">Movement recorded in {report.coverage.spans.length} stretch{report.coverage.spans.length === 1 ? '' : 'es'}: {report.coverage.spans.slice(0, 4).map((s) => `${localTime(s.from)}–${localTime(s.to)}`).join(', ')}{report.coverage.spans.length > 4 ? ', …' : ''}. Outside these, nothing was recorded here; that is not the same as nothing happening.</p>
        : <p className="small muted">No movement was recorded here in this window. Turn a layer on over this area, or watch it, so Sky_View records it next time.</p>}
      {report.coverage.truncated && <p className="note small">This window holds more fixes than one replay reads; the end may be missing. Choose a shorter window.</p>}
      <div className="btn-row">
        {playing
          ? <button type="button" className="btn small-btn" onClick={onStopPlay}>Stop map replay</button>
          : <button type="button" className="btn primary small-btn" disabled={!query || !!empty} onClick={() => query && onPlay(query, report)}><Play size={14} aria-hidden="true" /> Play on map</button>}
        <button type="button" className="btn small-btn" disabled={busy !== null || !query} onClick={() => void exportAs('html')}><Download size={14} aria-hidden="true" /> {busy === 'html' ? 'Saving…' : 'Briefing (HTML)'}</button>
        <button type="button" className="btn small-btn" disabled={busy !== null || !query} onClick={() => void exportAs('pdf')}>{busy === 'pdf' ? 'Saving…' : 'PDF'}</button>
      </div>
      {saved && <p className="small" role="status">{saved}</p>}
      {report.timeline.length > 0 && <>
        <div className="diag-sub">What was recorded</div>
        <ol className="incident-timeline">
          {report.timeline.map((e, i) => <li key={`${e.t}-${i}`}>
            <button type="button" className="rec-item" onClick={() => onSeek(e.t, e.lat, e.lon)} title={utcTime(e.t)}>
              <span className={`tag incident-${e.kind}`}>{KIND_TAG[e.kind]}</span>
              <span className="rec-title">{e.text}</span>
              <span className="rec-meta"><time dateTime={e.t}>{localTime(e.t)}</time></span>
            </button>
          </li>)}
        </ol>
        {report.timelineOmitted > 0 && <p className="small muted">{report.timelineOmitted} later entries are in the briefing only.</p>}
      </>}
    </div>}
  </FloatingPanel>;
}
