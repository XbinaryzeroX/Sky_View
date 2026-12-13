import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TrafficWatchRule, TrafficWatchState } from '../src/shared/trafficWatch';
import { TrafficStatusLines, TrafficWatchControl, type TrafficWatchControls } from '../src/renderer/components/TrafficWatchControl';
import { DongleTuneButton } from '../src/renderer/components/AtcListen';
import { IncidentPanel } from '../src/renderer/components/IncidentPanel';
import type { Annotation } from '../src/renderer/lib/api';

vi.mock('../src/renderer/lib/api', () => ({
  api: { dongleTune: vi.fn(), dongleStop: vi.fn(), dongleGet: vi.fn(async () => ({ status: { configured: false } })), receiverList: vi.fn(async () => []) },
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
}));

const at = '2026-12-13T12:00:00.000Z';
const area: Annotation = { id: 'harbour', kind: 'area', name: 'Harbour', color: '#ffd166', points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], visible: true, createdAt: at };
const rule: TrafficWatchRule = { areaId: 'harbour', kinds: ['emergency', 'tanker', 'fire'], enabled: true, desktop: true, createdAt: at, updatedAt: at, armedAt: at };
const text = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const controls = (state: Partial<TrafficWatchState>): TrafficWatchControls => ({
  state: { rules: [], events: [], status: [], error: null, ...state }, onSave: vi.fn(async () => {}), onRemove: vi.fn(async () => {}), onReplay: vi.fn(),
});

describe('traffic watch controls', () => {
  it('offers a watch on a drawn area', () => {
    const out = text(renderToStaticMarkup(createElement(TrafficWatchControl, { area, controls: controls({}) })));
    expect(out).toContain('Watch for aircraft, ships and fires');
    expect(out).toContain('Replay this area');
  });

  it('says a failed check is not "nothing seen", and a baseline is not an arrival', () => {
    const out = text(renderToStaticMarkup(createElement(TrafficStatusLines, { rule, status: { areaId: 'harbour', capped: 0, notes: [], sources: {
      air: { at, ok: true, inside: 2, error: null, baseline: true },
      sea: { at, ok: false, inside: 0, error: 'Fintraffic: HTTP 503', baseline: false },
    } } })));
    expect(out).toContain('Aircraft: checked');
    expect(out).toContain('2 of the chosen kinds inside (already there when the watch started, so not reported)');
    expect(out).toContain('Ships: last check failed');
    expect(out).toContain('Fintraffic: HTTP 503');
    expect(out).toContain('this is not &quot;nothing seen&quot;');
    expect(out).toContain('Fires: waiting for the first check');
  });

  it('shows the saved watch with its count of notices', () => {
    const out = text(renderToStaticMarkup(createElement(TrafficWatchControl, { area, controls: controls({ rules: [rule], events: [] }) })));
    expect(out).toContain('Traffic watch · On · 3 kinds');
    expect(out).toContain('0 saved notices');
  });
});

describe('dongle tune button', () => {
  it('appears only for a frequency a dongle can tune', () => {
    expect(renderToStaticMarkup(createElement(DongleTuneButton, { mhz: 8.891, label: 'Shanwick' }))).toBe('');
    const out = renderToStaticMarkup(createElement(DongleTuneButton, { mhz: 119.1, label: 'KJFK Tower', primary: true }));
    expect(text(out)).toContain('Tune your dongle to KJFK Tower 119.100');
    expect(out).toContain('aria-pressed="false"');
  });
});

describe('incident replay panel', () => {
  it('starts with the drawn areas and the current view to choose from', () => {
    const out = text(renderToStaticMarkup(createElement(IncidentPanel, {
      areas: [area], initial: null, getViewBox: () => null, playing: false,
      onPlay: vi.fn(), onStopPlay: vi.fn(), onSeek: vi.fn(), onClose: vi.fn(),
    })));
    expect(out).toContain('Incident replay');
    expect(out).toContain('Harbour');
    expect(out).toContain('The current map view');
    expect(out).toContain('Build replay');
  });
});
