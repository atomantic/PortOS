/**
 * Prefer on-device Web Speech recognition where the browser offers it, and report where recordings go.
 *
 * Contract (MDN SpeechRecognition): `recognition.processLocally` defaults to false, which lets the
 * browser send audio to its maker's service. The static `available({ langs, processLocally: true })`
 * resolves 'available' | 'downloading' | 'downloadable' | 'unavailable'; `install()` downloads a
 * language pack and needs a user gesture. Until this site has called `install()`, `available()` may
 * answer 'downloadable' for a pack that is already installed.
 */

const SHORT_LANG_TO_BCP47 = { en: 'en-US', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', it: 'it-IT', pt: 'pt-BR', ja: 'ja-JP', ko: 'ko-KR', zh: 'zh-CN' };

// BCP-47 tag that SpeechRecognition expects. Common short codes are region-tagged
// ('en' → 'en-US'); other codes pass through. 'auto' or blank follows the
// browser locale, falling back to en-US.
export const resolveRecognitionLang = (configured) => {
  const raw = (configured || '').trim();
  if (!raw || raw.toLowerCase() === 'auto') {
    return (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
  }
  return SHORT_LANG_TO_BCP47[raw.toLowerCase()] || raw;
};

export const getSpeechRecognition = () => (typeof window !== 'undefined'
  ? window.SpeechRecognition || window.webkitSpeechRecognition
  : undefined);

const statusByLang = new Map();

// Never rejects: a browser that cannot answer is 'unsupported', which callers treat as "not local".
export const checkOnDeviceSpeech = async (Recognition, lang) => {
  if (typeof Recognition?.available !== 'function') return 'unsupported';
  try {
    const status = await Recognition.available({ langs: [lang], processLocally: true });
    statusByLang.set(lang, status);
    return status;
  } catch (err) {
    console.log(`⚠️ [voice] on-device speech check failed: ${err?.name || err}`);
    return 'unsupported';
  }
};

// Must be called directly from a click handler (transient user activation).
export const installOnDeviceSpeech = async (Recognition, lang) => {
  const installed = await Recognition.install({ langs: [lang], processLocally: true });
  statusByLang.delete(lang);
  return installed;
};

/**
 * Call `start()` once `recognition` is set to process on the device when it can.
 * Synchronous when the browser has no `available()` or the language was already
 * answered; a cached "not local" answer is re-checked in the background so a pack
 * installed elsewhere takes effect on a later turn. Never downloads anything.
 */
export const startPreferringOnDevice = (recognition, Recognition, start) => {
  const apply = (status) => {
    if (status === 'available') recognition.processLocally = true;
    start();
  };
  if (typeof Recognition?.available !== 'function') return start();
  const known = statusByLang.get(recognition.lang);
  if (known === undefined) return checkOnDeviceSpeech(Recognition, recognition.lang).then(apply);
  if (known !== 'available') void checkOnDeviceSpeech(Recognition, recognition.lang);
  return apply(known);
};

// A local recognizer that fails to start may have lost its pack; ask again next turn.
export const forgetOnDeviceSpeech = (lang) => { statusByLang.delete(lang); };
