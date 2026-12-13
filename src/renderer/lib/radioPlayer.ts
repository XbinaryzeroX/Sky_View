// One audio element for the whole app, so a station keeps playing when the Radio page closes. Streams come only from
// the app's relays (app://atlas/radio-stream/<station id> for the directory, app://atlas/receiver-stream/<channel id>
// for the customer's own receiver, app://atlas/dongle-stream/<token> for the customer's own USB dongle); the renderer
// never builds a stream URL from anything but an id or token the main process returned. The dongle sends raw 16 kHz
// PCM, which plays through Web Audio: an <audio> element waits forever for the end of an endless raw stream.
import { useSyncExternalStore } from 'react';
import type { RadioKind, StationKind } from '../../shared/radio';
import type { ReceiverChannel } from '../../shared/receiverRadio';
import type { DongleTune } from '../../shared/dongle';
import { api, errorText } from './api';

/** What is playing: a directory station or one of the customer's receiver channels. */
export type NowPlaying = { id: string; name: string; kind: StationKind; origin: 'directory' | 'receiver' | 'dongle' };
export type RadioState = { station: NowPlaying | null; status: 'stopped' | 'loading' | 'playing' | 'error'; volume: number; error: string | null };

let state: RadioState = { station: null, status: 'stopped', volume: 0.8, error: null };
const listeners = new Set<() => void>();
let audio: HTMLAudioElement | null = null;
const set = (p: Partial<RadioState>) => { state = { ...state, ...p }; listeners.forEach((l) => l()); };

function element(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = 'none';
  audio.addEventListener('playing', () => set({ status: 'playing', error: null }));
  audio.addEventListener('waiting', () => { if (state.station) set({ status: 'loading' }); });
  audio.addEventListener('error', () => {
    if (!state.station) return;
    set({ status: 'error', error: state.station.origin === 'receiver' ? 'Your receiver stopped or sent no audio. Use Test on the Radio page.' : 'The station stopped or sent no audio. Try another station.' });
  });
  return audio;
}

// ---------- the customer's dongle (raw PCM through Web Audio) ----------
let dongleGen = 0;
let dongleRun: { abort: AbortController; ctx: AudioContext; gain: GainNode } | null = null;

function stopDongleAudio(): void {
  dongleGen++;
  const run = dongleRun;
  dongleRun = null;
  if (!run) return;
  run.abort.abort();
  void run.ctx.close().catch(() => {});
}

async function startDongle(station: NowPlaying, token: string): Promise<void> {
  stopDongleAudio();
  const gen = dongleGen;
  set({ station, status: 'loading', error: null });
  const ctx = new AudioContext({ sampleRate: 16_000 });
  const gain = ctx.createGain();
  gain.gain.value = state.volume;
  gain.connect(ctx.destination);
  const abort = new AbortController();
  dongleRun = { abort, ctx, gain };
  try {
    const res = await fetch(`app://atlas/dongle-stream/${token}`, { signal: abort.signal, cache: 'no-store' });
    if (!res.ok || !res.body) throw new Error((await res.text().catch(() => '')).slice(0, 200) || 'The dongle sent no audio.');
    const reader = res.body.getReader();
    let playAt = 0;
    let odd: number | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || gen !== dongleGen) break;
      let bytes = value;
      if (odd !== null) { const j = new Uint8Array(bytes.length + 1); j[0] = odd; j.set(bytes, 1); bytes = j; odd = null; }
      if (bytes.length & 1) { odd = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
      const n = bytes.length >> 1;
      if (!n) continue;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const f = new Float32Array(n);
      for (let k = 0; k < n; k++) f[k] = view.getInt16(2 * k, true) / 32768;
      const buf = ctx.createBuffer(1, n, 16_000);
      buf.copyToChannel(f, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      // A quarter-second cushion absorbs uneven delivery; if playback fell behind or ran far ahead, start afresh.
      const now = ctx.currentTime;
      if (playAt < now + 0.02 || playAt > now + 1.5) playAt = now + 0.25;
      src.start(playAt);
      playAt += buf.duration;
      if (state.status !== 'playing' && gen === dongleGen) set({ status: 'playing', error: null });
    }
    if (gen === dongleGen) set({ status: 'error', error: 'The dongle stopped sending audio. Check that rtl_tcp is still running.' });
  } catch (e) {
    if (gen === dongleGen && !abort.signal.aborted) set({ status: 'error', error: errorText(e) });
  }
}

function start(station: NowPlaying, src: string): void {
  if (state.station?.origin === 'dongle') void api.dongleStop().catch(() => {});
  stopDongleAudio();
  const a = element();
  set({ station, status: 'loading', error: null });
  a.src = src;
  a.volume = state.volume;
  void a.play().catch(() => { if (state.station?.id === station.id) set({ status: 'error', error: station.origin === 'receiver' ? 'Your receiver could not be played.' : 'The station could not be played.' }); });
}

export const radio = {
  play(station: { id: string; name: string; kind: StationKind }): void {
    start({ id: station.id, name: station.name, kind: station.kind, origin: 'directory' }, `app://atlas/radio-stream/${station.id}`);
  },
  /** One of the customer's own receiver channels. */
  playReceiver(c: ReceiverChannel): void {
    start({ id: c.id, name: c.label, kind: c.kind === 'airband' ? 'atc' : c.kind === 'other' || c.kind === 'marine' ? 'broadcast' : 'scanner', origin: 'receiver' }, `app://atlas/receiver-stream/${c.id}`);
  },
  /** Tunes the customer's own dongle and plays it. Rejects with a plain message when the dongle cannot be tuned. */
  async playDongle(t: DongleTune): Promise<void> {
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    const station: NowPlaying = { id: `dongle:${t.mhz.toFixed(3)}`, name: `${t.label} · ${t.mhz.toFixed(3)} MHz`, kind: t.mode === 'am' ? 'atc' : 'scanner', origin: 'dongle' };
    set({ station, status: 'loading', error: null });
    try {
      const { token } = await api.dongleTune(t);
      await startDongle(station, token);
    } catch (e) {
      if (state.station?.id === station.id) set({ status: 'error', error: errorText(e) });
    }
  },
  stop(): void {
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    const wasDongle = state.station?.origin === 'dongle';
    stopDongleAudio();
    if (wasDongle) void api.dongleStop().catch(() => {});
    set({ station: null, status: 'stopped', error: null });
  },
  volume(v: number): void {
    const vol = Math.min(1, Math.max(0, v));
    if (audio) audio.volume = vol;
    if (dongleRun) dongleRun.gain.gain.value = vol;
    set({ volume: vol });
  },
};

export function useRadio(): RadioState {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => state, () => state);
}

/** A search another part of the app asks the Radio page to run when it opens (e.g. ATC near an airport). */
let intent: { query: string; kind: RadioKind; near: { lat: number; lon: number } | null; tab?: 'directory' | 'receiver' } | null = null;
export function setRadioIntent(i: typeof intent): void { intent = i; window.dispatchEvent(new CustomEvent('atlas:open-page', { detail: 'radio' })); }
export function takeRadioIntent(): typeof intent { const i = intent; intent = null; return i; }
