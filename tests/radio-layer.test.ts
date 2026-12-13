// Live radio map layers (broadcast stations near the view; scanner and air-traffic relays worldwide): the fixed Radio Browser requests, located stations only, the fetcher's merge and failure
// handling, the relay's lookup of a map-picked station by id, and the play control in the record details.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FETCHERS, type FetchContext } from '../src/main/layers/fetchers';
import { createRadio } from '../src/main/radio';
import type { FetchJson } from '../src/main/feeds/http';
import { DEFAULT_SETTINGS } from '../src/shared/ipc';
import { LAYERS, type GeoRecord, type ViewState } from '../src/shared/layers';
import { LIVE_RADIO_TAGS, liveRadioUrls, RADIO_API, radioLayerUrls, stationRecords, type RadioStation } from '../src/shared/radio';
import { isAllowedExternalUrl } from '../src/shared/sanitize';

vi.mock('../src/renderer/lib/api', () => ({ api: {}, errorText: (e: unknown) => String(e) }));

const london: ViewState = { lat: 51.5, lon: -0.12, heightM: 400_000, bbox: [-3.5, 49.8, 3.3, 53.2] };
const row = (id: string, over: Record<string, unknown> = {}) => ({
  stationuuid: `00000000-0000-0000-0000-${id.padStart(12, '0')}`, name: `Station ${id}`, url_resolved: `https://stream.example.org/${id}`,
  tags: 'pop', country: 'United Kingdom', countrycode: 'GB', codec: 'MP3', bitrate: 128, geo_lat: 51.5, geo_long: -0.12, hls: 0, ...over,
});
const station = (over: Partial<RadioStation> = {}): RadioStation => ({ id: '00000000-0000-0000-0000-000000000001', name: 'A', kind: 'broadcast', country: null, countryCode: null, tags: [], codec: null, bitrate: null, lat: 10, lon: 20, homepage: null, distanceKm: null, ...over });

function ctx(fetchJson: FetchJson, view: ViewState | null = london): FetchContext {
  return { view, settings: DEFAULT_SETTINGS, fetchJson, fetchText: async () => ({ status: 200, text: '' }), userAgent: 'test fixture', store: null as never, localReceiverUrl: null, now: new Date('2026-12-08T12:00:00Z') };
}

describe('radio layer requests', () => {
  it('asks for located broadcast stations near the view from the fixed directory host', () => {
    const { urls, radiusKm } = radioLayerUrls(london);
    expect(urls).toHaveLength(1);
    for (const u of urls) {
      expect(u.startsWith(`${RADIO_API}/json/stations/search?`)).toBe(true);
      const q = new URL(u).searchParams;
      expect(q.get('has_geo_info')).toBe('true');
      expect(q.get('geo_lat')).toBe('51.500');
      expect(Number(q.get('geo_distance'))).toBe(radiusKm! * 1000);
    }
    expect(radiusKm).toBeGreaterThan(200);
    expect(radiusKm).toBeLessThan(400);
  });

  it('asks for located relays by tag, worldwide', () => {
    const urls = liveRadioUrls();
    expect(urls.map((u) => new URL(u).searchParams.get('tag'))).toEqual(LIVE_RADIO_TAGS);
    for (const u of urls) {
      expect(u.startsWith(`${RADIO_API}/json/stations/search?`)).toBe(true);
      expect(new URL(u).searchParams.get('has_geo_info')).toBe('true');
      expect(new URL(u).searchParams.has('geo_distance')).toBe(false);
    }
  });

  it('falls back to the worldwide list when zoomed out or before the view is known', () => {
    for (const view of [null, { ...london, heightM: 20_000_000 }]) {
      const { urls, radiusKm } = radioLayerUrls(view);
      expect(radiusKm).toBeNull();
      expect(urls.every((u) => !new URL(u).searchParams.has('geo_distance'))).toBe(true);
    }
  });

  it('measures a view across the date line correctly and caps the radius', () => {
    const fiji: ViewState = { lat: -17.7, lon: 179.5, heightM: 900_000, bbox: [176, -21, -177, -14] };
    expect(radioLayerUrls(fiji).radiusKm).toBeLessThan(800);
    const huge: ViewState = { lat: 0, lon: 0, heightM: 3_900_000, bbox: [-60, -50, 60, 50] };
    expect(radioLayerUrls(huge).radiusKm).toBe(2000);
  });
});

describe('station records', () => {
  it('keeps only stations with a real listed position and carries their kind', () => {
    const records = stationRecords([station(), station({ id: 'b', lat: null }), station({ id: 'c', lat: 0, lon: 0 }), station({ id: 'd', kind: 'atc' })]);
    expect(records.map((r) => [r.id, r.category])).toEqual([['00000000-0000-0000-0000-000000000001', 'broadcast'], ['d', 'atc']]);
    expect(records[0].source).toMatch(/as listed by the station/);
  });
});

describe('live radio fetchers', () => {
  it('broadcast layer keeps broadcast stations only and says where they are from', async () => {
    const seen: string[] = [];
    const result = await FETCHERS.radio(ctx(async (url) => {
      seen.push(url);
      return { status: 200, body: [row('1'), row('2', { name: 'County Fire Dispatch', tags: 'scanner' }), row('3', { geo_lat: null, geo_long: null })] };
    }));
    expect(seen).toHaveLength(1);
    expect(result.records.map((r) => r.label)).toEqual(['Station 1']);
    expect(result.note).toMatch(/^1 located broadcast stations within \d+ km of the view centre\./);
    await expect(FETCHERS.radio(ctx(async () => { throw new Error('offline'); }))).rejects.toThrow('offline');
  });

  it('live layer merges the tag searches, keeps relays only and counts them', async () => {
    const seen: string[] = [];
    const result = await FETCHERS.radioLive(ctx(async (url) => {
      seen.push(url);
      const tag = new URL(url).searchParams.get('tag');
      if (tag === 'scanner') return { status: 200, body: [row('2', { name: 'County Fire Dispatch', tags: 'scanner' })] };
      if (tag === 'atc') return { status: 200, body: [row('4', { name: 'KJFK Tower', tags: 'atc' }), row('2', { name: 'County Fire Dispatch', tags: 'scanner' })] };
      // A news station tagged "police" is not a relay.
      if (tag === 'police') return { status: 200, body: [row('5', { name: 'Police Academy Hits', tags: 'police,music' })] };
      return { status: 200, body: [] };
    }, null));
    expect(seen).toHaveLength(LIVE_RADIO_TAGS.length);
    expect(result.records.map((r) => [r.label, r.category])).toEqual([['County Fire Dispatch', 'scanner'], ['KJFK Tower', 'atc']]);
    expect(result.note).toMatch(/^2 scanner and air-traffic relays worldwide list a location \(1 air traffic, 1 scanner\)/);
  });

  it('live layer fails only when every search fails', async () => {
    await expect(FETCHERS.radioLive(ctx(async () => { throw new Error('offline'); }))).rejects.toThrow(/could not be reached/);
    const partial = await FETCHERS.radioLive(ctx(async (url) => {
      if (new URL(url).searchParams.get('tag') === 'atc') throw new Error('timeout');
      return { status: 200, body: [] };
    }));
    expect(partial.records).toEqual([]);
    expect(partial.note).toMatch(/Some searches failed/);
  });

  it('both are keyless layers in the Live radio category', () => {
    expect(LAYERS.radio).toMatchObject({ group: 'Live radio', viewport: true, auth: 'None', pollSeconds: 1800 });
    expect(LAYERS.radioLive).toMatchObject({ group: 'Live radio', viewport: false, auth: 'None', pollSeconds: 1800 });
    expect(isAllowedExternalUrl(LAYERS.radio.sourceUrl)).toBe(true);
  });
});

describe('radio relay for a station picked on the map', () => {
  it('looks the station up by id in the directory instead of taking an address from the renderer', async () => {
    const calls: string[] = [];
    const radio = createRadio(async (url) => {
      calls.push(url);
      // A private stream address: the relay refuses it before connecting, so the test never reaches the network.
      return { status: 200, body: url.includes('/byuuid/') ? [row('7', { url_resolved: 'http://127.0.0.1:8000/x' })] : {} };
    }, () => 'test');
    const res = await radio.relay('00000000-0000-0000-0000-000000000007', null);
    expect(calls.some((u) => u === `${RADIO_API}/json/stations/byuuid/00000000-0000-0000-0000-000000000007`)).toBe(true);
    expect(res.status).toBe(502);
  });

  it('reports a station the directory no longer lists', async () => {
    const radio = createRadio(async () => ({ status: 200, body: [] }), () => 'test');
    const res = await radio.relay('00000000-0000-0000-0000-000000000008', null);
    expect(res.status).toBe(404);
    expect(await res.text()).toMatch(/no longer listed/);
  });
});

describe('station play control', () => {
  it('offers play and the legal note for a scanner relay, and no note for a broadcast station', async () => {
    const { StationPlay } = await import('../src/renderer/components/RadioPage');
    const rec = (category: string): GeoRecord => ({ id: '00000000-0000-0000-0000-000000000002', lat: 1, lon: 2, altM: null, heading: null, speedKts: null, label: 'County Fire Dispatch', category, observedAt: null, sourceUrl: null, source: 'Radio Browser', props: {} });
    const scanner = renderToStaticMarkup(createElement(StationPlay, { record: rec('scanner') }));
    expect(scanner).toContain('Play scanner relay');
    expect(scanner).toContain('illegal in some countries');
    const broadcast = renderToStaticMarkup(createElement(StationPlay, { record: rec('broadcast') }));
    expect(broadcast).toContain('Play this station');
    expect(broadcast).not.toContain('illegal');
  });
});
