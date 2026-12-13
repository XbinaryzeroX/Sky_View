// "Your radio receiver": audio streams from the customer's own SDR software (RTLSDR-Airband for airband, trunk-recorder
// or SDRTrunk for unencrypted public-safety systems) published by Icecast or a similar server on their own computer or
// network. The app plays only addresses the customer typed in, and only literal private IPv4 addresses (the same rule as
// the local ADS-B receiver), so a saved channel can never point at a third-party service such as LiveATC or Broadcastify.

import { cleanText } from './normalize';

export const RECEIVER_KINDS = ['airband', 'police', 'fire', 'ems', 'marine', 'other'] as const;
export type ReceiverKind = (typeof RECEIVER_KINDS)[number];
export const RECEIVER_KIND_LABEL: Record<ReceiverKind, string> = { airband: 'Airband (ATC)', police: 'Police', fire: 'Fire', ems: 'Ambulance', marine: 'Marine VHF', other: 'Other' };

export const RECEIVER_ID = /^rx-[0-9a-f]{12}$/;
export const MAX_RECEIVER_CHANNELS = 24;
export const RECEIVER_META_KEY = 'config:receiver-radio';

export interface ReceiverChannel {
  id: string;
  label: string;
  url: string;
  kind: ReceiverKind;
  /** The frequency the customer says this stream carries, in MHz; used only to match airport frequencies. */
  frequencyMhz: number | null;
}

export type ReceiverChannelInput = Omit<ReceiverChannel, 'id'> & { id: string | null };

export const PRIVATE_V4 = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;

/** Why a stream address is refused, or null when it is acceptable. Messages never repeat the address. */
export function receiverUrlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'Enter the full stream address, for example http://192.168.1.50:8000/airband.'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Use an http:// or https:// stream address.';
  if (u.username || u.password) return 'Leave the user name and password out of the address; password-protected streams are not supported.';
  if (!PRIVATE_V4.test(u.hostname) || u.hostname.split('.').some((p) => Number(p) > 255)) return 'Use your receiver’s private IP address (10.x, 172.16–31.x, 192.168.x or 127.0.0.1), not a host name or an internet address.';
  if (raw.length > 300) return 'That address is too long.';
  if (/\.(m3u8?|pls|xspf)$/i.test(u.pathname)) return 'That is a playlist. Open it in a text editor and use the stream address inside it.';
  return null;
}

export function validFrequency(mhz: number | null): boolean {
  return mhz === null || (Number.isFinite(mhz) && mhz >= 0.1 && mhz <= 3000);
}

/** Stored JSON → channels. Anything that does not parse or no longer passes the address rule is skipped. */
export function parseReceiverChannels(raw: string | null): ReceiverChannel[] {
  if (!raw) return [];
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return []; }
  const out: ReceiverChannel[] = [];
  const seen = new Set<string>();
  for (const row of Array.isArray(list) ? list.slice(0, MAX_RECEIVER_CHANNELS) : []) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id : '';
    const url = typeof r.url === 'string' ? r.url : '';
    const label = cleanText(r.label, 60);
    const kind = RECEIVER_KINDS.includes(r.kind as ReceiverKind) ? (r.kind as ReceiverKind) : null;
    const frequencyMhz = typeof r.frequencyMhz === 'number' ? r.frequencyMhz : null;
    if (!RECEIVER_ID.test(id) || seen.has(id) || !label || !kind || receiverUrlProblem(url) || !validFrequency(frequencyMhz)) continue;
    seen.add(id);
    out.push({ id, label, url, kind, frequencyMhz });
  }
  return out;
}

/**
 * Airband channels whose frequency is one an airport publishes. Matching allows 5 kHz so 8.33 kHz channel names
 * (118.005 for 118.000) and rounded entries still match; anything further apart is a different channel.
 */
export function matchReceiverChannels(channels: readonly ReceiverChannel[], published: readonly (readonly [string, string, number])[]): { channel: ReceiverChannel; type: string; description: string; mhz: number }[] {
  const out: { channel: ReceiverChannel; type: string; description: string; mhz: number }[] = [];
  for (const c of channels) {
    if (c.kind !== 'airband' || c.frequencyMhz === null) continue;
    const hit = published.find(([, , mhz]) => Math.abs(mhz - c.frequencyMhz!) <= 0.005);
    if (hit) out.push({ channel: c, type: hit[0], description: hit[1], mhz: hit[2] });
  }
  return out;
}
