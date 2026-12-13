// Development smoke scenario for the Live radio layers: broadcast stations over London (records, picking, playing one)
// and the worldwide scanner and air-traffic relays (count, and an attempt to play each until one answers). Uses the public Radio Browser directory and one station's own stream; only the
// throwaway smoke profile is touched.
// ATLAS_WATCH_SMOKE_JS=<absolute path to this file> npm.cmd run smoke -- <shot.png> 90000
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const radioSnap = async (timeout = 90000) => {
    const until = Date.now() + timeout;
    let snap;
    do {
      snap = (await window.atlas.getLayers()).find((s) => s.status.id === 'radio');
      // Wait for the refresh for this view (the first one may run before the camera moves).
      if (snap && snap.status.state !== 'loading' && snap.records.length && /within/.test(snap.status.note ?? '')) break;
      await sleep(1000);
    } while (Date.now() < until);
    return snap;
  };
  const result = {};
  await window.atlas.updateSettings({ layersEnabled: ['radio', 'radioLive'] });
  window.__atlasDebug.setView(51.5, -0.12, 400000);
  const snap = await radioSnap();
  const kinds = {};
  for (const r of snap?.records ?? []) kinds[r.category] = (kinds[r.category] ?? 0) + 1;
  result.layer = { state: snap?.status.state, records: snap?.records.length ?? 0, kinds, note: snap?.status.note ?? null, error: snap?.status.error ?? null };
  await sleep(2500);
  // A station 50–150 km from the centre with no other station within about 10 km, so a click lands on it alone.
  const recs = snap?.records ?? [];
  const km = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * 0.62) * 111;
  const centre = { lat: 51.5, lon: -0.12 };
  const target = recs.find((r) => km(r, centre) > 50 && km(r, centre) < 150 && !recs.some((o) => o !== r && km(o, r) < 10));
  if (target) {
    const xy = window.__atlasDebug.toScreen(target.lat, target.lon);
    result.picked = xy ? window.__atlasDebug.pickId(xy.x, xy.y) : null;
    result.pickExpected = `rec|radio|${target.id}`;
  }
  // Play the most-played station in the area (a listed stream can be offline; the busiest one usually is not).
  const play = recs[0];
  if (play) {
    window.__atlasDebug.select('radio', play.id);
    await sleep(1500);
    const button = [...document.querySelectorAll('.station-play button')].find((b) => /^\s*Play/.test(b.textContent));
    result.selected = { name: play.label, button: button?.textContent.trim() ?? null };
    button?.click();
    await sleep(8000);
    result.status = document.querySelector('.station-play [role="status"]')?.textContent ?? null;
    result.stopShown = [...document.querySelectorAll('.station-play button')].some((b) => /Stop/.test(b.textContent));
  }
  const live = (await window.atlas.getLayers()).find((x) => x.status.id === 'radioLive');
  result.live = { state: live?.status.state, note: live?.status.note ?? null, relays: (live?.records ?? []).map((r) => `${r.category}: ${r.label}`) };
  result.liveTries = [];
  for (const r of (live?.records ?? []).slice(0, 8)) {
    window.__atlasDebug.select('radioLive', r.id);
    await sleep(1200);
    [...document.querySelectorAll('.station-play button')].find((b) => /^\s*Play/.test(b.textContent))?.click();
    await sleep(9000);
    const status = document.querySelector('.station-play [role="status"]')?.textContent ?? null;
    result.liveTries.push({ name: r.label, status });
    if (status === 'Playing live') break;
  }
  document.querySelector('button[aria-label="Layers"]')?.click();
  await sleep(800);
  result.categories = [...document.querySelectorAll('button, summary, h3, h4')].map((e) => e.textContent.trim()).filter((t) => /live radio/i.test(t)).slice(0, 3);
  return result;
})();
