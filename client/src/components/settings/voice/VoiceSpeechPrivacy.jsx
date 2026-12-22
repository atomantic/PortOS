import { useEffect, useState } from 'react';
import toast from '../../ui/Toast';
import {
  checkOnDeviceSpeech, getSpeechRecognition, installOnDeviceSpeech, resolveRecognitionLang,
} from '../../../lib/onDeviceSpeech';

/** States where microphone audio goes for the selected engine, in this browser. */
export default function VoiceSpeechPrivacy({ engine, language }) {
  const lang = resolveRecognitionLang(language);
  const [checked, setChecked] = useState(null);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (engine !== 'web-speech') return undefined;
    let active = true;
    checkOnDeviceSpeech(getSpeechRecognition(), lang)
      .then((status) => { if (active) setChecked({ lang, status }); });
    return () => { active = false; };
  }, [engine, lang]);

  if (engine !== 'web-speech') {
    return <p className="text-xs text-port-text-muted">Recordings go to your PortOS install and are transcribed there by Whisper.</p>;
  }

  const status = checked?.lang === lang ? checked.status : null;
  const canInstall = status === 'downloadable' && typeof getSpeechRecognition()?.install === 'function';

  const install = () => {
    const Recognition = getSpeechRecognition();
    setInstalling(true);
    // Called straight from the click: the browser requires a user gesture to download.
    installOnDeviceSpeech(Recognition, lang)
      .then(async (installed) => {
        if (!installed) toast.error('Your browser did not install on-device speech');
        setChecked({ lang, status: await checkOnDeviceSpeech(Recognition, lang) });
      })
      .catch((err) => toast.error(`On-device speech install failed: ${err.message}`))
      .finally(() => setInstalling(false));
  };

  return (
    <div className="space-y-2">
      <p role="status" className="text-xs text-port-text-muted">
        {status === null && 'Checking where this browser transcribes speech…'}
        {status === 'available' && 'Speech stays on this device.'}
        {status !== null && status !== 'available' && "Your browser sends recordings to its maker's speech service."}
        {status === 'downloading' && ' An on-device speech pack is downloading.'}
      </p>
      {canInstall && (
        <button type="button" onClick={install} disabled={installing} className="port-btn port-btn-secondary min-h-11">
          {installing ? 'Installing…' : 'Install on-device speech'}
        </button>
      )}
    </div>
  );
}
