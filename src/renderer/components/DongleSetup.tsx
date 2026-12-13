// "Your USB dongle": the rtl_tcp address, gain, frequency correction and squelch, a connection test, and a manual
// tuner with a live signal meter. Tuning from an aircraft's ATC panel uses the same settings.
import { useEffect, useState } from 'react';
import { Play, Square } from 'lucide-react';
import { DEFAULT_DONGLE, DONGLE_MAX_MHZ, DONGLE_MIN_MHZ, DONGLE_MODE_LABEL, dongleCanTune, type DongleMode, type DongleSettings, type DongleStatus } from '../../shared/dongle';
import { api, errorText } from '../lib/api';
import { radio, useRadio } from '../lib/radioPlayer';
import { ExternalLink } from './common';

export function DongleSetup() {
  const [settings, setSettings] = useState<DongleSettings | null>(null);
  const [form, setForm] = useState({ host: DEFAULT_DONGLE.host, port: String(DEFAULT_DONGLE.port), gain: '', ppm: '0', squelch: true });
  const [status, setStatus] = useState<DongleStatus | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [freq, setFreq] = useState('118.700');
  const [mode, setMode] = useState<DongleMode>('am');
  const player = useRadio();

  useEffect(() => {
    let live = true;
    void api.dongleGet().then((d) => {
      if (!live) return;
      setStatus(d.status);
      setSettings(d.status.configured ? d.settings : null);
      setForm({ host: d.settings.host, port: String(d.settings.port), gain: d.settings.gainDb === null ? '' : String(d.settings.gainDb), ppm: String(d.settings.ppm), squelch: d.settings.squelch });
    }).catch(() => {});
    const off = api.onDongleStatus((s) => { if (live) setStatus(s); });
    return () => { live = false; off(); };
  }, []);

  function parsed(): DongleSettings | string {
    const port = Number(form.port), ppm = Number(form.ppm || '0');
    const gainDb = form.gain.trim() === '' ? null : Number(form.gain);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Enter the rtl_tcp port (1234 unless you changed it).';
    if (!Number.isInteger(ppm) || ppm < -200 || ppm > 200) return 'Enter the frequency correction as a whole number from −200 to 200 (0 if you do not know it).';
    if (gainDb !== null && (!Number.isFinite(gainDb) || gainDb < 0 || gainDb > 60)) return 'Enter a gain from 0 to 60 dB, or leave it empty for automatic gain.';
    return { host: form.host.trim(), port, gainDb, ppm, squelch: form.squelch };
  }

  async function save() {
    const s = parsed();
    if (typeof s === 'string') { setMessage({ ok: false, text: s }); return; }
    setBusy('save'); setMessage(null);
    try {
      setStatus(await api.dongleSave(s));
      setSettings(s);
      setMessage({ ok: true, text: 'Saved. Use Test to check that rtl_tcp answers.' });
    } catch (e) {
      setMessage({ ok: false, text: errorText(e) });
    } finally { setBusy(null); }
  }

  async function test() {
    setBusy('test'); setMessage(null);
    try {
      const r = await api.dongleTest();
      setMessage({ ok: r.ok, text: r.message });
    } catch (e) {
      setMessage({ ok: false, text: errorText(e) });
    } finally { setBusy(null); }
  }

  const mhz = Number(freq);
  const tuning = player.station?.origin === 'dongle';
  const playingHere = tuning && player.station?.id === `dongle:${mhz.toFixed(3)}` && player.status !== 'error';
  return (
    <section className="dongle-setup" aria-label="Your USB dongle">
      <h3 className="sub">Your USB dongle (RTL-SDR)</h3>
      <p className="small muted">
        Tune a frequency straight from Sky_View with an RTL-SDR dongle (about $30–40) and an antenna. Run <ExternalLink url="https://github.com/osmocom/rtl-sdr">rtl_tcp</ExternalLink>, which comes with the RTL-SDR drivers,
        on this computer (<code>rtl_tcp -a 127.0.0.1</code>) or on another computer on your network. Sky_View then tunes it when you press Tune on an aircraft’s ATC frequencies or below. AM and narrow FM only; digital and encrypted channels cannot be heard.
      </p>
      <form className="receiver-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="field-row">
          <label className="field"><span>rtl_tcp address</span>
            <input value={form.host} maxLength={15} inputMode="decimal" spellCheck={false} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="127.0.0.1" />
          </label>
          <label className="field dongle-port"><span>Port</span>
            <input value={form.port} maxLength={5} inputMode="numeric" onChange={(e) => setForm({ ...form, port: e.target.value })} />
          </label>
        </div>
        <div className="field-row">
          <label className="field"><span>Gain, dB (empty: automatic)</span>
            <input value={form.gain} maxLength={5} inputMode="decimal" onChange={(e) => setForm({ ...form, gain: e.target.value })} placeholder="automatic" />
          </label>
          <label className="field"><span>Correction, ppm</span>
            <input value={form.ppm} maxLength={4} inputMode="numeric" onChange={(e) => setForm({ ...form, ppm: e.target.value })} />
          </label>
        </div>
        <label className="check"><input type="checkbox" checked={form.squelch} onChange={(e) => setForm({ ...form, squelch: e.target.checked })} /> Squelch: silence between transmissions</label>
        <div className="receiver-form-actions">
          <button className="btn primary small" type="submit" disabled={busy !== null}>{busy === 'save' ? 'Saving…' : 'Save dongle'}</button>
          <button className="btn small" type="button" disabled={busy !== null || !settings} onClick={() => void test()}>{busy === 'test' ? 'Testing…' : 'Test'}</button>
        </div>
        {message && <p className={`small ${message.ok ? 'receiver-ok' : 'error-line'}`} role={message.ok ? 'status' : 'alert'}>{message.ok ? '✓' : '✕'} {message.text}</p>}
      </form>
      {settings && <div className="dongle-tuner">
        <div className="field-row">
          <label className="field"><span>Frequency, MHz</span>
            <input value={freq} maxLength={10} inputMode="decimal" onChange={(e) => setFreq(e.target.value)} />
          </label>
          <label className="field"><span>Mode</span>
            <select value={mode} onChange={(e) => setMode(e.target.value as DongleMode)}>
              {(Object.keys(DONGLE_MODE_LABEL) as DongleMode[]).map((m) => <option key={m} value={m}>{DONGLE_MODE_LABEL[m]}</option>)}
            </select>
          </label>
        </div>
        <div className="receiver-form-actions">
          <button className="btn small" disabled={!dongleCanTune(mhz)} aria-pressed={playingHere}
            onClick={() => (playingHere ? radio.stop() : void radio.playDongle({ mhz, mode, label: 'Manual' }))}>
            {playingHere ? <><Square size={14} aria-hidden="true" /> Stop</> : <><Play size={14} aria-hidden="true" /> Tune and play</>}
          </button>
          {!dongleCanTune(mhz) && freq.trim() !== '' && <span className="small muted">Dongles tune {DONGLE_MIN_MHZ}–{DONGLE_MAX_MHZ} MHz.</span>}
        </div>
        {tuning && status?.connected && <p className="small mono dongle-meter" role="status">
          {status.tuner} · {status.mhz?.toFixed(3)} MHz {status.mode?.toUpperCase()} · signal {status.levelDb === null ? '—' : `${status.levelDb.toFixed(0)} dBFS`} · {status.squelchOpen ? 'receiving' : 'quiet (squelch closed)'}
        </p>}
        {tuning && player.status === 'error' && <p className="small error-line" role="alert">{player.error}</p>}
        {!tuning && status?.error && <p className="small error-line">{status.error}</p>}
      </div>}
    </section>
  );
}
