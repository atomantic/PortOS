/**
 * Add a Content-Security-Policy to a sandboxed model HTML preview.
 * The policy allows inline scripts and styles while blocking fetches, remote resources and form submissions.
 */

import { injectPreviewHead } from '../../../server/lib/htmlPreviewHead.js';

const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
].join('; ');

const META = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;

/** The `source` tag on every message between a player and its preview frame. */
export const PLAYER_BRIDGE_SOURCE = 'portos-player';

// Runs before the page's own scripts. It lets a player outside the frame press the page's own
// Play or Replay control, and tells the player when sound or media actually starts, so the
// player's clock follows the film rather than the click. Only a start that plays counts: a media play()
// that settles, or a source on a running audio context. An offline render or a start the browser's
// autoplay policy refuses does not, so the player keeps its manual-Play hint.
// Nothing is sent beyond those events.
const PLAYER_BRIDGE = `<script>(()=>{
const P=${JSON.stringify(PLAYER_BRIDGE_SOURCE)};let asked=false,told=false;
const tell=(type)=>parent.postMessage({source:P,type},'*');
const label=(el)=>(el.getAttribute('aria-label')||el.textContent||'').trim();
const shown=(el)=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0;};
const find=(re)=>[...document.querySelectorAll('button,[role=button],a,input[type=button]')].find((el)=>shown(el)&&!el.disabled&&re.test(label(el)||el.value||''));
const started=()=>{if(asked&&!told){told=true;tell('started');}};
const running=(c)=>{if(!c||(window.OfflineAudioContext&&c instanceof OfflineAudioContext))return;if(c.state==='running')started();else c.addEventListener('statechange',function on(){if(c.state==='running'){c.removeEventListener('statechange',on);started();}});};
for(const C of [window.AudioScheduledSourceNode,window.AudioBufferSourceNode]){if(!C||!Object.hasOwn(C.prototype,'start'))continue;const s=C.prototype.start;C.prototype.start=function(...a){const r=s.apply(this,a);running(this.context);return r;};}
const mp=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(...a){const r=mp.apply(this,a);if(r&&typeof r.then==='function')r.then(started,()=>{});else if(!this.paused)started();return r;};
addEventListener('click',(e)=>{const el=e.target.closest&&e.target.closest('button,[role=button],a,input');if(el&&/play|replay|restart|start/i.test(label(el)||el.value||'')){asked=true;told=false;tell('pressed');}},true);
addEventListener('message',(e)=>{const d=e.data;if(!d||d.source!==P||e.source!==parent)return;
if(d.type==='play'||d.type==='replay'){const el=(d.type==='replay'&&find(/replay|restart|from zero|again/i))||find(/play|start/i);if(el)el.click();else tell('no-control');}});
})();</script>`;

/**
 * `html` with the policy inserted as early as the markup allows, leaving a doctype first so the page keeps standards mode.
 * With `player`, a small trusted bridge follows the policy so a player outside the frame can start the page.
 */
export function previewDocument(html, { player = false } = {}) {
  return injectPreviewHead(String(html || ''), player ? `${META}${PLAYER_BRIDGE}` : META);
}
