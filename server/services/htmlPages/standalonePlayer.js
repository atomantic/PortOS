/**
 * A small Play/Pause control added to a film's saved .html file, so the downloaded file plays on its own.
 *
 * A film exposes window.renderAt(t) and window.renderAudio() and draws no controls: inside PortOS the cassette
 * player drives it. Opened on its own, the script adds a bar that plays the renderAudio() soundtrack and draws
 * renderAt from that clock. It does nothing when the page is framed (PortOS's player is in charge), when the
 * page is not a film, or when the page already shows a button of its own (an older film with its own Play).
 */

const STANDALONE_PLAYER = `<script>/* Standalone player: plays this film when the file is opened on its own. */
(()=>{if(window.parent!==window)return;addEventListener('load',()=>{
if(typeof window.renderAt!=='function'||typeof window.renderAudio!=='function')return;
if([...document.querySelectorAll('button,[role=button]')].some((b)=>b.getBoundingClientRect().width>0))return;
const bar=document.createElement('div');bar.style.cssText='position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;gap:12px;align-items:center;padding:8px 12px;border-radius:12px;background:rgba(20,20,22,.85);color:#ece6d6;font:600 14px ui-monospace,monospace;z-index:2147483647';
const btn=document.createElement('button');btn.type='button';btn.textContent='Play';btn.style.cssText='font:inherit;min-width:88px;padding:8px 16px;border-radius:8px;border:0;background:#ece6d6;color:#1a1a1c;cursor:pointer';
const time=document.createElement('span');bar.append(btn,time);document.body.append(bar);
let ctx=null,buffer=null,src=null,offset=0,anchor=0,playing=false,raf=0;
const fmt=(s)=>Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0');
const pos=()=>playing?offset+ctx.currentTime-anchor:offset;
const halt=(at)=>{if(src){src.onended=null;src.stop();src=null;}playing=false;offset=at;btn.textContent='Play';cancelAnimationFrame(raf);draw();};
const draw=()=>{const end=buffer?buffer.duration:Infinity;const t=Math.min(pos(),end);try{window.renderAt(t);}catch(e){}if(buffer)time.textContent=fmt(t)+' / '+fmt(end);if(playing&&t>=end){halt(end);return;}if(playing)raf=requestAnimationFrame(draw);};
btn.addEventListener('click',async()=>{if(playing){halt(pos());return;}ctx=ctx||new AudioContext();ctx.resume();
if(!buffer){btn.disabled=true;btn.textContent='Loading';try{let b=await window.renderAudio();if(ArrayBuffer.isView(b))b=b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);buffer=await ctx.decodeAudioData(b);}catch(e){time.textContent='No soundtrack';btn.textContent='Play';return;}finally{btn.disabled=false;}}
if(offset>=buffer.duration-0.05)offset=0;src=ctx.createBufferSource();src.buffer=buffer;src.connect(ctx.destination);src.start(0,offset);anchor=ctx.currentTime;playing=true;btn.textContent='Pause';draw();});
draw();});})();</script>`;

// A page that mentions both film hooks gets the control; the script itself checks they really exist.
const looksLikeFilm = (html) => /\brenderAt\b/.test(html) && /\brenderAudio\b/.test(html);

/** `html` with the standalone player before its closing body tag (or at the end), when it looks like a film. */
export function withStandalonePlayer(html) {
  const text = String(html ?? '');
  if (!looksLikeFilm(text)) return text;
  const at = text.toLowerCase().lastIndexOf('</body>');
  return at === -1 ? `${text}\n${STANDALONE_PLAYER}\n` : `${text.slice(0, at)}${STANDALONE_PLAYER}\n${text.slice(at)}`;
}
