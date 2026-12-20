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

// Runs before the page's own scripts. Nothing is sent beyond the events below.
//
// A film exposes window.renderAt(t) and window.renderAudio(). Once the page has loaded, the bridge
// announces 'film', hides any controls the page drew for itself (everything beside the picture, and
// every button), lets a lone canvas or video fill the frame, hands the soundtrack to the player on 'audio', and on 'seek' draws renderAt from the
// player's clock: the player owns the sound, so its clock is the film's.
//
// A legacy animation with a visible playback control gets 'page'; everything else is interactive.
// The bridge can press the legacy animation's own control. The bridge then tells the player when sound or media actually starts. Only a start that
// plays counts: a media play() that settles, or a source on a running audio context. An offline render
// or a start the browser's autoplay policy refuses does not, so the player keeps its manual-Play hint.
const playerBridge = ({ legacyAnimation, waitForFilm }) => `<script>(()=>{
const P=${JSON.stringify(PLAYER_BRIDGE_SOURCE)};let asked=false,told=false,film=false,base=0,baseAt=0,running=false,frame=0;
const tell=(type,extra,transfer)=>parent.postMessage({source:P,type,...extra},'*',transfer||[]);
const label=(el)=>(el.getAttribute('aria-label')||el.textContent||'').trim();
const area=(el)=>{const r=el.getBoundingClientRect();return r.width*r.height;};
const shown=(el)=>area(el)>0;
const find=(re)=>[...document.querySelectorAll('button,[role=button],a,input[type=button]')].find((el)=>shown(el)&&!el.disabled&&re.test(label(el)||el.value||''));
const legacy=${legacyAnimation};const waitForFilm=${waitForFilm};
const playback=legacy?/play|start/i:/^(?:play|replay|restart|start (?:animation|film|playback)|(?:play|replay) (?:animation|film|with sound))$/i;
const started=()=>{if(asked&&!told){told=true;tell('started');}};
const audible=(c)=>{if(!c||(window.OfflineAudioContext&&c instanceof OfflineAudioContext))return;if(c.state==='running')started();else c.addEventListener('statechange',function on(){if(c.state==='running'){c.removeEventListener('statechange',on);started();}});};
for(const C of [window.AudioScheduledSourceNode,window.AudioBufferSourceNode]){if(!C||!Object.hasOwn(C.prototype,'start'))continue;const s=C.prototype.start;C.prototype.start=function(...a){const r=s.apply(this,a);audible(this.context);return r;};}
const mp=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(...a){const r=mp.apply(this,a);if(r&&typeof r.then==='function')r.then(started,()=>{});else if(!this.paused)started();return r;};
addEventListener('click',(e)=>{const el=e.target.closest&&e.target.closest('button,[role=button],a,input');if(el&&/play|replay|restart|start/i.test(label(el)||el.value||'')){asked=true;told=false;tell('pressed');}},true);
const hide=(el)=>el.style.setProperty('display','none','important');
const hideControls=()=>{const pics=[...document.querySelectorAll('canvas,svg,video')].filter(shown).sort((a,b)=>area(b)-area(a));const pic=pics[0];
if(pic){const big=(el)=>[...el.querySelectorAll('canvas,svg,video')].some((x)=>area(x)>=area(pic)/4);
for(let node=pic.parentElement;node&&node!==document.body&&node.parentElement;node=node.parentElement){for(const sib of node.parentElement.children){if(sib!==node&&!/^(SCRIPT|STYLE|TEMPLATE|LINK|META)$/.test(sib.tagName)&&!big(sib))hide(sib);}}}
document.querySelectorAll('button,[role=button],input,select,textarea').forEach(hide);
if(pic&&/^(CANVAS|VIDEO)$/.test(pic.tagName)&&![...pic.parentElement.children].some((x)=>x!==pic&&shown(x)))pic.style.cssText+=';position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;margin:0!important;object-fit:contain!important;background:#000!important;z-index:2147483647!important';
dispatchEvent(new Event('resize'));};
const at=()=>Math.max(0,base+(running?(performance.now()-baseAt)/1000:0));
const draw=()=>{try{window.renderAt(at());}catch{}if(running)frame=requestAnimationFrame(draw);};
const announce=(tries)=>{if(typeof window.renderAt==='function'&&typeof window.renderAudio==='function'){film=true;hideControls();tell('film');}else if(tries>0)setTimeout(()=>announce(tries-1),200);else tell(find(playback)?'page':'interactive');};
addEventListener('load',()=>announce(waitForFilm?25:0));
const soundtrack=async()=>{let b=await window.renderAudio();if(b&&typeof b.arrayBuffer==='function'&&!(b instanceof ArrayBuffer))b=await b.arrayBuffer();if(ArrayBuffer.isView(b))b=b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);if(!(b instanceof ArrayBuffer))throw new Error('renderAudio() returned no audio');return b;};
addEventListener('message',(e)=>{const d=e.data;if(!d||d.source!==P||e.source!==parent)return;
if(film&&d.type==='audio'){soundtrack().then((b)=>tell('audio',{data:b},[b]),(err)=>tell('audio-error',{message:String(err&&err.message||err).slice(0,200)}));return;}
if(film&&d.type==='seek'){base=Number(d.t)||0;baseAt=performance.now();running=d.playing===true;cancelAnimationFrame(frame);draw();return;}
if(d.type==='play'||d.type==='replay'){const el=(d.type==='replay'&&find(/replay|restart|from zero|again/i))||find(playback);if(el)el.click();else tell('no-control');}});
})();</script>`;

/**
 * `html` with the policy inserted as early as the markup allows, leaving a doctype first so the page keeps standards mode.
 * With `player`, a small trusted bridge follows the policy so a player outside the frame can start the page.
 */
export function previewDocument(html, { player = false, legacyAnimation = false } = {}) {
  const text = String(html || '');
  // Most pages can announce on load; a known film may install its hooks asynchronously.
  const waitForFilm = legacyAnimation || (/\brenderAt\b/.test(text) && /\brenderAudio\b/.test(text));
  return injectPreviewHead(text, player ? `${META}${playerBridge({ legacyAnimation, waitForFilm })}` : META);
}
