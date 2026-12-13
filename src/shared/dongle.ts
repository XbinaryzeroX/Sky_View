// Your own USB radio dongle (RTL-SDR) through rtl_tcp: the settings, the rtl_tcp wire protocol, and the frequency
// plan. rtl_tcp is the small server that ships with the RTL-SDR drivers; it sends raw I/Q samples over TCP and takes
// 5-byte commands. Sky_View connects only to a literal private or loopback IPv4 address, so the dongle stays on the
// customer's own computer or network.
import { z } from 'zod';
import { PRIVATE_V4 } from './receiverRadio';

export const DONGLE_META_KEY = 'config:dongle';
/** I/Q sample rate asked of rtl_tcp. 1.024 MS/s is a rate every RTL2832U supports without dropped samples. */
export const DONGLE_SAMPLE_RATE = 1_024_000;
/** Audio sent to the renderer: 16 kHz mono, signed 16-bit little-endian. */
export const DONGLE_AUDIO_RATE = 16_000;
/** The dongle is tuned this far above the channel so its DC spike (centre-frequency artefact) stays out of the audio. */
export const DONGLE_TUNE_OFFSET_HZ = 200_000;
/** R820T/R828D tuning range, MHz (the most common dongles). E4000 differs slightly; rtl_tcp clamps what it cannot tune. */
export const DONGLE_MIN_MHZ = 24;
export const DONGLE_MAX_MHZ = 1766;
export const DONGLE_TOKEN = /^dg-[0-9a-f]{16}$/;

export type DongleMode = 'am' | 'nfm';
export const DONGLE_MODE_LABEL: Record<DongleMode, string> = { am: 'AM (aircraft band)', nfm: 'Narrow FM (marine, analogue two-way)' };

export const dongleSettingsSchema = z.object({
  host: z.string().min(7).max(15),
  port: z.number().int().min(1).max(65535),
  /** Tuner gain in dB, or null for the tuner's automatic gain. */
  gainDb: z.number().finite().min(0).max(60).nullable(),
  /** Frequency correction of the dongle's crystal, parts per million. */
  ppm: z.number().int().min(-200).max(200),
  /** Silence between transmissions instead of hiss. */
  squelch: z.boolean(),
}).strict();
export type DongleSettings = z.infer<typeof dongleSettingsSchema>;
export const DEFAULT_DONGLE: DongleSettings = { host: '127.0.0.1', port: 1234, gainDb: null, ppm: 0, squelch: true };

export const dongleTuneSchema = z.object({
  mhz: z.number().finite().min(DONGLE_MIN_MHZ).max(DONGLE_MAX_MHZ),
  mode: z.enum(['am', 'nfm']),
  label: z.string().trim().min(1).max(80),
}).strict();
export type DongleTune = z.infer<typeof dongleTuneSchema>;

export interface DongleStatus {
  configured: boolean;
  connected: boolean;
  tuner: string | null;
  mhz: number | null;
  mode: DongleMode | null;
  label: string | null;
  /** Channel power relative to full scale, dB; null before audio flows. */
  levelDb: number | null;
  squelchOpen: boolean;
  error: string | null;
}

export function dongleHostProblem(host: string): string | null {
  if (!PRIVATE_V4.test(host) || host.split('.').some((p) => Number(p) > 255)) return 'Use 127.0.0.1 for a dongle on this computer, or the private IP address (10.x, 172.16–31.x, 192.168.x) of the computer running rtl_tcp.';
  return null;
}

/** Stored JSON → settings, or the defaults when nothing valid is stored. */
export function parseDongleSettings(raw: string | null): { settings: DongleSettings; configured: boolean } {
  if (!raw) return { settings: DEFAULT_DONGLE, configured: false };
  try {
    const parsed = dongleSettingsSchema.safeParse(JSON.parse(raw));
    if (parsed.success && !dongleHostProblem(parsed.data.host)) return { settings: parsed.data, configured: true };
  } catch { /* fall through */ }
  return { settings: DEFAULT_DONGLE, configured: false };
}

// ---------- rtl_tcp protocol ----------
export const RTL_CMD = { frequency: 0x01, sampleRate: 0x02, gainMode: 0x03, gain: 0x04, ppm: 0x05, agc: 0x08 } as const;
const TUNERS = ['unknown', 'E4000', 'FC0012', 'FC0013', 'FC2580', 'R820T', 'R828D'];

/** One rtl_tcp command: 1 byte command, 4 bytes big-endian parameter (signed values as two's complement). */
export function rtlCommand(cmd: number, value: number): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = cmd;
  new DataView(out.buffer).setUint32(1, value >>> 0, false);
  return out;
}

/** The commands that tune the dongle to a channel. Gain is in tenths of a dB on the wire. */
export function tuneCommands(s: DongleSettings, channelHz: number): Uint8Array[] {
  return [
    rtlCommand(RTL_CMD.sampleRate, DONGLE_SAMPLE_RATE),
    rtlCommand(RTL_CMD.ppm, s.ppm),
    rtlCommand(RTL_CMD.agc, 0),
    rtlCommand(RTL_CMD.gainMode, s.gainDb === null ? 0 : 1),
    ...(s.gainDb === null ? [] : [rtlCommand(RTL_CMD.gain, Math.round(s.gainDb * 10))]),
    rtlCommand(RTL_CMD.frequency, Math.round(channelHz + DONGLE_TUNE_OFFSET_HZ)),
  ];
}

/** The 12-byte greeting rtl_tcp sends first: "RTL0", tuner type, number of gain steps. Null when it is not rtl_tcp. */
export function parseRtlHeader(b: Uint8Array): { tuner: string; gainSteps: number } | null {
  if (b.length < 12 || b[0] !== 0x52 || b[1] !== 0x54 || b[2] !== 0x4c || b[3] !== 0x30) return null;
  const v = new DataView(b.buffer, b.byteOffset, 12);
  const type = v.getUint32(4, false);
  return { tuner: TUNERS[type] ?? `type ${type}`, gainSteps: v.getUint32(8, false) };
}

/** Whether a dongle can tune this frequency at all. */
export function dongleCanTune(mhz: number): boolean {
  return Number.isFinite(mhz) && mhz >= DONGLE_MIN_MHZ && mhz <= DONGLE_MAX_MHZ;
}

/** Civil (108–137 MHz) and military (225–400 MHz) air-traffic voice is AM; other published channels are taken as NFM. */
export function aviationMode(mhz: number): DongleMode {
  return (mhz >= 108 && mhz <= 137) || (mhz >= 225 && mhz <= 400) ? 'am' : 'nfm';
}
