// Development smoke scenario for "Your receiver" on the Radio page. Needs a stream on 127.0.0.1:18765/airband
// (any Icecast mount, or a local test tone). Only the throwaway smoke profile is touched.
// ATLAS_WATCH_SMOKE_JS=<absolute path to this file> npm.cmd run smoke -- <shot.png> 90000
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = {};
  const saved = await window.atlas.receiverSave({ id: null, label: 'Test tower', url: 'http://127.0.0.1:18765/airband', kind: 'airband', frequencyMhz: 118.7 });
  result.saved = saved.map((c) => ({ label: c.label, kind: c.kind, frequencyMhz: c.frequencyMhz, idOk: /^rx-[0-9a-f]{12}$/.test(c.id) }));
  result.test = await window.atlas.receiverTest(saved[0].id);
  result.refusedPublic = await window.atlas.receiverSave({ id: null, label: 'Feed', url: 'https://broadcastify.cdnstream1.com/1234', kind: 'police', frequencyMhz: null }).then(() => 'accepted', (e) => String(e.message ?? e));
  result.missingMount = await window.atlas.receiverSave({ id: null, label: 'Wrong mount', url: 'http://127.0.0.1:18765/nothing', kind: 'fire', frequencyMhz: null }).then((l) => window.atlas.receiverTest(l.at(-1).id));
  window.dispatchEvent(new CustomEvent('atlas:open-page', { detail: 'radio' }));
  await sleep(1500);
  [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent === 'Your receiver')?.click();
  await sleep(1500);
  result.listed = [...document.querySelectorAll('.receiver-radio .radio-name b')].map((b) => b.textContent);
  document.querySelector('button[aria-label="Play Test tower"]')?.click();
  await sleep(5000);
  result.stopButton = !!document.querySelector('button[aria-label="Stop Test tower"]');
  [...document.querySelectorAll('.receiver-radio .link-btn')].find((b) => b.textContent === 'Test')?.click();
  await sleep(2500);
  result.testShown = document.querySelector('.receiver-radio [role="status"]')?.textContent ?? null;
  // The now-playing bar shows once the Radio page is closed; its class carries the player state.
  const panel = document.querySelector('.receiver-radio')?.closest('section, aside, [role="dialog"], .floating-panel');
  (panel?.querySelector('button[aria-label^="Close"]') ?? document.querySelector('button[aria-label="Close Radio"]'))?.click();
  await sleep(1500);
  const now = document.querySelector('.radio-now');
  result.nowPlaying = now ? { className: now.className, text: now.textContent.replace(/\s+/g, ' ').trim() } : null;
  return result;
})();
