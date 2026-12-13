// Demodulator for the customer's own dongle: 8-bit I/Q at 1.024 MS/s in, 16 kHz signed 16-bit audio out. The channel
// sits DONGLE_TUNE_OFFSET_HZ below the tuned centre; it is shifted to 0 Hz, filtered and decimated in two stages
// (1.024 MS/s → 128 kS/s → 16 kS/s), then AM-detected (envelope) or FM-detected (phase difference). A squelch mutes
// the output while no carrier stands above the noise floor. Measured cost and tests: tests/dongle.test.ts.

/** Windowed-sinc low-pass FIR (Blackman window), unity gain at DC. */
export function lowPass(taps: number, cutoffHz: number, rateHz: number): Float32Array {
  const h = new Float32Array(taps);
  const fc = cutoffHz / rateHz;
  const m = taps - 1;
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - m / 2;
    const sinc = x === 0 ? 2 * Math.PI * fc : Math.sin(2 * Math.PI * fc * x) / x;
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / m) + 0.08 * Math.cos((4 * Math.PI * n) / m);
    h[n] = sinc * w;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

/** In-place radix-2 complex FFT (n a power of two). */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** |H(f)|² of a real FIR at frequency f (Hz) for sample rate fs. */
function gainAt(h: Float32Array, f: number, fs: number): number {
  let r = 0, i = 0;
  for (let n = 0; n < h.length; n++) { const a = (-2 * Math.PI * f * n) / fs; r += h[n] * Math.cos(a); i += h[n] * Math.sin(a); }
  return r * r + i * i;
}

const NOISE_FFT = 64;
/** Bins (2 kHz each at 128 kS/s) beside the channel used to measure the noise floor: 12–28 kHz either side. */
const NOISE_BINS = [6, 7, 8, 9, 10, 11, 12, 13, 14, -6, -7, -8, -9, -10, -11, -12, -13, -14];

/** Complex FIR decimator that keeps its history between blocks. */
class Decimator {
  private hi: Float32Array;
  private hq: Float32Array;
  private phase = 0;
  constructor(private readonly h: Float32Array, private readonly factor: number) {
    this.hi = new Float32Array(h.length - 1);
    this.hq = new Float32Array(h.length - 1);
  }

  process(i: Float32Array, q: Float32Array, n: number): { i: Float32Array; q: Float32Array; n: number } {
    const taps = this.h.length, keep = taps - 1;
    const bi = new Float32Array(keep + n), bq = new Float32Array(keep + n);
    bi.set(this.hi); bq.set(this.hq);
    bi.set(i.subarray(0, n), keep); bq.set(q.subarray(0, n), keep);
    const outN = Math.max(0, Math.ceil((n - this.phase) / this.factor));
    const oi = new Float32Array(outN), oq = new Float32Array(outN);
    let k = 0;
    for (let s = this.phase; s < n; s += this.factor) {
      // Output aligned with input sample s: dot product over bi[s .. s+keep].
      let ai = 0, aq = 0;
      const base = s;
      for (let t = 0; t < taps; t++) { const c = this.h[t]; ai += c * bi[base + t]; aq += c * bq[base + t]; }
      oi[k] = ai; oq[k] = aq; k++;
    }
    this.phase = (this.phase - n) % this.factor;
    if (this.phase < 0) this.phase += this.factor;
    this.hi = bi.slice(n, n + keep);
    this.hq = bq.slice(n, n + keep);
    return { i: oi, q: oq, n: k };
  }
}

export interface DemodOptions {
  inputRate: number;
  /** Where the channel sits relative to the tuned centre, Hz (negative: below). */
  shiftHz: number;
  mode: 'am' | 'nfm';
  squelch: boolean;
}

export class Demodulator {
  readonly outputRate: number;
  private readonly stage1: Decimator;
  private readonly stage2: Decimator;
  private phaseRe = 1;
  private phaseIm = 0;
  private readonly stepRe: number;
  private readonly stepIm: number;
  private carrier = 0;
  /** Output samples before the squelch may open, while the filters and the noise measurement settle. */
  private warm = -1;
  private lastI = 1;
  private lastQ = 0;
  /** Expected noise power in the channel, measured beside it (so a carrier present at tune time is not taken for noise). */
  private noise = 0;
  private readonly fftRe = new Float64Array(NOISE_FFT);
  private readonly fftIm = new Float64Array(NOISE_FFT);
  private readonly window = new Float64Array(NOISE_FFT);
  private readonly binScale: Float64Array;
  private readonly binAvg = new Float64Array(NOISE_BINS.length);
  private readonly channelNoiseGain: number;
  private frames = 0;
  private fill = 0;
  private readonly bufI = new Float64Array(NOISE_FFT);
  private readonly bufQ = new Float64Array(NOISE_FFT);
  private power = 0;
  private hold = 0;
  private open = false;
  private readonly fmScale: number;
  /** Channel power relative to full scale, dB, averaged over about 50 ms. */
  levelDb: number | null = null;

  constructor(private readonly o: DemodOptions) {
    const d1 = 8, d2 = 8;
    const mid = o.inputRate / d1;
    this.outputRate = mid / d2;
    // Stage 1 only has to stop what would fold onto the channel: everything beyond (mid/2 − 10 kHz).
    const h1 = lowPass(48, mid / 2 - 10_000, o.inputRate);
    this.stage1 = new Decimator(h1, d1);
    // AM airband voice is within ±4 kHz (8.33 kHz channels); NFM with 2.5–5 kHz deviation needs about ±7 kHz.
    const h2 = lowPass(64, o.mode === 'am' ? 4_200 : 6_800, mid);
    this.stage2 = new Decimator(h2, d2);
    // Noise measurement: a Hann-windowed bin's mean power is σ²·Σw²·|H1(f)|² for white input of power σ² per sample;
    // the channel filter then passes σ²·Σh2² (it has unity gain at the channel, where |H1| ≈ 1).
    let sw2 = 0;
    for (let n = 0; n < NOISE_FFT; n++) { this.window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / NOISE_FFT); sw2 += this.window[n] ** 2; }
    const binHz = mid / NOISE_FFT;
    this.binScale = Float64Array.from(NOISE_BINS, (k) => 1 / (sw2 * gainAt(h1, k * binHz, o.inputRate)));
    this.channelNoiseGain = h2.reduce((acc, v) => acc + v * v, 0) * gainAt(h1, 0, o.inputRate);
    const w = (-2 * Math.PI * o.shiftHz) / o.inputRate;
    this.stepRe = Math.cos(w);
    this.stepIm = Math.sin(w);
    this.fmScale = this.outputRate / (2 * Math.PI * 5_000);
  }

  /** Raw rtl_tcp bytes (I, Q, I, Q … unsigned 8-bit, 127.5 = zero) → 16 kHz signed 16-bit samples. */
  process(bytes: Uint8Array): Int16Array {
    const n = bytes.length >> 1;
    const i = new Float32Array(n), q = new Float32Array(n);
    let pr = this.phaseRe, pi = this.phaseIm;
    const sr = this.stepRe, si = this.stepIm;
    for (let k = 0; k < n; k++) {
      const x = (bytes[2 * k] - 127.5) / 127.5, y = (bytes[2 * k + 1] - 127.5) / 127.5;
      // Multiply by the rotating phasor e^{-j2π·shift·t}: the channel moves to 0 Hz.
      i[k] = x * pr - y * pi;
      q[k] = x * pi + y * pr;
      const nr = pr * sr - pi * si;
      pi = pr * si + pi * sr;
      pr = nr;
    }
    // Keep the phasor on the unit circle (rounding drifts it over millions of steps).
    const mag = Math.hypot(pr, pi) || 1;
    this.phaseRe = pr / mag; this.phaseIm = pi / mag;
    const a = this.stage1.process(i, q, n);
    this.measureNoise(a.i, a.q, a.n);
    const b = this.stage2.process(a.i, a.q, a.n);
    const out = new Int16Array(b.n);
    const fs = this.outputRate;
    const fast = 1 - Math.exp(-1 / (0.05 * fs));     // 50 ms: level meter and squelch
    const slow = 1 - Math.exp(-1 / (0.4 * fs));      // 400 ms: AM carrier (automatic gain)
    for (let k = 0; k < b.n; k++) {
      const re = b.i[k], im = b.q[k];
      const p = re * re + im * im;
      this.power += (p - this.power) * fast;
      if (this.warm < 0) this.warm = Math.round(0.25 * fs);
      // Open 8 dB above the measured noise; stay open 300 ms after the carrier drops so words are not clipped.
      if (this.warm > 0) { this.warm--; this.open = false; this.hold = 0; }
      else if (this.noise > 0 && this.power > this.noise * 6.3) { this.open = true; this.hold = Math.round(0.3 * fs); }
      else if (this.hold > 0) this.hold--;
      else this.open = false;
      let sample: number;
      if (this.o.mode === 'am') {
        const env = Math.sqrt(p);
        // The slow average is the carrier: dividing by it is the automatic gain, subtracting it removes the DC.
        this.carrier += (env - this.carrier) * slow;
        sample = this.carrier > 1e-6 ? ((env - this.carrier) / this.carrier) * 0.8 : 0;
      } else {
        // Phase step between samples ∝ instantaneous frequency.
        const dr = re * this.lastI + im * this.lastQ, di = im * this.lastI - re * this.lastQ;
        sample = Math.atan2(di, dr) * this.fmScale * 0.8;
        this.lastI = re; this.lastQ = im;
      }
      if (this.o.squelch && !this.open) sample = 0;
      out[k] = Math.max(-32767, Math.min(32767, Math.round(sample * 32767)));
    }
    if (b.n) this.levelDb = 10 * Math.log10(Math.max(1e-12, this.power));
    return out;
  }

  /** Windowed FFT frames of the 128 kS/s stage; the median bin beside the channel, averaged over frames, is the floor. */
  private measureNoise(i: Float32Array, q: Float32Array, n: number): void {
    for (let k = 0; k < n; k++) {
      this.bufI[this.fill] = i[k]; this.bufQ[this.fill] = q[k];
      if (++this.fill < NOISE_FFT) continue;
      this.fill = 0;
      for (let t = 0; t < NOISE_FFT; t++) { this.fftRe[t] = this.bufI[t] * this.window[t]; this.fftIm[t] = this.bufQ[t] * this.window[t]; }
      fft(this.fftRe, this.fftIm);
      // About 50 ms of frames to settle, then a 0.5 s running average.
      const alpha = this.frames < 100 ? 1 / (this.frames + 1) : 0.01;
      this.frames++;
      for (let j = 0; j < NOISE_BINS.length; j++) {
        const b = (NOISE_BINS[j] + NOISE_FFT) % NOISE_FFT;
        const pw = (this.fftRe[b] ** 2 + this.fftIm[b] ** 2) * this.binScale[j];
        this.binAvg[j] += (pw - this.binAvg[j]) * alpha;
      }
      const sorted = Array.from(this.binAvg).sort((x, y) => x - y);
      const median = (sorted[(sorted.length >> 1) - 1] + sorted[sorted.length >> 1]) / 2;
      this.noise = median * this.channelNoiseGain;
    }
  }

  get squelchOpen(): boolean { return !this.o.squelch || this.open; }
}
