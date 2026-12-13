// "Listen to ATC" for a selected aircraft: nearest airports with their published frequencies and a button that
// opens the airport's LiveATC.net page (their own player) in the system browser, plus an in-app search of the open radio
// directory for air-traffic relays near the airport, and the customer's own receiver channels whose frequency one of
// those airports publishes. The app never streams LiveATC audio.
import { useEffect, useMemo, useState } from 'react';
import { Radio } from 'lucide-react';
import freqData from '../data/airportFrequencies.json';
import { AIRPORTS } from '../data/airports';
import { atcTypeLabel, likelyAtcTypes, LIVEATC_HOME, nearestAtc, type AtcFrequency } from '../../shared/atc';
import type { GeoRecord } from '../../shared/layers';
import { api } from '../lib/api';
import { ExternalLink } from './common';
import { radio, setRadioIntent, useRadio } from '../lib/radioPlayer';
import { matchReceiverChannels, type ReceiverChannel } from '../../shared/receiverRadio';
import { aviationMode, dongleCanTune } from '../../shared/dongle';

const FREQS = (freqData as unknown as { frequencies: Record<string, AtcFrequency[]> }).frequencies;
const ELEVATION = new Map(AIRPORTS.map((a) => [a[0], a[5]]));

function open(url: string) {
  void api.openExternal(url).then((ok) => {
    if (!ok) window.dispatchEvent(new CustomEvent('atlas-link-error', { detail: 'This link was blocked by external URL validation.' }));
  });
}

/** Receiver channels tuned to a frequency one of these airports publishes, nearest airport first. */
export function ReceiverMatches({ airports, channels }: { airports: ReturnType<typeof nearestAtc>; channels: ReceiverChannel[] }) {
  const player = useRadio();
  const seen = new Set<string>();
  const hits = airports.flatMap((a) => matchReceiverChannels(channels, a.frequencies).map((m) => ({ ...m, icao: a.icao }))).filter((m) => !seen.has(m.channel.id) && seen.add(m.channel.id));
  if (!hits.length) return null;
  return (
    <div className="atc-receiver">
      {hits.map((m) => {
        const playing = player.station?.id === m.channel.id && player.status !== 'error';
        return (
          <button key={m.channel.id} className="btn primary atc-listen-main" aria-pressed={playing} onClick={() => (playing ? radio.stop() : radio.playReceiver(m.channel))}>
            <Radio size={16} strokeWidth={1.75} aria-hidden="true" /> {playing ? 'Stop' : 'Play'} {m.icao} {atcTypeLabel(m.type)} {m.mhz.toFixed(3)} from your receiver
          </button>
        );
      })}
      <p className="small muted">Live from your own receiver, matched by the frequency you saved. It plays whatever your receiver hears on that channel.</p>
    </div>
  );
}

/** Tune/Stop for one published frequency on the customer's own dongle. */
export function DongleTuneButton({ mhz, label, primary = false }: { mhz: number; label: string; primary?: boolean }) {
  const player = useRadio();
  const id = `dongle:${mhz.toFixed(3)}`;
  const on = player.station?.id === id && player.status !== 'error';
  if (!dongleCanTune(mhz)) return null;
  return (
    <button className={`btn ${primary ? 'primary atc-listen-main' : 'small-btn atc-tune'}`} aria-pressed={on}
      aria-label={on ? `Stop your dongle on ${label} ${mhz.toFixed(3)} MHz` : `Tune your dongle to ${label} ${mhz.toFixed(3)} MHz`}
      onClick={() => (on ? radio.stop() : void radio.playDongle({ mhz, mode: aviationMode(mhz), label }))}>
      {primary && <Radio size={16} strokeWidth={1.75} aria-hidden="true" />} {on ? (player.status === 'loading' ? 'Tuning…' : primary ? `Stop ${label} ${mhz.toFixed(3)}` : 'Stop') : primary ? `Tune your dongle to ${label} ${mhz.toFixed(3)}` : 'Tune'}
    </button>
  );
}

export function AtcListen({ record }: { record: GeoRecord }) {
  // Re-run only when the aircraft has moved about a kilometre, not on every position update.
  const latKey = Math.round(record.lat * 100);
  const lonKey = Math.round(record.lon * 100);
  const near = useMemo(() => nearestAtc(latKey / 100, lonKey / 100, AIRPORTS, FREQS), [latKey, lonKey]);
  const onGround = record.props.onGround === true;
  const [channels, setChannels] = useState<ReceiverChannel[]>([]);
  const [dongle, setDongle] = useState(false);
  const player = useRadio();
  useEffect(() => {
    let live = true;
    void api.receiverList().then((c) => { if (live) setChannels(c); }).catch(() => { /* no receiver channels shown */ });
    void api.dongleGet().then((d) => { if (live) setDongle(d.status.configured); }).catch(() => { /* no dongle shown */ });
    return () => { live = false; };
  }, []);
  if (!near.length) {
    return (
      <section className="atc-listen" aria-label="Air traffic control radio">
        <h3 className="sub">Air traffic control radio</h3>
        <p className="small muted">No airport with published tower or approach frequencies within 80 km. En-route and oceanic frequencies are not in the bundled list.</p>
      </section>
    );
  }
  const first = near[0];
  const likely = new Set(likelyAtcTypes(record.altM, onGround, ELEVATION.get(first.icao) ?? null, first.distanceKm));
  return (
    <section className="atc-listen" aria-label="Air traffic control radio">
      <h3 className="sub">Air traffic control radio</h3>
      <ReceiverMatches airports={near} channels={channels} />
      {dongle && (() => {
        // The first published frequency of the likeliest service at the nearest airport.
        const pick = first.frequencies.find(([type, , mhz]) => likely.has(type) && dongleCanTune(mhz)) ?? first.frequencies.find(([, , mhz]) => dongleCanTune(mhz));
        return pick ? <DongleTuneButton primary mhz={pick[2]} label={`${first.icao} ${atcTypeLabel(pick[0])}`} /> : null;
      })()}
      {dongle && player.station?.origin === 'dongle' && player.status === 'error' && <p className="error-line small" role="alert">{player.error}</p>}
      {first.liveAtcUrl ? (
        <button className="btn primary atc-listen-main" onClick={() => open(first.liveAtcUrl!)}>
          <Radio size={16} strokeWidth={1.75} aria-hidden="true" /> Listen to {first.icao} on LiveATC
        </button>
      ) : null}
      <button className="btn atc-listen-main" onClick={() => setRadioIntent({ query: '', kind: 'atc', near: { lat: record.lat, lon: record.lon } })}>
        <Radio size={16} strokeWidth={1.75} aria-hidden="true" /> Find ATC streams near {first.icao} in the app
      </button>
      <p className="small muted">
        In the app: searches the open Radio Browser directory, which lists only a few air-traffic relays, so it often finds none. LiveATC opens in your browser, where volunteers stream some airports’ radio. Aircraft do not broadcast which frequency they use,
        so this is the nearest airport’s radio, not a confirmed link to this flight, and LiveATC may not cover it. Audio for personal listening only (LiveATC terms).
      </p>
      {near.map((s, i) => (
        <details key={s.icao} className="atc-airport" open={i === 0}>
          <summary>
            <span className="atc-icao">{s.icao}</span> {s.name} <span className="muted">· {s.distanceKm.toFixed(0)} km</span>
          </summary>
          <table className="atc-freqs">
            <caption className="sr-only">Published frequencies for {s.name}</caption>
            <thead><tr><th scope="col">Service</th><th scope="col">Name as published</th><th scope="col">MHz</th>{dongle && <th scope="col"><span className="sr-only">Your dongle</span></th>}</tr></thead>
            <tbody>
              {s.frequencies.map(([type, desc, mhz]) => {
                const hint = i === 0 && likely.has(type);
                return (
                  <tr key={`${type}-${mhz}-${desc}`} className={hint ? 'likely' : ''}>
                    <td>{atcTypeLabel(type)}{hint && <span className="tag atc-likely">likely now</span>}</td>
                    <td>{desc || '—'}</td>
                    <td className="mono">{mhz.toFixed(3)}</td>
                    {dongle && <td><DongleTuneButton mhz={mhz} label={`${s.icao} ${atcTypeLabel(type)}`} /></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {i > 0 && s.liveAtcUrl && <button className="btn" onClick={() => open(s.liveAtcUrl!)}><Radio size={16} strokeWidth={1.75} aria-hidden="true" /> Listen to {s.icao} on LiveATC</button>}
        </details>
      ))}
      {dongle
        ? <p className="small muted">Your dongle plays whatever it hears on that frequency, live: usually the tower or approach controller and the aircraft talking to them, which may not include this flight.</p>
        : !channels.some((c) => c.kind === 'airband') && (
          <p className="small muted">Have an RTL-SDR dongle or your own airband receiver? <button className="link-btn small" onClick={() => setRadioIntent({ query: '', kind: 'atc', near: null, tab: 'receiver' })}>Set it up on the Radio page</button> to listen live here.</p>
        )}
      <p className="small muted">
        “Likely now” is a guess from this aircraft’s height and distance, not from the radio. Frequencies: OurAirports (public domain), may be out of date.
        Audio: <ExternalLink url={LIVEATC_HOME}>LiveATC.net</ExternalLink>.
      </p>
    </section>
  );
}
