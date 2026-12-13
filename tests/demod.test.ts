import { describe, expect, it } from 'vitest';
import { Demodulator, lowPass } from '../src/shared/demod';
import { DONGLE_SAMPLE_RATE, DONGLE_TUNE_OFFSET_HZ } from '../src/shared/dongle';
import { synthIq, tonePower } from './dsp-helpers';

function run(iq: Uint8Array, mode: 'am' | 'nfm', squelch: boolean): { audio: Int16Array; d: Demodulator } {
  const d = new Demodulator({ inputRate: DONGLE_SAMPLE_RATE, shiftHz: -DONGLE_TUNE_OFFSET_HZ, mode, squelch });
  const parts: Int16Array[] = [];
  // Feed in uneven chunks, as TCP delivers them.
  for (let off = 0, step = 16_384; off < iq.length; off += step, step = step === 16_384 ? 6_002 : 16_384) parts.push(d.process(iq.subarray(off, Math.min(iq.length, off + step))));
  const audio = new Int16Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0; for (const p of parts) { audio.set(p, o); o += p.length; }
  return { audio, d };
}

describe('dongle demodulator', () => {
  it('designs a unity-gain low-pass', () => {
    const h = lowPass(64, 4000, 128_000);
    expect(h.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 5);
  });

  it('recovers an AM tone from the channel 200 kHz below the tuned centre', () => {
    const iq = synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 });
    const { audio, d } = run(iq, 'am', false);
    expect(audio.length).toBeGreaterThan(15_900);
    expect(audio.length).toBeLessThan(16_100);
    const tail = [8000, audio.length] as const;
    const tone = tonePower(audio, d.outputRate, 1000, ...tail);
    expect(tone).toBeGreaterThan(50 * tonePower(audio, d.outputRate, 2700, ...tail));
    expect(tone).toBeGreaterThan(50 * tonePower(audio, d.outputRate, 400, ...tail));
  });

  it('rejects a strong AM signal on a neighbouring channel 25 kHz away', () => {
    const iq = synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ + 25_000, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 });
    const { audio, d } = run(iq, 'am', false);
    const wanted = run(synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 }), 'am', false);
    expect(tonePower(audio, d.outputRate, 1000, 8000)).toBeLessThan(tonePower(wanted.audio, d.outputRate, 1000, 8000) / 100);
  });

  it('recovers an NFM tone', () => {
    const iq = synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'nfm', toneHz: 800, amplitude: 0.3, noise: 0.05 });
    const { audio, d } = run(iq, 'nfm', false);
    const tone = tonePower(audio, d.outputRate, 800, 8000);
    expect(tone).toBeGreaterThan(50 * tonePower(audio, d.outputRate, 2300, 8000));
  });

  it('squelch is silent on noise and opens for a carrier', () => {
    const iq = synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05, carrierFrom: 1, carrierTo: 1.8 });
    const { audio } = run(iq, 'am', true);
    const fs = 16_000;
    const quiet = audio.subarray(Math.round(0.3 * fs), Math.round(0.9 * fs));
    expect(quiet.every((v) => v === 0)).toBe(true);
    const talk = audio.subarray(Math.round(1.3 * fs), Math.round(1.7 * fs));
    expect(talk.filter((v) => v !== 0).length).toBeGreaterThan(talk.length * 0.9);
  });

  it('opens for a transmission already on the air when tuned (a continuous ATIS) and stays closed on noise alone', () => {
    const fs = 16_000;
    const atis = run(synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 }), 'am', true).audio;
    const later = atis.subarray(Math.round(0.6 * fs), Math.round(1.9 * fs));
    expect(later.filter((v) => v !== 0).length).toBeGreaterThan(later.length * 0.9);
    const noise = run(synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0, noise: 0.08, seed: 7 }), 'am', true).audio;
    expect(noise.subarray(Math.round(0.3 * fs)).every((v) => v === 0)).toBe(true);
    const fmNoise = run(synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'nfm', toneHz: 800, amplitude: 0, noise: 0.08, seed: 9 }), 'nfm', true).audio;
    expect(fmNoise.subarray(Math.round(0.3 * fs)).every((v) => v === 0)).toBe(true);
  });

  it('is not held shut by a busy neighbouring channel 25 kHz away', () => {
    const fs = 16_000, n = 2 * DONGLE_SAMPLE_RATE;
    const a = synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.2, noise: 0.05, carrierFrom: 1 });
    const b = synthIq({ seconds: 2, offsetHz: -DONGLE_TUNE_OFFSET_HZ + 25_000, mode: 'am', toneHz: 600, amplitude: 0.3, noise: 0, seed: 3 });
    const mix = new Uint8Array(2 * n);
    for (let k = 0; k < 2 * n; k++) mix[k] = Math.max(0, Math.min(255, Math.round(a[k] + b[k] - 127.5)));
    const out = run(mix, 'am', true).audio;
    expect(out.subarray(Math.round(0.4 * fs), Math.round(0.9 * fs)).every((v) => v === 0)).toBe(true);
    const talk = out.subarray(Math.round(1.3 * fs), Math.round(1.9 * fs));
    expect(talk.filter((v) => v !== 0).length).toBeGreaterThan(talk.length * 0.9);
  });

  it('keeps up with the dongle: one second of samples in well under a second', () => {
    const iq = synthIq({ seconds: 1, offsetHz: -DONGLE_TUNE_OFFSET_HZ, mode: 'am', toneHz: 1000, amplitude: 0.3, noise: 0.05 });
    const t0 = performance.now();
    run(iq, 'am', true);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(400);
    console.log(`demodulating 1 s of 1.024 MS/s I/Q took ${ms.toFixed(1)} ms`);
  });
});
