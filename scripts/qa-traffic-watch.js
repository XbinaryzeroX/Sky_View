// Development smoke scenario for traffic watches. Step "watch" (first run): draws an area over London, watches it
// for any and military aircraft and emergency codes, waits for the baseline and a second check, and opens the
// bell. Later runs on the same throwaway profile use the area it drew. Live adsb.lol data (keyless, free); no layer on.
// QA_STEP is read from localStorage so one file serves several runs: watch → tools → incident.
// ATLAS_WATCH_SMOKE_JS=<absolute path to this file> npm.cmd run smoke -- <shot.png> 200000
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const step = localStorage.getItem('qa-traffic-step') ?? 'watch';
  const result = { step };
  const byText = (sel, re) => [...document.querySelectorAll(sel)].find((e) => re.test(e.textContent));
  if (step === 'watch') {
    const area = { id: 'qa_london', kind: 'area', name: 'London test area', color: '#ffd166', points: [[-0.9, 51.1], [0.5, 51.1], [0.5, 51.9], [-0.9, 51.9]], visible: true, createdAt: new Date().toISOString() };
    await window.atlas.putAnnotation(area);
    const put = await window.atlas.trafficWatchPut({ areaId: 'qa_london', kinds: ['emergency', 'milAircraft', 'anyAircraft'], enabled: true, desktop: true });
    result.rule = put.rules[0];
    window.__atlasDebug.setView(51.5, -0.2, 250000);
    let s;
    for (let i = 0; i < 40; i++) { await sleep(3000); s = await window.atlas.trafficWatchState(); if (s.status[0]?.sources.air) break; }
    result.first = s.status[0]?.sources.air ?? null;
    for (let i = 0; i < 50; i++) { await sleep(3000); s = await window.atlas.trafficWatchState(); if (s.events.length) break; }
    result.second = s.status[0]?.sources.air ?? null;
    result.events = s.events.length;
    result.sample = s.events.slice(0, 3).map((e) => ({ kind: e.kind, label: e.label, detail: e.detail, observedAt: e.observedAt, detectedAt: e.detectedAt }));
    result.notes = s.status[0]?.notes ?? [];
    localStorage.setItem('qa-traffic-step', 'tools');
    document.querySelector('button[aria-label^="Notifications"]')?.click();
    await sleep(1000);
    result.bell = [...document.querySelectorAll('.bell-pop .diag-sub')].map((e) => e.textContent);
  } else if (step === 'tools') {
    window.__atlasDebug.setView(51.5, -0.2, 250000);
    await sleep(15000);
    document.querySelector('button[aria-label="Map tools"]')?.click();
    await sleep(1500);
    const toggle = document.querySelector('button[aria-label="Traffic watch for London test area"]');
    result.toggle = toggle?.textContent ?? null;
    toggle?.click();
    await sleep(800);
    result.status = [...document.querySelectorAll('.traffic-status li')].map((e) => e.textContent);
    result.kindsChecked = [...document.querySelectorAll('.traffic-kind input')].filter((i) => i.checked).length;
    localStorage.setItem('qa-traffic-step', 'incident');
  } else {
    window.__atlasDebug.setView(51.5, -0.2, 250000);
    await sleep(8000);
    document.querySelector('button[aria-label="Map tools"]')?.click();
    await sleep(1500);
    byText('button', /Replay this area/)?.click();
    let summary = null;
    for (let i = 0; i < 30 && !summary; i++) { await sleep(1000); summary = document.querySelector('.incident-report')?.textContent ?? null; }
    result.summary = summary?.slice(0, 600) ?? null;
    result.timeline = document.querySelectorAll('.incident-timeline li').length;
    // Close Tools so the replay panel and the map are both visible.
    document.querySelector('.tools [aria-label^="Close"]')?.click();
    byText('.incident-panel button', /Play on map/)?.click();
    await sleep(6000);
    result.playback = document.querySelector('.playback')?.getAttribute('data-playback-phase') ?? null;
    result.label = document.querySelector('.pb-label')?.textContent ?? null;
    result.frame = document.querySelector('.pb-frame-status')?.textContent?.slice(0, 200) ?? null;
    result.startCursor = document.querySelector('.playback')?.getAttribute('data-playback-cursor') ?? null;
    // An entry in the middle of the recording, by its timeline button.
    const items = [...document.querySelectorAll('.incident-timeline .rec-item')];
    items[Math.floor(items.length / 2)]?.click();
    await sleep(5000);
    result.afterSeek = document.querySelector('.playback')?.getAttribute('data-playback-cursor') ?? null;
    result.frameAfterSeek = document.querySelector('.pb-frame-status p')?.textContent ?? null;
    window.__atlasDebug.setView(51.5, -0.2, 160000);
    await sleep(3000);
    const report = await window.atlas.incidentReport({ areaId: 'qa_london', box: null, from: new Date(Date.now() - 3 * 3600_000).toISOString(), to: new Date().toISOString() });
    result.report = { objects: report.objects.length, fixes: report.coverage.fixes, spans: report.coverage.spans.length, notices: report.notices.length, timeline: report.timeline.length, named: report.objects.filter((o) => o.label !== o.rid).length };
  }
  return result;
})();
