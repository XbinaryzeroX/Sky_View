// Synthetic rtl_tcp samples and a tone detector for the dongle tests.
import { DONGLE_SAMPLE_RATE } from '../src/shared/dongle';

/** 8-bit I/Q as rtl_tcp sends it, for a carrier `offsetHz` from the tuned centre. */
export function synthIq(opts: { seconds: number; offsetHz: number; mode: 'am' | 'nfm'; toneHz: number; amplitude: number; noise: number; carrierFrom?: number; carrierTo?: number; seed?: number }): Uint8Array {
  const fs = DONGLE_SAMPLE_RATE, n = Math.round(opts.seconds * fs);
  const out = new Uint8Array(2 * n);
  let seed = opts.seed ?? 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  let fmPhase = 0;
  for (let k = 0; k < n; k++) {
    const t = k / fs;
    const on = t >= (opts.carrierFrom ?? 0) && t < (opts.carrierTo ?? Infinity);
    const tone = Math.sin(2 * Math.PI * opts.toneHz * t);
    let i = 0, q = 0;
    if (on) {
      if (opts.mode === 'am') {
        const a = opts.amplitude * (1 + 0.6 * tone), ph = 2 * Math.PI * opts.offsetHz * t;
        i = a * Math.cos(ph); q = a * Math.sin(ph);
      } else {
        fmPhase += 2 * Math.PI * (opts.offsetHz + 3000 * tone) / fs;
        i = opts.amplitude * Math.cos(fmPhase); q = opts.amplitude * Math.sin(fmPhase);
      }
    }
    i += opts.noise * rnd(); q += opts.noise * rnd();
    out[2 * k] = Math.max(0, Math.min(255, Math.round(127.5 + 127.5 * i)));
    out[2 * k + 1] = Math.max(0, Math.min(255, Math.round(127.5 + 127.5 * q)));
  }
  return out;
}

/** Power of one frequency in a block (Goertzel). */
export function tonePower(x: Int16Array, fs: number, hz: number, from = 0, to = x.length): number {
  const w = (2 * Math.PI * hz) / fs, c = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let k = from; k < to; k++) { const s0 = x[k] / 32768 + c * s1 - s2; s2 = s1; s1 = s0; }
  return (s1 * s1 + s2 * s2 - c * s1 * s2) / ((to - from) ** 2);
}

