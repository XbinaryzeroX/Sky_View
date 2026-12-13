// Development smoke scenario for the dongle (rtl_tcp) path, run against scripts/fake-rtl-tcp.mjs on 127.0.0.1:12345,
// which sends a synthetic AM test tone, not radio. Step "radio": saves the dongle, tunes it from the Radio page and
// checks audio arrives. Step "atc": selects an aircraft near Heathrow (live adsb.lol) and tunes from its ATC panel.
// ATLAS_WATCH_SMOKE_JS=<absolute path to this file> npm.cmd run smoke -- <shot.png> 90000
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const step = localStorage.getItem('qa-dongle-step') ?? 'radio';
  const result = { step };
  const byText = (sel, re) => [...document.querySelectorAll(sel)].find((e) => re.test(e.textContent));
  const statuses = [];
  const off = window.atlas.onDongleStatus((s) => statuses.push(s));
  if (step === 'radio') {
    result.test0 = await window.atlas.dongleTest();
    result.saved = await window.atlas.dongleSave({ host: '127.0.0.1', port: 12345, gainDb: null, ppm: 0, squelch: true });
    result.test = await window.atlas.dongleTest();
    window.__atlasDebug.setPage('radio');
    await sleep(1500);
    byText('button, [role="tab"]', /Your receiver/)?.click();
    await sleep(1500);
    result.section = !!document.querySelector('.dongle-setup');
    byText('.dongle-setup button', /Tune and play/)?.click();
    // The stand-in transmits 3 s on, 2 s off (stretched when its timer runs slow): long enough to see both states.
    await sleep(16000);
    result.meter = document.querySelector('.dongle-meter')?.textContent ?? null;
    document.querySelector('.dongle-setup')?.scrollIntoView({ block: 'start' });
    result.button = byText('.dongle-setup button', /Stop|Tune and play/)?.textContent?.trim() ?? null;
    result.levels = statuses.map((s) => `${s.levelDb === null ? '-' : Math.round(s.levelDb)}${s.squelchOpen ? 'o' : 'c'}`).slice(-30);
    result.openSeen = statuses.some((s) => s.squelchOpen);
    result.closedSeen = statuses.some((s) => s.connected && !s.squelchOpen);
    localStorage.setItem('qa-dongle-step', 'atc');
  } else {
    await window.atlas.updateSettings({ layersEnabled: ['aircraft'] });
    window.__atlasDebug.setView(51.47, -0.45, 60000);
    let near = [];
    for (let i = 0; i < 30 && !near.length; i++) {
      await sleep(2000);
      near = window.__atlasDebug.records('aircraft').filter((r) => !r.onGround && Math.hypot(r.lat - 51.47, (r.lon + 0.45) * 0.62) * 111 < 25);
    }
    result.nearby = near.length;
    if (near[0]) {
      window.__atlasDebug.select('aircraft', near[0].id);
      result.aircraft = near[0].label;
      await sleep(3000);
      const tune = byText('button', /Tune your dongle to/);
      result.tuneButton = tune?.textContent?.trim() ?? null;
      result.rowButtons = [...document.querySelectorAll('.atc-freqs button')].length;
      tune?.scrollIntoView({ block: 'center' });
      tune?.click();
      await sleep(8000);
      result.after = byText('.atc-listen button', /Stop|Tuning/)?.textContent?.trim() ?? null;
      result.nowPlaying = document.querySelector('.radio-now')?.textContent ?? null;
      document.querySelector('.atc-listen')?.scrollIntoView({ block: 'start' });
      result.last = statuses.at(-1) ?? null;
    }
    localStorage.removeItem('qa-dongle-step');
  }
  off();
  return result;
})();
