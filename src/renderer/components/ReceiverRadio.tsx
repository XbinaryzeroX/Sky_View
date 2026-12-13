// "Your receiver" tab of the Radio page: stream channels from the customer's own SDR software (RTLSDR-Airband,
// SDRTrunk) served by Icecast on their own computer or network. Channels are saved in the main process;
// audio plays through app://atlas/receiver-stream/<id>. Nothing here reaches a third-party audio service.
import { DongleSetup } from './DongleSetup';
import { useEffect, useRef, useState } from 'react';
import { Pencil, Play, Square, Trash2 } from 'lucide-react';
import { RECEIVER_KIND_LABEL, RECEIVER_KINDS, MAX_RECEIVER_CHANNELS, type ReceiverChannel, type ReceiverKind } from '../../shared/receiverRadio';
import { api, errorText } from '../lib/api';
import { radio, useRadio } from '../lib/radioPlayer';
import { ExternalLink } from './common';

const EMPTY = { id: null as string | null, label: '', url: '', kind: 'airband' as ReceiverKind, freq: '' };

export function ReceiverRadio() {
  const [channels, setChannels] = useState<ReceiverChannel[] | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [formOpen, setFormOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, { ok: boolean; message: string } | 'busy'>>({});
  const [saving, setSaving] = useState(false);
  const labelRef = useRef<HTMLInputElement>(null);
  const player = useRadio();

  useEffect(() => {
    let live = true;
    void api.receiverList().then((c) => { if (live) setChannels(c); }).catch((e) => { if (live) { setChannels([]); setError(errorText(e)); } });
    return () => { live = false; };
  }, []);
  useEffect(() => { if (formOpen) labelRef.current?.focus(); }, [formOpen]);

  async function save() {
    const freq = form.freq.trim() ? Number(form.freq.replace(',', '.')) : null;
    if (freq !== null && !Number.isFinite(freq)) { setError('Enter the frequency as a number in MHz, for example 118.700.'); return; }
    setSaving(true); setError(null);
    try {
      setChannels(await api.receiverSave({ id: form.id, label: form.label.trim(), url: form.url.trim(), kind: form.kind, frequencyMhz: freq }));
      setForm(EMPTY); setFormOpen(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  async function remove(c: ReceiverChannel) {
    if (player.station?.id === c.id) radio.stop();
    try { setChannels(await api.receiverRemove(c.id)); } catch (e) { setError(errorText(e)); }
  }

  async function test(c: ReceiverChannel) {
    setTests((t) => ({ ...t, [c.id]: 'busy' }));
    const r = await api.receiverTest(c.id).catch((e) => ({ ok: false, message: errorText(e) }));
    setTests((t) => ({ ...t, [c.id]: r }));
  }

  const edit = (c: ReceiverChannel) => {
    setForm({ id: c.id, label: c.label, url: c.url, kind: c.kind, freq: c.frequencyMhz === null ? '' : String(c.frequencyMhz) });
    setFormOpen(true); setError(null);
  };

  return (
    <div className="receiver-radio">
      <p className="small muted">
        Live audio from your own radio receiver: a USB SDR dongle with free software that streams what it hears to your computer or network.
        Use <ExternalLink url="https://github.com/charlie-foxtrot/RTLSDR-Airband">RTLSDR-Airband</ExternalLink> for air-traffic radio and plain FM channels, or <ExternalLink url="https://github.com/DSheirer/sdrtrunk">SDRTrunk</ExternalLink> for trunked police and fire systems, each sending to an Icecast server.
      </p>
      <p className="small radio-warning">
        In some countries (for example the UK and Germany) listening to air-traffic, police or emergency radio you are not authorised to hear is an offence, and some US states restrict scanners in vehicles. Encrypted channels cannot be heard. Check your local law.
      </p>
      {error && <p className="small error-line" role="alert">{error}</p>}
      {channels === null && <p className="small muted" role="status">Loading your channels…</p>}
      {channels && !channels.length && !formOpen && <p className="small muted">No channels yet. Add the stream address your receiver software publishes, for example http://192.168.1.50:8000/airband.</p>}
      {!!channels?.length && (
        <ul className="radio-list">
          {channels.map((c) => {
            const current = player.station?.id === c.id;
            const playing = current && player.status !== 'error';
            const t = tests[c.id];
            return (
              <li key={c.id} className={current ? 'current' : ''}>
                <button className="icon-btn" aria-label={playing ? `Stop ${c.label}` : `Play ${c.label}`} onClick={() => (playing ? radio.stop() : radio.playReceiver(c))}>
                  {playing ? <Square size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                </button>
                <span className="radio-name">
                  <b>{c.label}</b>
                  <span className="small muted">
                    <span className="tag">{RECEIVER_KIND_LABEL[c.kind]}</span> {c.frequencyMhz !== null ? `${c.frequencyMhz.toFixed(3)} MHz` : 'Frequency not set'}
                  </span>
                  {t && <span className={`small ${t === 'busy' ? 'muted' : t.ok ? 'receiver-ok' : 'error-line'}`} role="status">{t === 'busy' ? 'Testing…' : `${t.ok ? '✓' : '✕'} ${t.message}`}</span>}
                </span>
                <button className="link-btn small" onClick={() => void test(c)} disabled={t === 'busy'}>Test</button>
                <button className="icon-btn" aria-label={`Edit ${c.label}`} onClick={() => edit(c)}><Pencil size={14} aria-hidden="true" /></button>
                <button className="icon-btn" aria-label={`Remove ${c.label}`} onClick={() => void remove(c)}><Trash2 size={14} aria-hidden="true" /></button>
              </li>
            );
          })}
        </ul>
      )}
      {formOpen ? (
        <form className="receiver-form" onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setFormOpen(false); setForm(EMPTY); } }}>
          <label className="field"><span>Name</span>
            <input ref={labelRef} value={form.label} maxLength={60} required onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="KJFK Tower" />
          </label>
          <label className="field"><span>Stream address (private IP only)</span>
            <input value={form.url} maxLength={300} required inputMode="url" spellCheck={false} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="http://192.168.1.50:8000/airband" />
          </label>
          <div className="field-row">
            <label className="field"><span>Kind</span>
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as ReceiverKind })}>
                {RECEIVER_KINDS.map((k) => <option key={k} value={k}>{RECEIVER_KIND_LABEL[k]}</option>)}
              </select>
            </label>
            <label className="field"><span>Frequency, MHz (optional)</span>
              <input value={form.freq} maxLength={10} inputMode="decimal" onChange={(e) => setForm({ ...form, freq: e.target.value })} placeholder="118.700" />
            </label>
          </div>
          <p className="small muted">With a frequency, an airband channel is offered when you select an aircraft near an airport that publishes it.</p>
          <div className="receiver-form-actions">
            <button className="btn primary small" type="submit" disabled={saving}>{form.id ? 'Save changes' : 'Add channel'}</button>
            <button className="btn small" type="button" onClick={() => { setFormOpen(false); setForm(EMPTY); setError(null); }}>Cancel</button>
          </div>
        </form>
      ) : (
        channels && channels.length < MAX_RECEIVER_CHANNELS && <button className="btn small" onClick={() => { setForm(EMPTY); setFormOpen(true); setError(null); }}>Add a channel</button>
      )}
      <p className="small muted">Live, from your own receiver. What you hear depends on your antenna’s range: roughly 150 km or more for aircraft in the air, much less for ground stations. Sky_View stores the address on this computer only.</p>
      <DongleSetup />
    </div>
  );
}
