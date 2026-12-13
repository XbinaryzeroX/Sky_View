// "Watch for aircraft, ships and fires" on a drawn area: which kinds to report, whether to show a Windows
// notification, and what the last checks found. The main process does the checking (main/layers/trafficWatcher.ts).
import { useEffect, useId, useRef, useState } from 'react';
import {
  ruleSources, TRAFFIC_KIND_LABEL, TRAFFIC_KINDS, trafficWatchInputSchema,
  type TrafficKind, type TrafficSource, type TrafficWatchInput, type TrafficWatchRule, type TrafficWatchRuleStatus, type TrafficWatchState,
} from '../../shared/trafficWatch';
import { errorText, type Annotation } from '../lib/api';
import { utcTime } from '../lib/format';
import './areaWatchControl.css';

export interface TrafficWatchControls {
  state: TrafficWatchState;
  onSave(rule: TrafficWatchInput): Promise<unknown>;
  onRemove(areaId: string): Promise<unknown>;
  /** Opens incident replay for this area over the last few hours. */
  onReplay(areaId: string): void;
}

const DEFAULT_KINDS: TrafficKind[] = ['emergency', 'milAircraft', 'fire'];
const SOURCE_NAME: Record<TrafficSource, string> = { air: 'Aircraft', sea: 'Ships', fire: 'Fires' };

/** One line per checked source: when, how many inside, or why it failed. */
export function TrafficStatusLines({ rule, status }: { rule: TrafficWatchRule; status: TrafficWatchRuleStatus | undefined }) {
  return <ul className="traffic-status small">
    {ruleSources(rule).map((src) => {
      const s = status?.sources[src];
      if (!rule.enabled) return <li key={src}>{SOURCE_NAME[src]}: paused.</li>;
      if (!s) return <li key={src} className="muted">{SOURCE_NAME[src]}: waiting for the first check.</li>;
      if (!s.ok) return <li key={src} className="error-line">{SOURCE_NAME[src]}: last check failed at {utcTime(s.at)}: {s.error}. Arrivals may be missed until it succeeds; this is not "nothing seen".</li>;
      return <li key={src}>{SOURCE_NAME[src]}: checked {utcTime(s.at)} · {s.inside} of the chosen kinds inside{s.baseline ? ' (already there when the watch started, so not reported)' : ''}.</li>;
    })}
    {status && status.capped > 0 && <li className="note">{status.capped} arrivals were not saved as separate notices because one check found more than 25.</li>}
  </ul>;
}

export function TrafficWatchControl({ area, controls }: { area: Annotation; controls: TrafficWatchControls }) {
  const rule = controls.state.rules.find((r) => r.areaId === area.id);
  const status = controls.state.status.find((s) => s.areaId === area.id);
  const count = controls.state.events.filter((e) => e.areaId === area.id).length;
  const [expanded, setExpanded] = useState(false);
  const [kinds, setKinds] = useState<TrafficKind[]>(rule?.kinds ?? DEFAULT_KINDS);
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [desktop, setDesktop] = useState(rule?.desktop ?? true);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const editorId = useId();
  useEffect(() => {
    setKinds(rule?.kinds ?? DEFAULT_KINDS);
    setEnabled(rule?.enabled ?? true);
    setDesktop(rule?.desktop ?? true);
  }, [area.id, rule?.updatedAt]);

  async function save() {
    if (working.current) return;
    setError(null); setMessage(null);
    const parsed = trafficWatchInputSchema.safeParse({ areaId: area.id, kinds: TRAFFIC_KINDS.filter((k) => kinds.includes(k)), enabled, desktop });
    if (!parsed.success) { setError('Choose at least one kind of traffic to watch for.'); return; }
    working.current = true; setBusy('save');
    try {
      await controls.onSave(parsed.data);
      setMessage(enabled ? 'Watch saved. What is already inside is noted at the first check; new arrivals appear in the bell.' : 'Watch saved paused.');
    } catch (e) {
      setError(`The watch could not be saved: ${errorText(e)}`);
    } finally { working.current = false; setBusy(null); }
  }

  async function remove() {
    if (working.current || !rule) return;
    working.current = true; setBusy('remove'); setError(null); setMessage(null);
    try {
      await controls.onRemove(area.id);
      setExpanded(false);
      setMessage('Watch and its saved notices removed. The area stays saved; recorded movement stays in history.');
    } catch (e) {
      setError(`The watch could not be removed: ${errorText(e)}`);
    } finally { working.current = false; setBusy(null); }
  }

  const summary = rule ? `Traffic watch · ${rule.enabled ? 'On' : 'Paused'} · ${rule.kinds.length} ${rule.kinds.length === 1 ? 'kind' : 'kinds'}` : 'Watch for aircraft, ships and fires…';
  return <div className="area-watch-control traffic-watch-control">
    <div className="area-watch-heading">
      <button type="button" className="link-btn small" aria-expanded={expanded} aria-controls={editorId} disabled={busy !== null}
        aria-label={`Traffic watch for ${area.name}`} onClick={() => setExpanded(!expanded)}>{summary}</button>
      {rule && <span className="small muted">{count} saved {count === 1 ? 'notice' : 'notices'}</span>}
      <button type="button" className="link-btn small" onClick={() => controls.onReplay(area.id)}>Replay this area…</button>
    </div>
    {rule && <TrafficStatusLines rule={rule} status={status} />}
    {expanded && <div id={editorId}>
      {rule && <p className="small muted">{rule.enabled ? 'Watching for arrivals since' : 'Paused; last started'} {utcTime(rule.armedAt)}.</p>}
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <fieldset disabled={busy !== null}>
          <legend className="small">Tell me when one of these enters {area.name}</legend>
          <div className="traffic-kinds">
            {TRAFFIC_KINDS.map((k) => <label key={k} className="traffic-kind">
              <input type="checkbox" checked={kinds.includes(k)} onChange={(e) => setKinds(e.target.checked ? [...kinds, k] : kinds.filter((x) => x !== k))} /> {TRAFFIC_KIND_LABEL[k]}
            </label>)}
          </div>
          {(kinds.includes('anyAircraft') || kinds.includes('anyShip')) && <p className="note small">“Any aircraft” and “Any ship” can mean many notices over a busy area.</p>}
          <label className="area-watch-enabled"><input type="checkbox" checked={desktop} onChange={(e) => setDesktop(e.target.checked)} /> Windows notification (at most one a minute per area)</label>
          <label className="area-watch-enabled"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> On</label>
          <div className="btn-row">
            <button type="submit" className="btn small-btn">{busy === 'save' ? 'Saving…' : rule ? 'Save watch' : 'Start watching'}</button>
            {rule && <button type="button" className="link-btn small" onClick={() => void remove()}>{busy === 'remove' ? 'Removing…' : 'Remove watch'}</button>}
          </div>
        </fieldset>
      </form>
      <p className="small muted">Checks run while Sky_View is open, even when the map is elsewhere: aircraft every 90 s, military aircraft and ships every 2 min, fires every 30 min (faster when that layer is on). What the checks see inside the area is recorded for replay.</p>
      {(status?.notes ?? []).map((n) => <p key={n} className="small muted">{n}</p>)}
    </div>}
    {message && <p className="small" role="status">{message}</p>}
    {error && <p className="error-line small" role="alert">{error}</p>}
  </div>;
}
