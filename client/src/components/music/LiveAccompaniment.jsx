/** Opt-in local accompaniment, monitor controls and capture in Music Designer. */
import { useEffect, useRef, useState } from 'react';
import { liveMusic } from '../../services/apiMusic.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import { createAudioSave } from './daw/dawAudioSave.js';
import { createMrtSession } from './mrtSession.js';

const button = 'port-btn port-btn-secondary';
const roles = ['bass', 'drums', 'other', 'bass+drums', 'bass+other', 'drums+other', 'bass+drums+other'];

export default function LiveAccompaniment() {
  const [health, setHealth] = useState(null);
  const [tracks, setTracks] = useState(null);
  const [filename, setFilename] = useState('');
  const [role, setRole] = useState('bass');
  const [style, setStyle] = useState('Warm upright bass');
  const [dry, setDry] = useState(0);
  const [wet, setWet] = useState(0.7);
  const [offset, setOffset] = useState(40);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [take, setTake] = useState(null);
  const [saved, setSaved] = useState(false);
  const active = useRef(null);
  const audio = useRef(null);

  useEffect(() => () => {
    const previous = active.current;
    active.current = null;
    void previous?.stop();
    audio.current?.drop();
  }, []);

  async function setup(action) {
    setBusy(action === 'install' ? 'Installing and verifying MRT3…' : 'Checking runtime…');
    setError('');
    try {
      const result = await liveMusic({ action });
      setHealth(result);
      if (result.ready) {
        const list = await listTrackSummaries({ silent: true });
        setTracks(list.filter(track => track.audioFilename));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function start() {
    setSaved(false);
    setError('');
    setBusy('Starting…');
    try {
      const current = createMrtSession({
        filename, role, style, offset,
        finish(file, message) {
          if (active.current !== current) return;
          active.current = null;
          setBusy('');
          if (message) setError(message);
          if (file) {
            audio.current = createAudioSave();
            setTake({ file, title: 'MRT3 ' + role });
          }
        },
      });
      active.current = current;
      current.mix(dry, wet);
      await current.start();
      if (active.current === current) setBusy('Recording accompaniment');
    } catch (err) {
      if (active.current) await active.current.stop(err.message);
      else {
        setBusy('');
        setError(err.message);
      }
    }
  }

  async function save() {
    setBusy('Saving…');
    setError('');
    try {
      await audio.current.run(take.title, take.file, () => setSaved(true));
      setTake(null);
      audio.current = null;
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  return <details className="rounded-lg border border-port-border p-3 text-sm" onToggle={event => {
    if (event.currentTarget.open && !health && !busy) void setup('status');
  }}>
    <summary className="cursor-pointer font-semibold">Live accompaniment · Magenta RealTime 3</summary>
    <div className="mt-3 space-y-3">
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">{busy}</p>}
      {saved && <p role="status">Saved as a new track in the music library.</p>}
      {health && !health.supported && <p>Requires an Apple Silicon Mac running PortOS.</p>}
      {health?.supported && <p>{health.busy ? 'Runtime in use' : health.ready ? 'Local runtime verified' : 'Install locally · about 4.2 GB of model files plus Python dependencies. Google Magenta MRT3, CC BY 4.0.'}</p>}
      {!busy && <div className="flex flex-wrap gap-2">
        {health?.supported && !health.busy && <>
          <button type="button" className={button} onClick={() => setup('install')}>{health.ready ? 'Reinstall' : 'Install and verify'}</button>
          {health.installed && <button type="button" className={button} onClick={() => setup('remove')}>Remove runtime and weights</button>}
        </>}
        <button type="button" className={button} onClick={() => setup('status')}>{error ? 'Retry' : 'Refresh status'}</button>
      </div>}
      {health?.ready && !health.busy && !take && <>
        <fieldset disabled={Boolean(busy)} className="flex flex-wrap items-center gap-3">
          <label>Input <select className="max-w-full" value={filename} onChange={event => {
            setFilename(event.target.value);
            setDry(event.target.value ? 0.7 : 0);
          }}>
            <option value="">Microphone / line in</option>
            {tracks?.map(track => <option key={track.id} value={track.audioFilename}>{track.title}</option>)}
          </select></label>
          <label>Role <select value={role} onChange={event => setRole(event.target.value)}>
            {roles.map(item => <option key={item}>{item}</option>)}
          </select></label>
          <label>Style <input maxLength={256} value={style} onChange={event => setStyle(event.target.value)} /></label>
          <label>Return delay {offset} ms <input type="range" min="0" max="320" step="10" value={offset} onChange={event => setOffset(Number(event.target.value))} /></label>
        </fieldset>
        <p>Use headphones. Audio streams to this PortOS host. Stop to keep up to five minutes of accompaniment.</p>
        <div className="flex flex-wrap gap-3">
          <label>Input monitor <input type="range" min="0" max="1" step="0.01" value={dry} onChange={event => {
            const value = Number(event.target.value);
            setDry(value);
            active.current?.mix(value, wet);
          }} /></label>
          <label>Accompaniment <input type="range" min="0" max="1" step="0.01" value={wet} onChange={event => {
            const value = Number(event.target.value);
            setWet(value);
            active.current?.mix(dry, value);
          }} /></label>
          {active.current
            ? <button type="button" className={button} onClick={() => active.current?.stop()}>Stop</button>
            : <button type="button" disabled={Boolean(busy) || !style.trim()} className="port-btn port-btn-primary" onClick={start}>Start and record</button>}
        </div>
      </>}
      {take && <div className="flex flex-wrap gap-2">
        <button type="button" disabled={Boolean(busy)} className={button} onClick={save}>Save as new track</button>
        <button type="button" disabled={Boolean(busy)} className={button} onClick={() => {
          audio.current.drop();
          audio.current = null;
          setTake(null);
        }}>Discard take</button>
      </div>}
    </div>
  </details>;
}
