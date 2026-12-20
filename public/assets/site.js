'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const icon = name => `<svg aria-hidden="true"><use href="/assets/icons.svg#${name}"></use></svg>`;
/* Personal site state (likes, last song + position, view, volume, prefs)
   must never be shared between accounts or visitors, so every read and
   write goes through the user-scoped key instead of the bare name. */
const memory = (() => {
  const scoped = key => {
    try {
      if (typeof UserDataSync !== 'undefined' && UserDataSync && UserDataSync.scopedKey) return UserDataSync.scopedKey(key);
    } catch {}
    return key + '_guest_unknown';
  };
  return {
    key: scoped,
    get(key, fallback){ try { return JSON.parse(localStorage.getItem(scoped(key))) ?? fallback } catch { return fallback } },
    set(key, value){ try { localStorage.setItem(scoped(key), JSON.stringify(value)) } catch {} }
  };
})();
let favorites = new Set(memory.get('tamilai-favorites',[]));
let site = {settings:{},items:[]};
const state = {view:'discover',category:'All',query:'',limit:18,currentId:null,playing:false,loading:false,startFailed:false,shuffle:false,repeat:false,muted:false};
const access={role:'guest',loggedIn:false,admin:false,plan:'free',planTitle:'Free',ads:false,fast:false,lyrics:false,songLimit:5,songTotal:0,lockedSongs:0,previewSeconds:30,nagSeconds:10,user:null};
let plans=[],userCsrf='',guestGateLocked=false,listenedSeconds=0,adSeconds=0,adRunning=false,adTimerId=null,nagTimerId=null,nagHideId=null,fsOpen=false,fsSeeking=false,authMode='login';
const audio=$('#audio'); let hls=null, hlsPromise=null, playGeneration=0, loadingTimer=null, loadingUiTimer=null, loadingPending=false, toastTimer=null, activeStreamUrl='', resumePosition=0, resumeId='', interrupted=false;let lastPosSync=0,itemNameMap=null,userPaused=false,pendingAdBreak=false,pendingGate=false,adEndsAt=0,adResumeOnEnd=false;
const fallback='/assets/fallback-cover.jpg';
/* ---------- guest listening limit (server-authoritative) ----------
   Popup 1 at 30s cumulative listening, Cancel => +30s, popup 2 at 60s,
   Cancel => +30s, popup 3 at 90s = mandatory login (cannot dismiss).
   Stage/block state lives on the server keyed by the persistent guest id,
   so refresh / tab close / revisit never resets the attempt count. */
const GUEST_ACCESS_KEY='tamilai_guest_id';
/* Where the guest gate stopped the current song. Survives the round trip to
   login.html and back so a successful sign-in resumes the same song on the
   same second instead of restarting it or landing on the homepage. */
const GATE_RESUME_KEY='tamilai-gate-resume';
/* Latch for "the listener came back from the sign-in page". It is written by
   the guest gate just before it navigates to login.html and consumed once,
   here, so that only that round trip may start the audio again. */
let loginReturnPending=false;
function consumeLoginReturn(){
  let ok=false;
  try{
    const raw=sessionStorage.getItem('tamilai_guest_signin_pending');
    const at=Number(sessionStorage.getItem('tamilai_guest_signin_pending_at'))||0;
    /* Fresh only: an abandoned tab must not come back hours later and start
       playing on its own. Builds that predate the timestamp keep the old
       behaviour (flag present = fresh). */
    ok=raw==='1'&&(!at||Date.now()-at<15*60000);
    sessionStorage.removeItem('tamilai_guest_signin_pending');
    sessionStorage.removeItem('tamilai_guest_signin_pending_at');
  }catch{}
  return ok;
}
let guestServerState=null,guestReportedMs=0,guestGateBusy=false,guestLoginSynced=false,guestLastShownStage=0,gatePausedItemId=null,guestSeeded=false;
function guestAccessId(){
  let id='';try{id=localStorage.getItem(GUEST_ACCESS_KEY)||''}catch{}
  if(!id){id='g_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,12);try{localStorage.setItem(GUEST_ACCESS_KEY,id)}catch{}}
  return id;
}
function rotateGuestAccessId(){try{localStorage.removeItem(GUEST_ACCESS_KEY)}catch{}guestAccessId();guestServerState=null;guestReportedMs=0;guestLoginSynced=false}
/* Every guest call is abort-bounded: a hung request must never leave the
   player paused waiting on a popup that the network can no longer deliver. */
function guestFetch(url,opts){
  try{
    if(typeof AbortController==='undefined')return fetch(url,opts);
    const ctrl=new AbortController();
    const t=setTimeout(()=>{try{ctrl.abort()}catch{}},8000);
    const o=Object.assign({},opts||{});
    o.signal=ctrl.signal;
    return fetch(url,o).then(r=>{clearTimeout(t);return r},e=>{clearTimeout(t);throw e});
  }catch(e){return fetch(url,opts)}
}
function withTimeout(p,ms){
  return Promise.race([p,new Promise(r=>{const t=setTimeout(()=>r(null),ms);(p&&typeof p.then==='function')&&p.then(()=>clearTimeout(t),()=>clearTimeout(t))})]);
}
async function fetchGuestAccess(){
  try{
    const r=await guestFetch(`/api/guest/status?vid=${encodeURIComponent(guestAccessId())}`,{credentials:'same-origin'});
    if(!r.ok){guestSeeded=true;return null}
    const d=await r.json();
    if(d&&d.ok){guestServerState=d;listenedSeconds=Math.floor((d.playedMs||0)/1000)}
    guestSeeded=true;
    return guestServerState;
  }catch{guestSeeded=true;return guestServerState}
}
async function trackGuestAccess(action,deltaMs){
  try{
    const body={vid:guestAccessId(),action};
    if(typeof deltaMs==='number')body.deltaMs=Math.round(deltaMs);
    const r=await guestFetch('/api/guest/track',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!r.ok)return guestServerState;
    const d=await r.json();
    if(d&&d.ok){guestServerState=d;listenedSeconds=Math.floor((d.playedMs||0)/1000)}
    return guestServerState;
  }catch{return guestServerState}
}
/* ---------- gate pause bookkeeping (survives the login round trip) ---------- */
function saveGateResume(){
  try{
    if(!state.currentId)return;
    let pos=audio.ended?0:Math.round(audio.currentTime||0);
    if(!(pos>0)&&resumeId===state.currentId&&resumePosition>0)pos=Math.round(resumePosition);
    sessionStorage.setItem(GATE_RESUME_KEY,JSON.stringify({scope:'site',id:state.currentId,pos,page:location.pathname+location.search+location.hash,ts:Date.now()}));
  }catch{}
}
function clearGateResume(){try{sessionStorage.removeItem(GATE_RESUME_KEY)}catch{}}
function readGateResume(scope){
  try{
    const raw=sessionStorage.getItem(GATE_RESUME_KEY);if(!raw)return null;
    const v=JSON.parse(raw);if(!v||!v.id)return null;
    if(scope&&v.scope!==scope)return null;
    /* A marker older than the login round trip is stale - never autoplay it. */
    if(Date.now()-(Number(v.ts)||0)>6*3600000){if(!scope||v.scope===scope)clearGateResume();return null}
    return v;
  }catch{return null}
}
function guestShowMandatory(){
  guestGateLocked=true;userPaused=true;
  if(state.currentId&&!audio.paused&&!audio.ended)gatePausedItemId=state.currentId;
  audio.pause();
  /* Remember the exact second the gate stopped so login can resume it. */
  saveNowPlaying();saveGateResume();
  if(window.UpgradePopup&&typeof UpgradePopup.showMandatoryLogin==='function')UpgradePopup.showMandatoryLogin();
  else openLogin();
}
function guestShowPopup(){
  // guestGateBusy was latched synchronously by guestGateReached(); the popup
  // dismiss callback clears it via done() below. Sign In suppresses the
  // callback, and pageshow/boot clear the latch on return.
  userPaused=true;
  if(state.currentId&&!audio.paused&&!audio.ended)gatePausedItemId=state.currentId;
  audio.pause();
  saveNowPlaying();saveGateResume();
  const done=()=>{guestGateBusy=false};
  if(window.UpgradePopup&&typeof UpgradePopup.show==='function'){
    UpgradePopup.show('login_required',()=>{
      done();
      if(access.loggedIn){trackGuestAccess('login');guestResumeAfterLogin();return}
      trackGuestAccess('cancel').then(d=>{
        if(d&&d.blocked&&!d.converted){guestShowMandatory();return}
        // Continue as Guest: resume the same song at the same position.
        gatePausedItemId=null;clearGateResume();
        if(audio.paused&&state.currentId&&!audio.ended){userPaused=false;const p=audio.play();if(p&&p.catch)p.catch(()=>{})}
      });
    });
  }else{done();openLogin()}
}
async function guestGateReached(){
  /* In-flight latch: set SYNCHRONOUSLY so concurrent clock branches (server
     progress reply + local mirror) can never double-fire the popup. */
  if(guestGateBusy)return;guestGateBusy=true;
  /* Flush everything counted locally but not yet reported. Without this the
     server could still sit below 90s when the client has already reached it,
     which turned the mandatory screen into a third dismissible popup. */
  if(guestReportedMs>0){const p=guestReportedMs;guestReportedMs=0;await withTimeout(trackGuestAccess('progress',p),4000)}
  const d=await withTimeout(trackGuestAccess('popup'),4000);
  const blocked=(d&&d.blocked&&!d.converted)||guestLastShownStage>=3;
  if(blocked){guestLastShownStage=3;guestShowMandatory();return}
  guestLastShownStage=d?Math.max(guestLastShownStage,d.stage||0):guestLastShownStage;
  guestShowPopup();
}
/* After a successful login the gate-paused song continues from the exact
   position it was paused at. The element may still be loaded (in-page sign
   in) or may have been rebuilt by the redirect back from login.html - both
   paths resume the same song at the same second, never from 0:00. */
function guestResumeAfterLogin(allowAutoPlay=true){
  guestGateLocked=false;
  const gate=readGateResume('site');
  if(gate&&gate.id===state.currentId){
    clearGateResume();
    resumeId=gate.id;
    resumePosition=Math.max(0,Number(gate.pos)||0);
    /* Restoring a session (app open, refresh, tab restore) may bring the
       song and the second back, but it must never start the audio: only a
       completed sign-in or an explicit Play press may do that. */
    if(!allowAutoPlay){if(audio.paused)userPaused=true;updatePlayerUI();return}
    userPaused=false;
    if(audio.paused&&!audio.ended&&(audio.currentSrc||audio.src)){
      try{if(resumePosition>0&&Math.abs((audio.currentTime||0)-resumePosition)>1)audio.currentTime=resumePosition}catch{}
      const p=audio.play();if(p&&p.catch)p.catch(()=>{})
      return;
    }
    if(audio.paused&&!audio.ended&&state.currentId){playItem(state.currentId,true);return}
    return;
  }
  if(gate&&gate.id!==state.currentId)clearGateResume();
  if(!allowAutoPlay)return;
  if(!gatePausedItemId||gatePausedItemId!==state.currentId){gatePausedItemId=null;return}
  gatePausedItemId=null;userPaused=false;
  if(audio.paused&&!audio.ended){const p=audio.play();if(p&&p.catch)p.catch(()=>{})}
}
const ADMIN_PLAN_KEY='tamilai-admin-selected-plan';
/* Currency symbol shown next to every price. The published settings shipped
   with the UTF-8 rupee sign decoded as CP1252 ("â‚¹"), which is truthy and so
   defeated the old `|| '₹'` fallbacks. Repair that (and any empty value) here
   so pricing always renders the real Indian Rupee sign. */
const RUPEE='\u20B9';
function paySymbol(){
  const raw=site.settings?.paySymbol;
  const s=typeof raw==='string'?raw.trim():'';
  if(!s)return RUPEE;
  if(s===RUPEE)return RUPEE;
  // Mojibake of U+20B9 (bytes E2 82 B9) read as CP1252: â‚¹ / â\x82¹ / Â¹.
  if(/^(?:â|Ã|Â)/.test(s)&&/(?:¹|‚|\u0082|Â¹)/.test(s))return RUPEE;
  if(String(site.settings?.payCurrency||'').toUpperCase()==='INR')return RUPEE;
  return s;
}
const reduceMotion=()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const animatedCards=new Set(), animatedSections=new Set();
function flyIn(el,index){if(!el||reduceMotion()||!el.animate)return;try{el.animate([{opacity:0,transform:'translate3d(-30px,14px,0) rotateY(9deg) scale(.955)'},{opacity:1,transform:'translate3d(0,0,0) rotateY(0deg) scale(1)'}],{duration:540,delay:Math.min(index,16)*42,easing:'cubic-bezier(.22,.75,.25,1)',fill:'backwards'})}catch{}}
function riseIn(el,index){if(!el||reduceMotion()||!el.animate)return;try{el.animate([{opacity:0,transform:'translate3d(0,26px,0)'},{opacity:1,transform:'translate3d(0,0,0)'}],{duration:620,delay:Math.min(index,6)*80,easing:'cubic-bezier(.2,.75,.2,1)',fill:'backwards'})}catch{}}
function applyScrollingText(root=document){
  const narrow=window.matchMedia('(max-width:820px)').matches;
  const list=root.querySelectorAll('.scroll-text');
  if(!list.length)return;
  // Read every width before touching the DOM: alternating reads and writes
  // across a whole card grid forced one reflow per card on every render.
  const rows=[];
  list.forEach(sp=>{const host=sp.parentElement;if(!host)return;rows.push([sp,host,sp.scrollWidth,host.clientWidth])});
  rows.forEach(([sp,host,w,h])=>{
    host.classList.remove('scrolling');sp.style.removeProperty('--shift');sp.style.removeProperty('--dur');
    if(reduceMotion()||!narrow)return;
    const overflow=w-h;
    if(overflow>6){sp.style.setProperty('--shift',`-${Math.round(overflow+10)}px`);sp.style.setProperty('--dur',`${Math.min(11,Math.max(4.5,overflow/22)).toFixed(1)}s`);host.classList.add('scrolling')}
  });
}
function setupTicker(){
  const strip=document.querySelector('.vibe-strip');if(!strip)return;
  let track=strip.querySelector('.strip-track');
  if(!track){
    if(!(strip.scrollWidth>strip.clientWidth+8)||reduceMotion())return;
    track=document.createElement('div');track.className='strip-track';
    while(strip.firstChild)track.appendChild(strip.firstChild);
    strip.classList.add('ticker');strip.appendChild(track);
  }
  const sig=track.innerHTML;
  const old=strip.querySelector('.strip-clone');
  if(old&&old.dataset.sig===sig){strip.classList.toggle('short',strip.scrollWidth<=strip.clientWidth);return}
  if(old)old.remove();
  const clone=track.cloneNode(true);clone.classList.add('strip-clone');clone.setAttribute('aria-hidden','true');
  clone.dataset.sig=sig;
  clone.querySelectorAll('[id]').forEach(n=>n.removeAttribute('id'));
  track.after(clone);
  strip.classList.toggle('short',strip.scrollWidth<=strip.clientWidth);
}
function motionPass(){
  if(!reduceMotion()){
    document.querySelectorAll('#sections .section').forEach((el,i)=>{const key=state.view+'|'+el.id;if(!animatedSections.has(key)){animatedSections.add(key);riseIn(el,i)}});
    document.querySelectorAll('.station-card').forEach((el,i)=>{const id=el.dataset.cardId;if(!animatedCards.has(id)){animatedCards.add(id);flyIn(el,i)}});
  }
  setupTicker();
  applyScrollingText();
}
function toast(message) {const x=$('#toast');x.textContent=message;x.classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>x.classList.remove('visible'),3800)}
function imageFallback(root=document){root.querySelectorAll('img').forEach(img=>{if(!img.dataset.fallbackBound){img.dataset.fallbackBound='1';img.addEventListener('error',()=>{if(!img.dataset.usedFallback){img.dataset.usedFallback='1';img.src=img.hasAttribute('data-brand-logo')?'/assets/logo.svg':fallback}})}})}
function brand(){
 const s=site.settings;
 document.title=s.pageTitle || 'TamilAI.stream';
 document.documentElement.style.setProperty('--accent',s.accentColor||'#ff795f');
 document.documentElement.style.setProperty('--bg',s.backgroundColor||'#100d14');
 const root=document.documentElement.style;
 if(s.surfaceColor)root.setProperty('--surface',s.surfaceColor);
 if(s.cardColor)root.setProperty('--card',s.cardColor);
 if(s.textColor)root.setProperty('--text',s.textColor);
 if(s.mutedColor)root.setProperty('--muted',s.mutedColor);
 if(s.uiRadius!==undefined&&s.uiRadius!==null&&s.uiRadius!=='')root.setProperty('--radius',`${Number(s.uiRadius)}px`);
 $$('[data-brand-name]').forEach(x=>x.textContent=s.brandName||'TamilAI');
 $$('[data-brand-suffix]').forEach(x=>x.textContent=s.brandSuffix||'');
 $$('[data-brand-tagline]').forEach(x=>x.textContent=s.brandTagline||'');
 $$('[data-brand-logo]').forEach(x=>{const url=s.logoUrl||'/assets/logo.svg';if(x.getAttribute('src')!==url){x.dataset.usedFallback='';x.src=url}});
 $('#announcement').textContent=s.announcement||'';
 $$('[data-label]').forEach(x=>{const value=s[x.dataset.label];if(typeof value==='string')x.textContent=value});
 $('#search').placeholder=s.searchPlaceholder||'Search';
 $('#hero-eyebrow').textContent=s.heroEyebrow||'';
 $('#hero-title').textContent=s.heroTitle||'';
 $('#hero-description').textContent=s.heroDescription||'';
 $('#hero-button-text').textContent=s.heroButton||'Start listening';
 const heroUrl=s.heroImage||'/assets/hero.jpg';
 const heroImg=$('#hero-image');
 if(heroImg&&heroImg.getAttribute('src')!==heroUrl){heroImg.dataset.usedFallback='';heroImg.src=heroUrl}
 $('#footer-text').textContent=s.footerText||'';
 const social=$('#social-links');social.replaceChildren();
 for(const [label,url] of [[s.socialInstagramLabel||'Instagram',s.instagramUrl],[s.socialYoutubeLabel||'YouTube',s.youtubeUrl],[s.socialEmailLabel||'Email',s.contactEmail&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.contactEmail)?'mailto:'+s.contactEmail:'']]){if(url){const a=document.createElement('a');a.textContent=label;a.href=url;if(url.startsWith('https:')){a.target='_blank';a.rel='noopener noreferrer'}social.append(a)}}
 const pt=$('#plans-title');if(pt)pt.textContent=s.plansTitle||'Choose your plan';
 const psub=$('#plans-sub');if(psub)psub.textContent=s.plansSubtitle||'';
 // Older builds called this panel “Playback & settings”; the panel now holds
 // the whole account, so the legacy default is upgraded in place.
 const legacyTitle=(s.settingsTitle||'').trim()==='Playback & settings';
 const stl=$('#settings-title');if(stl)stl.textContent=legacyTitle?'Settings':(s.settingsTitle||'Settings');
 const legacySub=(s.settingsSubtitle||'').trim()==='Tune the player for your phone: save battery, save data, or keep everything sharp.';
 const sts=$('#settings-sub');if(sts)sts.textContent=(legacySub||!s.settingsSubtitle)?'Your account, your plan and your player — all in one place.':s.settingsSubtitle;
 const ssn=$('#settings-note');if(ssn)ssn.textContent=s.streamNote||ssn.textContent;
 const sst=$('#sheet-search-title');if(sst)sst.textContent=s.searchSheetTitle||'Find your sound';
 const ssq=$('#sheet-search');if(ssq)ssq.placeholder=s.searchPlaceholder||'Search';
 const ain=$('#ai-input');if(ain)ain.placeholder=s.assistantPlaceholder||'Type a song…';
  const ap=$('#auth-price');if(ap)ap.textContent=paySymbol()+(s.plan99Price??99);
 const asub=$('#auth-sub');if(asub&&!access.loggedIn)asub.textContent=s.accountSubtitle||'Sign in to keep listening without limits.';
 const meta=$('#meta-description');if(meta)meta.setAttribute('content',s.metaDescription||'Listen to Tamil FM radio and songs.');
 const theme=$('#theme-color');if(theme)theme.setAttribute('content',s.themeColor||s.backgroundColor||'#100d14');
 const fav=$('#favicon');if(fav&&(s.faviconUrl||s.logoUrl))fav.setAttribute('href',s.faviconUrl||s.logoUrl);
 imageFallback();
}
/* Only the cards that are actually on screen at first paint may load eagerly.
   The old rule was "index < 10 *per section*", which queued ~30 eager
   downloads before a single one of them could be seen — they all competed
   with each other and with the audio stream, so every thumbnail arrived late.
   `render()` resets the budget, so it always describes one paint. */
let imgEagerBudget=6;
function card(item,index=0){
 const fav=favorites.has(item.id),playing=state.currentId===item.id&&state.playing;
 const eagerRank=imgEagerBudget--;
 const eager=eagerRank>=0?'eager':'lazy';
 const priority=eagerRank>=0&&eagerRank<2?' fetchpriority="high"':'';
 const anim=`anim-${(index%6)+1}`;
 const saved=downloads.has(item.id);
 const dl=item.mediaType==='song'?`<button class="dl-btn ${saved?'is-saved':''}" data-download="${esc(item.id)}" aria-label="${saved?'Remove download':'Download'} ${esc(item.name)}" title="${esc(saved?(site.settings?.savedOfflineLabel||'Saved offline'):(site.settings?.downloadButtonLabel||'Download'))}">${saved?icon('check'):icon('download')}</button>`:'';
 return `<article class="station-card ${anim}" data-card-id="${esc(item.id)}"><div class="card-image"><img src="${esc(item.coverUrl||fallback)}" alt="" loading="${eager}" decoding="async"${priority}><span class="live-badge ${item.mediaType==='song'?'song':''}">${item.mediaType==='song'?'AUDIO':'RADIO'}</span>${dl}<button class="card-image-button" data-play="${esc(item.id)}" aria-label="${playing?'Pause':'Play'} ${esc(item.name)}"></button><span class="card-play">${icon(playing?'pause':'play')}</span></div><div class="card-text"><div class="card-copy"><p class="card-name" title="${esc(item.name)}"><span class="scroll-text">${esc(item.name)}</span></p><p class="card-subtitle" title="${esc(item.description||item.category)}"><span class="scroll-text">${esc(item.description||item.category)}</span></p></div><button class="fav-btn ${fav?'is-favorite':''}" data-favorite="${esc(item.id)}" aria-label="${fav?'Remove from':'Add to'} favourites: ${esc(item.name)}">${icon('heart')}</button></div></article>`;
}
function empty(title,detail){return `<div class="empty">${icon('disc')}<b>${esc(title)}</b><p>${esc(detail)}</p></div>`}
function sectionHead(config,action=''){
 return `<div class="section-head"><div><p class="section-eyebrow">${esc(config.eyebrow)}</p><h2>${esc(config.title)}</h2><p class="section-desc">${esc(config.subtitle)}</p></div>${action}</div>`;
}
function featuredSection(){
 const items=site.items.filter(x=>x.featured).sort((a,b)=>(a.featuredRank??100)-(b.featuredRank??100));
 if(!items.length)return '';
 const nav=`<div class="rail-actions"><button class="rail-arrow" data-rail="left" aria-label="Previous featured stations">${icon('arrow-left')}</button><button class="rail-arrow" data-rail="right" aria-label="Next featured stations">${icon('arrow-right')}</button></div>`;
 return `<section class="section" id="featured-section">${sectionHead(site.settings.featuredSection,nav)}<div class="featured-rail" id="featured-rail">${items.map((x,i)=>card(x,i)).join('')}</div></section>`;
}
function queryItems(){
 let all=site.items;
 if(state.view==='radio') all=all.filter(x=>x.mediaType==='radio');
 // Movie-collection songs appear only inside their movie — never in the
 // general Songs listing (backend marks them inSection + destination).
 if(state.view==='songs'&&!state.query) all=all.filter(x=>x.mediaType==='song'&&x.libraryCategory!=='movie'&&!String(x.publishDestination||'').startsWith('movie:'));
 else if(state.view==='songs') all=all.filter(x=>x.mediaType==='song');
 if(state.view==='favorites') all=all.filter(x=>favorites.has(x.id));
 if(state.view==='discover'&&!state.query) all=all.filter(x=>x.mediaType==='radio');
 if(state.category!=='All') all=all.filter(x=>state.category==='Devotional'?x.category.startsWith('Devotional'):x.category===state.category);
 const q=state.query.toLocaleLowerCase().trim();
 if(q) all=all.filter(x=>`${x.name} ${x.description} ${x.category}`.toLocaleLowerCase().includes(q));
 return all;
}
function radioSection(){
 const s=site.settings; let c={...s.radioSection};
 if(state.view==='songs'){c={...s.songsSection,title:s.songsSection.title,subtitle:s.songsSection.subtitle};}
 if(state.view==='favorites') c={eyebrow:s.favoritesEyebrow||'SAVED FOR LATER',title:(s.viewsFavoritesTitle||'Your favourites.').replace(/\.$/,''),subtitle:s.favoritesSubtitle||'All the sounds you love, in one place.'};
 if(state.query) c={eyebrow:s.searchEyebrow||'SEARCH THE COLLECTION',title:`${s.searchResultsTitle||'Results for'} “${state.query}”`,subtitle:s.searchSubtitle||'Find a station or recording to play.'};
 const items=(state.view==='discover'&&!state.query)?queryItems().filter(x=>!x.inSection):queryItems();
 const categorySource=site.items.filter(x=>state.view==='songs'?x.mediaType==='song':state.view==='radio'||(state.view==='discover'&&!state.query)?x.mediaType==='radio':true);
 const categories=['All',...new Set(categorySource.map(x=>x.category.startsWith('Devotional')?'Devotional':x.category))];
 const filters=state.view==='favorites'?'':`<div class="filter-bar">${categories.map(c=>`<button class="filter-pill ${state.category===c?'active':''}" role="tab" aria-selected="${state.category===c}" data-filter="${esc(c)}">${esc(c==='All'?(s.allSoundsLabel||'All sounds'):c)}</button>`).join('')}<span class="results-count">${items.length} ${items.length===1?'sound':'sounds'}</span></div>`;
 const body=items.length?items.slice(0,state.limit).map((x,i)=>card(x,i)).join(''):empty(state.view==='favorites'?(s.emptyFavoritesTitle||'No favourites yet'):(s.emptySearchTitle||'No sounds found'),state.view==='favorites'?(s.emptyFavoritesText||'Tap a heart on a station to save it here.'):(s.emptySearchText||'Try another search or category.'));
 const more=items.length>state.limit?`<div class="load-more"><button data-more>${esc(s.loadMoreLabel||'Show more stations')} &nbsp; ↓</button></div>`:'';
 return `<section class="section" id="radio-section">${sectionHead(c)}${filters}<div class="cards-grid">${body}</div>${more}</section>`;
}
function songsSection(){
 const songs=site.items.filter(x=>x.mediaType==='song'&&!x.inSection);
 if(!songs.length)return '';
 return `<section class="section" id="songs-section">${sectionHead(site.settings.songsSection,`<button class="section-action" data-view="songs">${esc(site.settings.viewAllLabel||'View all')} ${icon('arrow-right')}</button>`)}<div class="cards-grid">${songs.slice(0,6).map((x,i)=>card(x,i)).join('')}</div></section>`;
}
function freeBanner(){
  const s=site.settings||{};
  const note=s.freeModeNote||'Everything is free for members: the whole library, lyrics, no ads and no reminders.';
  return `<div class="ad-banner free-banner"><span class="free-tag">FREE</span><div><b>${esc(s.freeTitle||'Free member')}</b><p>${esc(note)}</p></div><div class="ad-actions"><button class="button-primary" type="button" data-open-login>Create a free account</button><a class="button-ghost" href="/login.html">Already a member?</a></div></div>`;
}
function lockedTeaser(){
 const plans2=plans.filter(p=>p.id!=='free');
 return `<section class="section locked-section"><div class="locked-card"><div class="locked-icon">🔒</div><div><h3>${access.lockedSongs} songs are locked</h3><p>You can see ${access.songLimit} of ${access.songTotal} songs on this plan. Upgrade to unlock the full library.</p></div><div class="locked-actions">${plans2.map(p=>`<button class="locked-plan" data-plan="${esc(p.id)}"><b>${esc(p.title)}</b><span>${money(p.price)}/mo</span></button>`).join('')}</div></div></section>`;
}
/* Rebuilding #sections throws away every <img> that is still downloading and
   re-queues all of them, which is why thumbnails looked half-loaded after a
   background→foreground switch. fetchSite() runs on boot, on every content
   sync tick and on every return to the tab — so before touching the DOM we
   check whether anything the user can actually see has changed. */
let lastRenderSignature=null;
function renderSignature(){
 try{
  return JSON.stringify({
   site:site,
   view:state.view,query:state.query,category:state.category,limit:state.limit,
   favorites:[...favorites],
   ads:!!access.ads,freeMode:!!access.freeMode,
   lockedSongs:access.lockedSongs,songLimit:access.songLimit,songTotal:access.songTotal,
   plans:plans,downloads:[...downloads.keys()]
  });
 }catch{return null}
}
function render(){
 const s=site.settings;
 if(!s.featuredSection)return;
 imgEagerBudget=6;
 const searching=!!state.query.trim();
 const showHero=state.view==='discover'&&!searching&&s.heroEnabled;
 $('#hero').hidden=!showHero;
 $('.vibe-strip').hidden=state.view!=='discover'||searching;
 const viewTitle=state.view==='downloads'?(s.downloadsTitle||'Offline downloads'):state.view==='radio'?(s.viewsRadioTitle||'All stations.'):state.view==='songs'?(s.viewsSongsTitle||'Your music.'):(s.viewsFavoritesTitle||'Your favourites.');
 const splitTitle=viewTitle.trim().split(' ');
 $('#page-title').innerHTML=state.view==='discover'?`${esc(s.welcomeTitle)} <span>${esc(s.welcomeAccent)}</span>`:`${esc(splitTitle.shift())} <span>${esc(splitTitle.join(' '))}</span>`;
 $$('[data-view]').forEach(x=>{if(x.classList.contains('side-link')||x.closest('.mobile-nav'))x.classList.toggle('active',x.dataset.view===state.view)});
 $('#favorites-count').textContent=favorites.size||'';
  let html='';
  if(state.view==='downloads') html=downloadsSection();
  /* Every FM section lives on the Radio page: the featured rail, the
     upcoming stations and the full station grid. Home keeps the songs and
     the editorial sections — no station cards are rendered there. */
  else if(state.view==='radio'){
    if(!searching&&s.featuredSection.visible){html+=featuredSection();html+=upcomingSection();}
    /* The station grid always renders here: this page is the home of every
       FM station, so it may not be switched off by the home layout toggle. */
    html+=radioSection();
  }
  else if(state.view!=='discover'||searching) html=radioSection();
  else {
    let songsShown=false;
    for(const id of s.sectionOrder||['featured','radio','songs']){
      if(id==='songs'&&s.songsSection.visible){html+=songsSection();songsShown=true;}
    }
    html+=customSections();
    if(songsShown) html+=directorsSection();
  }
  if(state.view==='discover'&&!searching&&s.moviesEnabled) html+=moviesSection();
  if(access.lockedSongs>0&&(state.view==='songs'||state.view==='discover')) html+=lockedTeaser();
  if(!html){
    html=(state.view==='discover'&&!searching)
      ? `<div class="empty">${icon('radio')}<b>Every live station is on Radio</b><p>All Tamil FM stations now live on the Radio page.</p><button type="button" class="primary-button" data-view="radio">Open Radio</button></div>`
      : empty('Nothing here yet','Add and publish content from the studio.');
  }
  $('#sections').innerHTML=html;
 if(access.ads)$('#sections').insertAdjacentHTML('afterbegin',adBanner());
 else if(access.freeMode&&!access.loggedIn)$('#sections').insertAdjacentHTML('afterbegin',freeBanner());
 imageFallback($('#sections')); updatePlayerUI(); motionPass();
 lastRenderSignature=renderSignature();
}
function setView(view,category='All'){
 state.view=view;state.category=category;state.limit=18;state.query='';memory.set('tamilai-view',view);render();window.scrollTo({top:0,behavior:'smooth'});
}
function toggleFavorite(id){
 if(favorites.has(id))favorites.delete(id);else favorites.add(id);
 memory.set('tamilai-favorites',[...favorites]);
 // render() rebuilds every card on the page, which made the heart tap feel
 // laggy. Repaint only the controls that can change.
 if(state.view==='favorites'){render();return}
 $$('[data-favorite]').forEach(b=>{
   const on=favorites.has(b.dataset.favorite);
   b.classList.toggle('is-favorite',on);
   const name=b.closest('.station-card')?.querySelector('.card-name')?.textContent||'this station';
   b.setAttribute('aria-label',on?`Remove from favourites: ${name}`:`Add to favourites: ${name}`);
 });
  $('#favorites-count').textContent=favorites.size||'';
  updatePlayerUI();
  // The DOM already shows the new heart; keep the signature in step so the
  // next content sync does not treat this as an unrelated change and rebuild.
  lastRenderSignature=renderSignature();
}
function fmt(t){if(!Number.isFinite(t)||t<0)return '0:00';const m=Math.floor(t/60),s=Math.floor(t%60);return `${m}:${String(s).padStart(2,'0')}`}
function current(){return site.items.find(x=>x.id===state.currentId)}
/* Bridge for the consent-gated listener analytics in listeners.js. It only
   forwards the id, title and type of whatever is already on screen - the
   tracker itself decides whether anything is sent at all. */
function notifyPlayback(type){
 try{
  const item=current();
  document.dispatchEvent(new CustomEvent('tamilai-playback',{detail:{
   type,id:(item&&item.id)||state.currentId||'',title:(item&&item.name)||'',
   mediaType:(item&&item.mediaType)||'',artist:(item&&(item.artist||item.composer||item.singer))||''
  }}));
 }catch(e){}
}
/* Lock-screen / Android Auto progress needs a live position; it was only
   written on track change, so the bar never moved. Throttled to 1/s. */
function syncPositionState(force=false){
 if(!('mediaSession'in navigator))return;
 const now=Date.now();
 if(!force&&now-lastPosSync<1000)return;
 lastPosSync=now;
 const item=current();
 if(!item||item.mediaType!=='song'||!Number.isFinite(audio.duration)||audio.duration<=0)return;
 try{navigator.mediaSession.setPositionState({duration:audio.duration,playbackRate:audio.playbackRate||1,position:Math.min(Math.max(0,audio.currentTime),audio.duration)})}catch{}
}
/* MediaSession is the only part of the player UI that still matters while the
   page is backgrounded — it is what Android renders on the lock screen and in
   the media notification. Everything else writes into a document nobody is
   painting. 'pause', 'playing' and 'waiting' fire exactly when the OS takes
   audio focus away, so doing full DOM work there is wasted CPU on a phone. */
function syncMediaSession(item,playing){
 const cover=item?.coverUrl||fallback;
 if(!('mediaSession'in navigator))return;
 try{navigator.mediaSession.playbackState=playing?'playing':'paused'}catch{}
 if(item&&lastMetaId!==item.id){
  lastMetaId=item.id;
  try{
   const art=new URL(cover,location.origin).href;
   navigator.mediaSession.metadata=new MediaMetadata({
     title:item.name,
     artist:`${site.settings.brandName||'TamilAI'}${site.settings.brandSuffix||'.stream'} · ${item.category||'Tamil music'}`,
     album:item.description||(item.mediaType==='song'?'TamilAI songs':'TamilAI live FM'),
     artwork:[{src:art,sizes:'512x512',type:'image/jpeg'}]
   });
  }catch{}
 }
 syncPositionState(true);
}
function updatePlayerUI(){
 const item=current(), playing=state.playing;
 if(document.hidden){syncMediaSession(item,playing);updateDocumentTitle();return}
 $('#player-play').disabled=!item;$('#player-favorite').disabled=!item;
 $('#player-title .scroll-text').textContent=item?.name||site.settings.playerIdleTitle||'Pick a station';
 $('#player-subtitle .scroll-text').textContent=item?(item.description||item.category):site.settings.playerIdleSubtitle||'Good music is waiting for you';
 $('#player-kicker').textContent=item?(item.mediaType==='song'?'NOW PLAYING · AUDIO':'NOW PLAYING · RADIO'):(site.settings.playerKickerIdle||'YOUR SOUNDTRACK');
 const cover=item?.coverUrl||fallback;
 if($('#player-cover').getAttribute('src')!==cover){$('#player-cover').dataset.usedFallback='';$('#player-cover').src=cover}
 $('#player-play-icon').setAttribute('href',`/assets/icons.svg#${playing?'pause':'play'}`);
 $('#player-play').setAttribute('aria-label',playing?'Pause':'Play');
 $('#player-favorite').classList.toggle('is-favorite',!!item&&favorites.has(item.id));
 $('#player-favorite').setAttribute('aria-label',item&&favorites.has(item.id)?'Remove from favourites':'Add current station to favourites');
 $('#shuffle').classList.toggle('active',state.shuffle);$('#repeat').classList.toggle('active',state.repeat);
 $('#shuffle').setAttribute('aria-pressed',String(state.shuffle));$('#repeat').setAttribute('aria-pressed',String(state.repeat));
  const sp=site.settings;
  /* Between the tap and the 500 ms badge the start is neither "PAUSED" nor
     "CONNECTING": it is still ready to go. Painting PAUSED (or a spinner) in
     that window showed a loading indicator when none was required yet. The
     same holds after a failed start - nothing is paused, nothing ever
     played, so offer READY again rather than a misleading PAUSED. */
  const idle=!playing&&!state.loading&&(isLoading()&&!userPaused||state.startFailed);
  const label=!item||idle?(sp.playerReadyLabel||'READY TO PLAY'):state.loading?(sp.playerConnectingLabel||'CONNECTING'):playing?(item.mediaType==='radio'?(sp.playerLiveLabel||'ON AIR'):(sp.playerPlayingLabel||'PLAYING')):(sp.playerPausedLabel||'PAUSED');
 $('#player-state').innerHTML=playing?'<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span> '+esc(label):`<span class="live-dot"></span> ${esc(label)}`;
 $('#player-state').classList.toggle('is-live',!!playing);
 const playerEl=$('.player');if(playerEl)playerEl.classList.toggle('playing',!!playing);
 document.body.classList.toggle('audio-live',!!playing);
 const seekable=!!item&&item.mediaType==='song'&&Number.isFinite(audio.duration)&&audio.duration>0;
 $('#seek').disabled=!seekable;$('#elapsed').textContent=seekable?fmt(audio.currentTime):'0:00';$('#duration').textContent=seekable?fmt(audio.duration):(item?.mediaType==='song'?'--:--':(site.settings.playerLiveTimeLabel||'LIVE'));
 if(seekable)$('#seek').value=Math.round(audio.currentTime/audio.duration*1000); else $('#seek').value=0;
 syncCards();
 syncFs();
 syncMediaSession(item,playing);
 updateDocumentTitle();
}
function startLoading(updateUi=true){
 clearTimeout(loadingTimer);clearTimeout(loadingUiTimer);
 loadingPending=true;
 // Playback is usually ready within a few hundred milliseconds, so the
 // 'Connecting...' badge is only surfaced when it genuinely takes longer.
 // Only repaint on the transition: 'waiting' can fire many times per stall.
 loadingUiTimer=setTimeout(()=>{if(loadingPending&&!state.playing&&!state.loading){state.loading=true;updatePlayerUI()}},500);
  loadingTimer=setTimeout(()=>{
    // Never tear the stream down while the page is hidden: the OS may have
    // paused us and the toast would be invisible anyway. Re-armed on return.
    if(document.hidden)return;
    if(!loadingPending||state.playing)return;
    loadingPending=false;state.loading=false;state.startFailed=true;
    audio.pause();if(hls){hls.destroy();hls=null}audio.removeAttribute('src');audio.load();updatePlayerUI();
    // Name the station: "this station" tells a listener nothing in a
    // catalogue of 300. 12 s is ~4x the slowest healthy start measured
    // (3.1 s to loadedmetadata on a cold third-party origin), and real
    // progress re-arms the clock (see the listeners below), so only a
    // stream that has genuinely stopped answering reaches this toast.
    const name=current()?.name;
    toast(name?`Couldn't start ${name} - the stream isn't responding. Try another one.`:'This stream is not responding. Try again or choose another.');
  },12000);
  if(updateUi)updatePlayerUI();
}
function stopLoading(){clearTimeout(loadingTimer);clearTimeout(loadingUiTimer);loadingPending=false;state.loading=false}
const isLoading=()=>loadingPending;
/* A stream that is still getting somewhere must not be declared dead: real
   progress milestones push the start watchdog out instead. Only while a
   start/stall is actually in flight, so normal playback is untouched. */
['loadedmetadata','canplay'].forEach(n=>audio.addEventListener(n,()=>{if(loadingPending)startLoading(false)}));
function loadHls(){
 if(window.Hls)return Promise.resolve(window.Hls);
 if(hlsPromise)return hlsPromise;
 hlsPromise=new Promise((resolve,reject)=>{const el=document.createElement('script');el.src='/assets/hls.min.js';el.onload=()=>resolve(window.Hls);el.onerror=()=>{hlsPromise=null;reject(new Error('HLS player failed to load'))};document.head.appendChild(el)});
 return hlsPromise;
}
/* A first tap on a station also pays for DNS + TCP + TLS against a host the
   page has never talked to. Measured cold, that handshake alone costs 0.5-2.5
   s before a single byte of audio arrives - it is the single biggest part of
   FM start-up latency. The catalogue spreads across 150+ distinct stream
   origins, so warming all of them would exhaust the socket pool; instead warm
   the origins of the stations actually on screen, as they scroll into view. */
const warmedOrigins=new Set([...document.querySelectorAll('link[rel="preconnect"]')].map(l=>{try{return new URL(l.href,location.href).origin}catch{return ''}}));
let preconnectsAdded=0;
const MAX_PRECONNECTS=20;
function preconnectOrigin(item,force){
  if(!item||!item.streamUrl)return;
  let origin='';try{origin=new URL(item.streamUrl,location.href).origin}catch{return}
  if(!origin||origin===location.origin||warmedOrigins.has(origin))return;
  /* Scroll-driven warming is capped so an idle page does not open dozens of
     sockets, but a tap on a specific card is never capped: that origin is
     about to be used whatever it costs. */
  if(!force&&preconnectsAdded>=MAX_PRECONNECTS)return;
  warmedOrigins.add(origin);preconnectsAdded++;
  const link=document.createElement('link');link.rel='preconnect';link.href=origin;
  document.head.appendChild(link);
}
function warmStreamOrigin(root){
  const scope=root||document;
  const seen=new Set();
  scope.querySelectorAll('.station-card').forEach(el=>{
    const id=el.dataset.cardId;
    if(!id||seen.has(id))return;
    seen.add(id);
    preconnectOrigin(site.items.find(x=>x.id===id));
  });
}
/* Cards are re-created on every render, so keep feeding new ones to the
   observer. Only the card roots are watched (childList) - flipping the
   data-warm marker cannot re-trigger it. */
function watchStreamOrigins(){
  if(!('IntersectionObserver'in window))return;
  const io=new IntersectionObserver(entries=>{
    entries.forEach(e=>{
      if(!e.isIntersecting)return;
      preconnectOrigin(site.items.find(x=>x.id===e.target.dataset.cardId));
    });
  },{rootMargin:'500px 0px'});
  const scan=()=>document.querySelectorAll('.station-card:not([data-warm])').forEach(el=>{
    el.dataset.warm='1';io.observe(el);
  });
  scan();
  const sections=$('#sections');
  if(sections)new MutationObserver(scan).observe(sections,{childList:true,subtree:true});
  /* Last-chance warm: hovering or touching a card starts the handshake
     ~100-500 ms before the click handler runs, which overlaps the DNS/TLS
     cost with the user's own reaction time. Forced, because this is exactly
     the station that is about to be played. */
  const warmFromEvent=e=>{
    const card=e.target&&e.target.closest&&e.target.closest('.station-card');
    if(card)preconnectOrigin(site.items.find(x=>x.id===card.dataset.cardId),true);
  };
  document.addEventListener('pointerover',warmFromEvent,{capture:true,passive:true});
  document.addEventListener('pointerdown',warmFromEvent,{capture:true,passive:true});
}
/* hls.js is about 600 KB. Downloading it on the first tap costs seconds of
   start delay, so it is warmed once the page is idle instead. */
function warmHls(){
 if(window.Hls||hlsPromise)return;
 if(audio.canPlayType('application/vnd.apple.mpegurl'))return;
 if(!site.items.some(x=>x.format==='hls'))return;
 const go=()=>{if(!window.Hls&&!hlsPromise)loadHls().catch(()=>{})};
 if('requestIdleCallback'in window)requestIdleCallback(go,{timeout:1500});else setTimeout(go,1200);
}
/* Chrome/Firefox differ on native HLS: Chrome answers "maybe" and really does
   play MPEG-TS playlists, Firefox answers "" and needs hls.js. Every place
   that decides which path to take - and every place that decides whether an
   hls.js handle is required to call the stream "alive" - must use this same
   test, otherwise a natively-playing station looks dead and gets rebuilt. */
function usesHlsJs(item){
  return !!item && item.format==='hls' && !audio.canPlayType('application/vnd.apple.mpegurl');
}
/* Tag R2 media with the persistent guest id so the server can hard-block the
   stream once the 90s limit is reached (members are exempt server-side). */
function guestMediaUrl(url){
  try{
    if(access.loggedIn||typeof url!=='string'||!url)return url;
    if(url.indexOf('/api/media/')===-1)return url;
    if(/[?&]vid=/.test(url))return url;
    return url+(url.indexOf('?')===-1?'?':'&')+'vid='+encodeURIComponent(guestAccessId());
  }catch{return url}
}
async function playItem(id,force=false,opts={}){
 const item=site.items.find(x=>x.id===id)||(downloads.has(id)?{id,name:downloads.get(id).name,mediaType:'song',category:'Saved offline',format:'direct',coverUrl:downloads.get(id).cover}:null);
 if(!item)return;
 if(guestGateLocked&&!access.loggedIn){guestShowMandatory();return}
 if(!force && id===state.currentId && !audio.paused){userPaused=true;audio.pause();return}
 const generation=++playGeneration;
 // Remember where this song was so a reload (network recovery, restart)
 // continues from the same second instead of jumping back to 0:00.
 if(id===state.currentId&&!audio.ended&&audio.currentTime>0)resumePosition=audio.currentTime;
 else if(!(resumeId===id&&resumePosition>0&&!audio.ended))resumePosition=0;
 resumeId=id;userPaused=false;
 stopLoading();
 const mediaUrl=guestMediaUrl(item.streamUrl);
 const sameSource=!force && id===state.currentId && !audio.ended && activeStreamUrl===mediaUrl;
 state.currentId=id;state.playing=false;state.startFailed=false;
 /* Source first, paint second. Everything below that touches the DOM
    (startLoading -> updatePlayerUI -> syncCards) used to run before
    audio.src was assigned, so the network request waited on a full
    card/title repaint. Doing it the other way round costs nothing and
    gives the connection the whole head start. */
 audio.pause();
 if(hls){hls.destroy();hls=null}
 if(!sameSource&&audio.getAttribute('src')){audio.removeAttribute('src');audio.load()}
 try {
   if(usesHlsJs(item)){
     /* Start the ~600 KB hls.js fetch now so it overlaps with the repaint
        below instead of sitting in front of the source assignment. */
     const hlsReady=loadHls();
     startLoading();
     const Hls=await hlsReady;if(generation!==playGeneration)return;
     if(!Hls||!Hls.isSupported())throw new Error('HLS is not supported on this browser.');
     const buf=prefs.data?12:30;
      hls=new Hls({enableWorker:true,lowLatencyMode:false,maxBufferLength:buf,backBufferLength:buf>15?15:5,maxMaxBufferLength:buf*2,startFragPrefetch:true});
     hls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal&&generation===playGeneration){stopLoading();state.playing=false;state.startFailed=true;updatePlayerUI();toast(`${item.name||'This stream'} is unavailable on your network right now.`);hls.destroy();hls=null}});
      hls.loadSource(mediaUrl);hls.attachMedia(audio);activeStreamUrl=mediaUrl;
    } else if(downloads.has(id)){
      if(!blobUrls.has(id)&&downloads.get(id).blob)blobUrls.set(id,URL.createObjectURL(downloads.get(id).blob));
      const local=blobUrls.get(id);
      if(local){audio.src=local;state.offlinePlayback=true;activeStreamUrl='blob:'+id}
      else {audio.src=mediaUrl;state.offlinePlayback=false;activeStreamUrl=mediaUrl;}
      startLoading();
    } else {audio.src=mediaUrl;state.offlinePlayback=false;activeStreamUrl=mediaUrl;startLoading();}
   if(resumePosition>0&&resumeId===id&&!sameSource){
     const target=resumePosition;
     const seekBack=()=>{audio.removeEventListener('loadedmetadata',seekBack);try{if(Number.isFinite(audio.duration)&&audio.duration>target+0.5)audio.currentTime=target}catch{}};
     if(audio.readyState>=1&&Number.isFinite(audio.duration)&&audio.duration>target+0.5){try{audio.currentTime=target}catch{}}
     else audio.addEventListener('loadedmetadata',seekBack);
   }
   /* The listener paused or left the app while this source was still being
      prepared: it must not start without an explicit Play press. */
   if(userPaused){stopLoading();state.playing=false;updatePlayerUI();return}
   await audio.play();
  } catch(err){
    if(generation!==playGeneration)return;
    stopLoading();state.playing=false;
    /* Paused on purpose (or while backgrounded): this is not a failure, it
       is the state the listener asked for. Stay quiet and paused. */
    if(userPaused){state.startFailed=false;updatePlayerUI();return}
    state.startFailed=true;updatePlayerUI();
   const name=item.name||'This stream';
   toast(err&&err.name==='NotAllowedError'
     ?`Tap the play button to start ${name}.`
     :`${name} couldn't start. Try again or choose another one.`);
 }
}
/* Play/pause toggle that resumes at the paused position instead of reloading
   the source (playItem() always restarts from 0:00). */
function togglePlay(){
  const item=current();
  if(!item){openFs();return}
  if(guestGateLocked&&!access.loggedIn){guestShowMandatory();return}
  if(!audio.paused&&!audio.ended){userPaused=true;audio.pause();return}
  if(!audio.ended&&(audio.currentSrc||audio.src)){
    userPaused=false;const playing=audio.play();
    if(playing&&typeof playing.catch==='function')playing.catch(()=>playItem(state.currentId,true));
    return;
  }
  playItem(state.currentId,true);
}
function nextTrack(direction=1){
 if(state.movieQueue&&direction===1){
   const {ids,i}=state.movieQueue;
   if(ids.length>1){state.movieQueue.i=(i+1)%ids.length;playItem(ids[state.movieQueue.i],true);return}
 }
 let list=(state.view==='favorites'?queryItems():site.items).filter(x=>x.streamUrl);
 if(!list.length)return;
 const playingNow=current();
 if(playingNow&&playingNow.mediaType==='song'&&direction===1){
   const songsOnly=list.filter(x=>x.mediaType==='song');
   if(songsOnly.length>1)list=songsOnly;
 }
 let index=list.findIndex(x=>x.id===state.currentId);
 if(state.shuffle&&list.length>1){let target=index;while(target===index)target=Math.floor(Math.random()*list.length);index=target}
 else index=(index+direction+list.length)%list.length;
 playItem(list[index].id,true);
}
audio.addEventListener('playing',()=>{notifyPlayback('playing');stopLoading();state.playing=true;state.startFailed=false;updatePlayerUI();saveNowPlaying()});
audio.addEventListener('pause',()=>{notifyPlayback('pause');if(!loadingPending)interrupted=false;state.playing=false;updatePlayerUI();saveNowPlaying()});
audio.addEventListener('waiting',()=>{if(state.currentId)startLoading(false)});
audio.addEventListener('timeupdate',()=>{
 const yes=current()?.mediaType==='song'&&Number.isFinite(audio.duration)&&audio.duration>0;
 if(yes)syncPositionState();
 if(document.hidden)return;
 if(yes){$('#elapsed').textContent=fmt(audio.currentTime);$('#seek').value=Math.round(audio.currentTime/audio.duration*1000)}
 syncFsProgress()})
audio.addEventListener('loadedmetadata',updatePlayerUI);
let resizeTimer;addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{applyScrollingText();setupTicker()},160)});
addEventListener('orientationchange',()=>setTimeout(()=>{applyScrollingText();setupTicker()},260));
audio.addEventListener('error',()=>{
 if(!(state.currentId&&audio.currentSrc))return;
 stopLoading();state.playing=false;state.startFailed=true;updatePlayerUI();
 const name=current()?.name||'This stream';
 const code=audio.error?audio.error.code:0;
 toast(code===2?`${name} lost its connection. Try again in a moment.`
      :code===4?`${name} isn't responding - the stream may be offline.`
      :`${name} couldn't be played. Try another one.`);
});
audio.addEventListener('ended',()=>{notifyPlayback('ended');stopLoading();state.playing=false;if(state.repeat)playItem(state.currentId,true);else if(current()?.mediaType==='song'&&autoplayOn())nextTrack(1);else updatePlayerUI()});
$('#player-play').addEventListener('click',togglePlay);
$('#hero-play').addEventListener('click',()=>{const first=site.items.filter(x=>x.featured).sort((a,b)=>(a.featuredRank??100)-(b.featuredRank??100))[0]||site.items[0];if(first)playItem(first.id);else toast('No stations have been published yet.')});
$('#previous').addEventListener('click',()=>nextTrack(-1));$('#next').addEventListener('click',()=>nextTrack(1));
$('#shuffle').addEventListener('click',()=>{state.shuffle=!state.shuffle;updatePlayerUI();toast(`Shuffle ${state.shuffle?'on':'off'}`)});
$('#repeat').addEventListener('click',()=>{state.repeat=!state.repeat;updatePlayerUI();toast(`Repeat ${state.repeat?'on':'off'}`)});
$('#player-favorite').addEventListener('click',()=>{if(current())toggleFavorite(state.currentId)});
$('#seek').addEventListener('input',e=>{if(Number.isFinite(audio.duration))audio.currentTime=audio.duration*Number(e.target.value)/1000});
const savedVolume=memory.get('tamilai-volume',.8);audio.volume=typeof savedVolume==='number'?Math.min(1,Math.max(0,savedVolume)):.8;$('#volume').value=audio.volume;
function volumeUI(){$('#volume-icon').setAttribute('href',`/assets/icons.svg#${audio.muted||audio.volume===0?'mute':'volume'}`);$('#mute').setAttribute('aria-label',audio.muted?'Unmute':'Mute')}
$('#volume').addEventListener('input',e=>{audio.volume=Number(e.target.value);audio.muted=false;memory.set('tamilai-volume',audio.volume);volumeUI()});
$('#mute').addEventListener('click',()=>{audio.muted=!audio.muted;volumeUI()});
let searchTimer;
$('#search').addEventListener('input',e=>{clearTimeout(searchTimer);const q=e.target.value;searchTimer=setTimeout(()=>{state.query=q;state.category='All';state.limit=18;render()},100)});
document.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();$('#search').focus()}if(e.code==='Space'&&!/INPUT|TEXTAREA|SELECT|BUTTON/.test(document.activeElement.tagName)&&current()){e.preventDefault();togglePlay()}});
document.addEventListener('click',e=>{
 const view=e.target.closest('[data-view]');if(view){setView(view.dataset.view);closeMobileDrawer();return}
 const scrim=e.target.closest('.mobile-drawer-scrim');if(scrim){closeMobileDrawer();return}
 const drawer=e.target.closest('#mobile-drawer');if(drawer&&!e.target.closest('[data-view]')&&!e.target.closest('[data-open-plans]'))closeMobileDrawer();
 const mood=e.target.closest('[data-mood]');if(mood){setView('radio',mood.dataset.mood);return}
 const play=e.target.closest('[data-play]');if(play){const id=play.dataset.play;if(id===state.currentId&&current())togglePlay();else playItem(id);return}
 const fav=e.target.closest('[data-favorite]');if(fav){toggleFavorite(fav.dataset.favorite);return}
 const filter=e.target.closest('[data-filter]');if(filter){state.category=filter.dataset.filter;state.limit=18;render();return}
 const more=e.target.closest('[data-more]');if(more){state.limit+=18;render();return}
 const rail=e.target.closest('[data-rail]');if(rail){$('#featured-rail')?.scrollBy({left:(rail.dataset.rail==='left'?-1:1)*$('#featured-rail').clientWidth*.8,behavior:'smooth'})}
});
if('mediaSession'in navigator){for(const [action,fn] of Object.entries({play:()=>current()&&togglePlay(),pause:()=>{userPaused=true;audio.pause()},previoustrack:()=>nextTrack(-1),nexttrack:()=>nextTrack(1),
 seekbackward:d=>{if(Number.isFinite(audio.duration))audio.currentTime=Math.max(0,audio.currentTime-(d.seekOffset||10))},
 seekforward:d=>{if(Number.isFinite(audio.duration))audio.currentTime=Math.min(audio.duration,audio.currentTime+(d.seekOffset||10))},
 seekto:d=>{if(Number.isFinite(audio.duration)&&d.seekTime!=null)audio.currentTime=Math.min(audio.duration,d.seekTime)},
 stop:()=>{userPaused=true;audio.pause()}})){try{navigator.mediaSession.setActionHandler(action,fn)}catch{}}}
async function fetchSite(isUpdate=false){
 try{
  const data=globalThis.AttachedSiteData?.buildSite();
  if(!data)throw new Error('The local content adapter is unavailable.');
  const old=current();site=data;itemNameMap=null;applyAccess(data);const newer=current();
  if(old&&(!newer||old.streamUrl!==newer.streamUrl)){++playGeneration;audio.pause();if(hls){hls.destroy();hls=null}audio.removeAttribute('src');audio.load();state.currentId=null;stopLoading();toast('This station was updated. Choose it again to listen.')}
  // A no-op refresh must not touch the DOM: re-setting #sections would abort
  // every thumbnail that is still in flight.
  if(isUpdate&&renderSignature()===lastRenderSignature)return;
  brand();render();
 }catch(error){console.error('[TamilAI site] Could not load published content.',error);if(!isUpdate)$('#sections').innerHTML=empty('Could not load the collection','Check your connection and refresh.');}
}

/* ------------------------------------------------------------------
   Accounts, plans, ads, preview gate and the full screen player
   ------------------------------------------------------------------ */
function applyAccess(data){
  Object.assign(access, data.access||{});
  plans = Array.isArray(data.plans)?data.plans:[];
  // Sync with Auth state so admin/logged-in status reflects on the main site.
  // Without this, access.loggedIn stays false even when Auth says the user
  // (especially admin) is authenticated, causing the account chip to show "Sign in".
  try {
    if (typeof Auth !== 'undefined') {
      if (isAdminAccount()) {
        access.admin = true;
        access.loggedIn = true;
        access.lyrics = true; // Admin gets full, unlimited lyrics access without subscription
        access.role = 'admin';
        // Read admin user info directly from adminSession to avoid Auth.currentUser()
        // side effects (clearAll on expired sessions)
        let adminUser = { name: 'Admin', email: '', avatarUrl: '' };
        try {
          const s = JSON.parse(localStorage.getItem('adminSession') || 'null');
          if (s) {
            adminUser = {
              name: s.displayName || s.name || 'Admin',
              email: s.email || s.username || '',
              avatarUrl: s.photoURL || ''
            };
          }
        } catch (e) { /* ignore */ }
        access.user = adminUser;
        // Admin gets full permissions
        access.perms = { plans: true, account: true, lyrics: true, fs: true };
        access.ads = false;
        access.fast = true;
        access.freeMode = false;
        access.lyrics = true;
        // A cached plan is applied instantly only when a verifiable local
        // session exists; confirmAdminPlan() then makes the backend agree.
        if(adminToken()){
          const savedAdminPlan=localStorage.getItem(ADMIN_PLAN_KEY);
          const adminPlan=plans.find(plan=>plan.id===savedAdminPlan);
          if(adminPlan){
            access.plan=adminPlan.id;
            access.planTitle=adminPlan.title;
            access.expiresAt=null;
          }
        }
        confirmAdminPlan();
      } else if (Auth.isAuthenticated()) {
        const u = Auth.currentUser() || {};
        if (!u.isGuest) {
          access.loggedIn = true;
          access.role = u.role || 'member';
          access.user = {
            name: u.name || u.displayName || 'User',
            email: u.email || '',
            avatarUrl: u.photoURL || u.avatarUrl || ''
          };
        }
      }
    }
  } catch (e) { /* ignore */ }
  if(!access.perms) access.perms={};
  unlockAdminAccess();
  updateAccountChip();
  paintAvatar();
  renderPlanGrid();
  renderFsPlans();
  scheduleNag();
  updateFsPlanBadge();
  updateFsLyrics();
  applyPermissions();
  checkStudio();
  paintSettingsAccount();
}
function money(n){return `${paySymbol()}${n}`}
function isAdminAccount(){
  if(access.admin===true||window.Auth?.isAdmin?.()===true||window.AccessControl?.isAdmin?.()===true)return true;
  // The Studio signs in with an adminSession that only carries email +
  // expiry (no signed API token), so an unexpired Studio/admin session is
  // enough to recognise the admin account here. This only unlocks website
  // content: the admin panel and the admin API still require the verified
  // token checked by Auth.isAdmin() / getAdminToken().
  try{
    const s=JSON.parse(localStorage.getItem('adminSession')||'null');
    if(s&&s.expiry&&s.expiry>Date.now()&&(s.email||s.username||s.verified===true))return true;
  }catch{}
  // A regular sign-in with the Studio admin email is flagged by login.js.
  try{
    const user=JSON.parse(localStorage.getItem('tamilAIStream_user')||'null');
    if(!user)return false;
    return user.isAdmin===true||user.siteAdmin===true||String(user.role||'').trim().toLowerCase()==='admin';
  }catch{return false}
}
/* An Admin account never needs a subscription: the Studio session alone
   unlocks lyrics and every gated control, with no payment involved. */
function unlockAdminAccess(){
  if(!isAdminAccount())return false;
  access.admin=true;
  access.loggedIn=true;
  access.role='admin';
  access.lyrics=true;
  access.ads=false;
  access.fast=true;
  access.freeMode=false;
  access.perms={...(access.perms||{}),plans:true,account:true,lyrics:true,fs:true,downloads:true,favourites:true,assistant:true,fullplayer:true,help:true};
  if(!access.user){
    try{
      const a=JSON.parse(localStorage.getItem('adminSession')||'null');
      if(a)access.user={name:a.displayName||a.name||'Admin',email:a.email||a.username||'',avatarUrl:a.photoURL||''};
    }catch{}
    if(!access.user){
      try{
        const u=JSON.parse(localStorage.getItem('tamilAIStream_user')||'null');
        if(u)access.user={name:u.name||u.displayName||'Admin',email:u.email||'',avatarUrl:u.photoURL||u.avatarUrl||''};
      }catch{}
    }
    if(!access.user)access.user={name:'Admin',email:'',avatarUrl:''};
  }
  return true;
}
function updateAccountChip(){
  const chip=$('#account-name');if(!chip)return;
  const btn=$('#account-open');
  const av=$('#account-avatar'),fb=$('#account-avatar-fallback');
  if(!access.loggedIn){if(av)av.hidden=true;if(fb)fb.hidden=true;btn.classList.remove('has-avatar')}
  if(access.loggedIn&&access.user){
    const first=String(access.user.name||'You').split(' ')[0];
    chip.textContent=access.plan==='free'?`${first} · Free`:`${first} · ${money(access.plan)}`;
    btn.classList.add('is-signed');
    btn.setAttribute('aria-label',`Account: ${access.user.name}, ${access.plan==='free'?'free plan':money(access.plan)+' plan'}`);
  }else{
    chip.textContent='Sign in';btn.classList.remove('is-signed');
    btn.setAttribute('aria-label','Sign in to your account');
  }
}
/* ---------- login / register ---------- */
function setAuthMode(mode){
  authMode=mode;
  document.querySelectorAll('[data-auth-tab]').forEach(t=>t.classList.toggle('active',t.dataset.authTab===mode));
  $('#auth-name-field').hidden=mode!=='register';
  $('#auth-title').textContent=mode==='register'?'Create your account':'Welcome PH'.replace('PH','back');
  $('#auth-sub').textContent=mode==='register'?'Unlimited listening starts with an account.':'Sign in to keep listening without the 30-second limit.';
  $('#auth-submit').textContent=mode==='register'?'Create account':'Sign in';
  $('#auth-password').setAttribute('autocomplete',mode==='register'?'new-password':'current-password');
  noAuthError();
}
function authError(msg){const el=$('#auth-error');el.textContent=msg;el.hidden=false}
function noAuthError(){const el=$('#auth-error');el.textContent='';el.hidden=true}
function openLogin(mode='login'){
  const redirect=`${location.pathname}${location.search}${location.hash}`;
  location.assign(`/login.html?redirect=${encodeURIComponent(redirect)}`);
}
async function submitAuth(event){
  event.preventDefault();noAuthError();
  const btn=$('#auth-submit');const original=btn.textContent;btn.disabled=true;btn.textContent='Please wait…';
  try{
    const payload={email:$('#auth-email').value.trim(),password:$('#auth-password').value};
    if(authMode==='register')payload.name=$('#auth-name').value.trim();
    const r=await fetch('/api/user/'+(authMode==='register'?'register':'login'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(data.error||'Could not sign in.');
    userCsrf=data.csrf||'';guestGateLocked=false;listenedSeconds=0;
    /* Successful login removes the guest restriction (server-side too) and
       continues the gate-paused song from where it stopped. */
    trackGuestAccess('login');guestLoginSynced=true;guestResumeAfterLogin();
    $('#login-dialog').close();$('#auth-password').value='';
    await fetchSite();
    toast(authMode==='register'?'Account created. Welcome to TamilAI!':'Signed in. Enjoy unlimited listening.');
    if(access.role==='free')setTimeout(showNag,2200);
  }catch(err){authError(err.message)}
  finally{btn.disabled=false;btn.textContent=original}
}
/* ---------- plans ---------- */
function renderPlanGrid(){
  const grid=$('#plan-grid');if(!grid)return;
  const admin=isAdminAccount();
  const paid=plans.filter(p=>p.id!=='free');
  grid.innerHTML=paid.map(p=>{
    const current=access.plan===p.id;
    return `<article class="plan-card ${p.id==='499'?'is-popular':''} ${current?'is-current':''}">
      ${p.id==='499'?'<span class="plan-flag">BEST VALUE</span>':''}
      <h3>${esc(p.title)}</h3>
      <p class="plan-price">${esc(paySymbol())}${esc(p.price)}<small>/month</small></p>
      <p class="plan-tag">${esc(p.tagline||'')}</p>
      <ul class="plan-features">${(p.features||[]).map(f=>`<li>${esc(f)}</li>`).join('')}</ul>
      <button class="button-primary plan-cta ${admin?'is-admin-activate':''}" data-plan="${esc(p.id)}" ${admin?'':(current?'disabled':(access.loggedIn?(paypalReady()?'Subscribe with PayPal':'Subscribe now'):'Sign in to subscribe'))}>${admin?'Activate':current?'Current plan':(access.loggedIn?(paypalReady()?'Subscribe with PayPal':'Subscribe now'):'Sign in to subscribe')}</button>
    </article>`;
  }).join('');
  const note=$('#billing-note');
  if(note)note.innerHTML=admin?'Admin access is unlimited. Selecting a plan updates the Admin account immediately without payment.':access.loggedIn?`Signed in as <b>${esc(access.user?.email||'')}</b> · ${access.plan==='free'?'Free plan':`${esc(access.planTitle)} plan`}${access.expiresAt?` · renews ${esc(new Date(access.expiresAt).toLocaleDateString())}`:''} · <button type="button" class="link-button" data-open-settings>Manage account</button><br><small>Every payment goes through the secure checkout: billing details, UPI QR or card, then a one-time code. Nothing activates until that code is verified.</small>`:(paypalReady()?'Sign in to subscribe with PayPal — you can cancel any time from your account.':'Sign in to subscribe. Plans are activated only after billing details, payment and a one-time code.');
}
function openPlans(){
  renderPlanGrid();
  if(!$('#plans-dialog').open)$('#plans-dialog').showModal();
}
// A plan is never granted by a tap: the card opens the secure checkout
// (billing details → UPI QR or card → one-time code → verified activation).
// The admin shortcut is the one exception, and the server decides it below.
async function subscribe(planId){
  if(isAdminAccount()&&await activateAdminPlan(planId))return;
  if(!access.loggedIn){openLogin();toast('Sign in first, then choose a plan.');return}
  if(paypalReady()){paypalSubscribe(planId);return}
  startCheckout(planId);
}
/* The signed admin session token issued by /api/admin/verify-code. Its
   presence is only a local hint — the server re-verifies the signature. */
function adminToken(){
  try{
    const s=JSON.parse(localStorage.getItem('adminSession')||'null');
    if(s&&s.verified&&s.token&&s.expiry&&s.expiry>Date.now())return s.token;
  }catch{}
  return '';
}
/* Headers for /api/user/*: the worker rejects X-User-Id on its own, so the
   declared id always travels together with the server-issued session token
   that proves ownership of that id. */
function userHeaders(extra){
  const h=Object.assign({},extra||{});
  try{
    const u=JSON.parse(localStorage.getItem('tamilAIStream_user')||'null');
    const id=u&&(u.uid||u.email);
    if(id)h['X-User-Id']=id;
  }catch{}
  try{const t=localStorage.getItem('tamilAIStream_session_token');if(t)h['Authorization']='Bearer '+t;}catch{}
  return h;
}
function applyAdminPlan(planId){
  const plan=plans.find(item=>item.id===String(planId));
  if(!plan)return false;
  try{localStorage.setItem(ADMIN_PLAN_KEY,plan.id)}catch{}
  access.admin=true;
  access.loggedIn=true;
  access.role='admin';
  access.plan=plan.id;
  access.planTitle=plan.title;
  access.expiresAt=null;
  access.ads=false;
  access.fast=true;
  access.lyrics=true;
  access.freeMode=false;
  access.perms={plans:true,account:true,lyrics:true,fs:true};
  renderPlanGrid();
  renderFsPlans();
  updateAccountChip();
  updateFsPlanBadge();
  updateFsLyrics();
  applyPermissions();
  paintSettingsAccount();
  paintSettingsPlan();
  return true;
}
function clearAdminPlan(){
  try{localStorage.removeItem(ADMIN_PLAN_KEY)}catch{}
  if(access.plan==='free')return;
  access.plan='free';
  access.planTitle='Free';
  access.expiresAt=null;
  renderPlanGrid();
  renderFsPlans();
  updateAccountChip();
  updateFsPlanBadge();
  paintSettingsAccount();
  paintSettingsPlan();
}
/* Asks the backend which plan this admin session actually holds. The server
   is the source of truth, so a plan written straight into localStorage never
   survives a reload unless /api/admin/subscription confirms it. */
async function confirmAdminPlan(){
  const token=adminToken();
  const localPlan=(()=>{try{return localStorage.getItem(ADMIN_PLAN_KEY)}catch{return null}})();
  if(!token){
    if(localPlan)clearAdminPlan();
    return;
  }
  let res;
  try{
    const r=await fetch('/api/admin/subscription',{headers:{'Authorization':'Bearer '+token},cache:'no-store'});
    if(!r.ok)return;
    res=await r.json();
  }catch{return}
  if(!res||res.admin!==true){
    if(localPlan)clearAdminPlan();
    return;
  }
  let planId=res.planId?String(res.planId):null;
  if(!planId&&localPlan){
    // Adopt an activation made before the server kept this record.
    try{
      const r=await fetch('/api/admin/subscription/activate',{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
        body:JSON.stringify({planId:localPlan}),
        cache:'no-store'
      });
      if(r.ok){
        const data=await r.json().catch(()=>({}));
        planId=data.planId?String(data.planId):null;
      }
    }catch{}
  }
  if(planId)applyAdminPlan(planId);
  else if(localPlan)clearAdminPlan();
}
/* Grants the plan only after the server says yes. Returns true when the plan
   was activated, false otherwise — callers fall through to the regular
   payment flow on false, so only a verified Admin skips checkout. */
async function activateAdminPlan(planId){
  const plan=plans.find(item=>item.id===String(planId));
  if(!plan){toast('That plan is unavailable. Refresh and try again.');return false}
  const token=adminToken();
  // Not a signed-in Admin: no toast, just let the normal flow take over.
  if(!token)return false;
  let data;
  try{
    const r=await fetch('/api/admin/subscription/activate',{
      method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body:JSON.stringify({planId:plan.id}),
      cache:'no-store'
    });
    data=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(data.error||'The server refused this activation.');
  }catch(err){
    toast(err.message||'Activation failed. No plan was granted.');
    return false;
  }
  if(!applyAdminPlan(data.planId||plan.id))return false;
  if($('#plans-dialog').open)$('#plans-dialog').close();
  toast(`Plan ${money(plan.price)} activated for Admin with unlimited access.`);
  return true;
}
async function signOut(){
  try{await fetch('/api/user/logout',{method:'POST',headers:{'X-CSRF-Token':userCsrf},cache:'no-store'})}catch{}
  userCsrf='';guestGateLocked=false;listenedSeconds=0;
  /* Logout starts a brand-new guest session: rotate the guest-access id so
     the previous account's converted record can never carry over. */
  rotateGuestAccessId();
  /* The gate never resumes a song for a signed-out listener. */
  clearGateResume();gatePausedItemId=null;
  /* The Auth session has to end too. Without this the account chip, the plan
     gates and the listener analytics all kept reporting the previous member
     after the visitor had already pressed Sign out. */
  try{if(window.Auth&&typeof Auth.clearAll==='function')await Auth.clearAll()}catch{}
  if($('#plans-dialog').open)$('#plans-dialog').close();
  await fetchSite();toast('Signed out. You are back on the 30-second preview.');
}
/* ---------- subscription reminders ---------- */
function showNag(){
  if(!access.loggedIn||access.role!=='free'||document.hidden)return;
  const nag=$('#nag');if(!nag)return;
  $('#nag-title').textContent=`Upgrade for unlimited listening`;
  $('#nag-text').textContent=`${access.user?.name?access.user.name+', ':''}you are on the free preview${access.lockedSongs?` · ${access.lockedSongs} songs locked`:''}. Plans from ${money(site.settings?.plan99Price||99)}/month.`;
  nag.hidden=false;nag.classList.add('visible');
  clearTimeout(nagHideId);nagHideId=setTimeout(hideNag,7000);
}
function hideNag(){const nag=$('#nag');if(!nag)return;nag.classList.remove('visible');setTimeout(()=>{nag.hidden=true},260)}
function scheduleNag(){
  clearInterval(nagTimerId);nagTimerId=null;
  const secs=Number(access.nagSeconds)||0;
  if(!access.loggedIn||access.role!=='free'||secs<=0){hideNag();return}
  const wait=Math.max(5,secs);
  nagTimerId=setInterval(showNag,wait*1000);
}
/* ---------- sponsored slots ---------- */
function adBanner(){
  const s=site.settings||{};
  return `<aside class="ad-banner" aria-label="Sponsored"><span class="ad-badge">${esc(s.adLabel||'SPONSORED')}</span><div class="ad-banner-copy"><b>${esc(s.adTitle||'Your brand, in every ear')}</b><p>${esc(s.adText||'')}</p></div><div class="ad-banner-actions">${s.adUrl?`<a class="button-ghost" href="${esc(s.adUrl)}" target="_blank" rel="noopener noreferrer">${esc(s.adCta||'Learn more')}</a>`:`<button class="button-ghost" data-open-plans>${esc(s.adCta||'Advertise with us')}</button>`}<button class="link-button" data-open-plans">Remove ads · ${money(site.settings?.plan499Price||499)}</button></div></aside>`;
}
function showAdBreak(){
  if(adRunning||!access.ads||access.fast)return;
  const el=$('#ad-overlay');if(!el)return;
  adRunning=true;pendingAdBreak=false;adResumeOnEnd=!userPaused;
  audio.pause();
  const s=site.settings||{},label=$('#ad-label');
  if(label)label.textContent=s.adLabel||'SPONSORED';
  $('#ad-title').textContent=s.adTitle||'Your brand, in every ear';
  $('#ad-text').textContent=s.adText||'';
  const cta=$('#ad-cta');cta.textContent=s.adCta||'Advertise with us';
  if(s.adUrl){cta.href=s.adUrl;cta.target='_blank';cta.rel='noopener noreferrer'}else{cta.href='/login.html'}
  let left=Math.max(3,Number(s.adLengthSeconds)||10);
  adEndsAt=Date.now()+left*1000;
  $('#ad-timer').textContent=left;
  el.hidden=false;requestAnimationFrame(()=>el.classList.add('visible'));
  clearInterval(adTimerId);
  adTimerId=setInterval(()=>{
    // Wall-clock countdown: background timer throttling must not stretch the
    // ad (and keep the music paused) for minutes after the screen locks.
    left=Math.max(0,Math.ceil((adEndsAt-Date.now())/1000));
    $('#ad-timer').textContent=left;
    if(left<=0)endAdBreak(adResumeOnEnd);
  },1000);
  $('#ad-skip').onclick=()=>endAdBreak(adResumeOnEnd);
}
function endAdBreak(resume){
  clearInterval(adTimerId);adTimerId=null;adEndsAt=0;
  const el=$('#ad-overlay');if(!el)return;
  el.classList.remove('visible');setTimeout(()=>{el.hidden=true},220);
  adRunning=false;adSeconds=0;
  if(!resume||userPaused||!state.currentId)return;
  // The source was only paused for the ad: resume it instead of reloading,
  // which restarted the stream from scratch and caused an audible stutter.
  if(!audio.ended&&(audio.currentSrc||audio.src)){
    const p=audio.play();
    if(p&&typeof p.catch==='function')p.catch(()=>playItem(state.currentId,true,{resume:true}));
    return;
  }
  playItem(state.currentId,true,{resume:true});
}
/* ---------- listening clock: guest limit (server) + ad breaks ---------- */
setInterval(()=>{
  if(audio.paused||audio.ended||adRunning)return;
  const s=site.settings||{};
  if(!access.loggedIn){
    // Cumulative guest listening, reported to the server every 5s. The
    // server owns the stage: popup at 30s, again at 60s, mandatory at 90s.
    listenedSeconds++;
    guestReportedMs+=1000;
    if(guestReportedMs>=5000){
      const pending=guestReportedMs;guestReportedMs=0;
      trackGuestAccess('progress',pending).then(d=>{
        if(!d||access.loggedIn)return;
        if(d.blocked&&!d.converted){guestLastShownStage=3;guestShowMandatory();return}
        const stage=d.stage||0;
        if(stage>guestLastShownStage&&!guestGateBusy){
          // Latch the stage synchronously: the gate below re-reads it to decide
          // between the dismissible popup (30s/60s) and the mandatory screen (90s).
          guestLastShownStage=Math.max(guestLastShownStage,Math.min(3,stage));
          // Navigating while backgrounded kills playback with no explanation;
          // hand over to the sign-in step when they come back.
          if(document.hidden){pendingGate=true;guestGateLocked=true}
          else guestGateReached();
        }
      });
    }
    // Local mirror of the 30s boundaries (covers slow networks): the server
    // record is re-checked by guestGateReached() before any popup shows.
    // Only armed once the server state has been seeded, so the first tick
    // after a refresh can never fire a popup the guest already answered.
    const localStage=Math.floor(listenedSeconds/30);
    if(guestSeeded&&localStage>guestLastShownStage&&!guestGateBusy){
      // Advance synchronously: while paused at this exact boundary the tick
      // must never re-fire the gate on the next second.
      guestLastShownStage=Math.min(3,localStage);
      if(document.hidden){pendingGate=true;guestGateLocked=true}
      else guestGateReached();
    }
  }
  if(access.ads){
    adSeconds++;
    const limit=Math.max(30,Number(s.adBreakSeconds)||240);
    if(!access.fast&&adSeconds>=limit){if(document.hidden)pendingAdBreak=true;else showAdBreak()}
  }
},1000);
/* ---------- full screen player ---------- */
function setFsTab(tab){
  document.querySelectorAll('.fs-tab').forEach(t=>t.classList.toggle('active',t.dataset.fsTab===tab));
  ['now','lyrics','plans'].forEach(id=>{const p=$(`#fs-panel-${id}`);if(p)p.hidden=id!==tab});
  if(tab==='lyrics'){updateFsLyrics();syncLyricsHighlight()}
}
function updateFsPlanBadge(){
  const badge=$('#fs-plan');if(!badge)return;
  if(access.admin){badge.textContent='ADMIN · UNLIMITED';badge.className='fs-badge is-admin'}
  else if(access.loggedIn&&access.plan!=='free'){badge.textContent=`${access.planTitle.toUpperCase()} · ${money(access.plan)}`;badge.className='fs-badge is-paid'}
  else if(access.loggedIn){badge.textContent='FREE · UPGRADE';badge.className='fs-badge'}
  else{badge.textContent='GUEST · 30s PREVIEW';badge.className='fs-badge'}
}
let lyricLines=[],lyricTimed=false,lyricActive=-1,lyricSig=null;
const LRC_LINE=/^\s*\[(\d{1,3}):(\d{2})(?:[\.:](\d{1,3}))?\]\s*(.*)$/;
function parseLyrics(text){
  const raw=String(text||'').replace(/\r\n?/g,'\n').split('\n');
  const lines=[];let timed=false;
  for(const line of raw){
    const m=LRC_LINE.exec(line);
    if(m){timed=true;lines.push({t:Number(m[1])*60+Number(m[2])+(m[3]?Number('0.'+m[3]):0),text:(m[4]||'').trim()})}
    else lines.push({t:null,text:line});
  }
  while(lines.length&&!lines[0].text&&lines[0].t==null)lines.shift();
  while(lines.length&&!lines[lines.length-1].text&&lines[lines.length-1].t==null)lines.pop();
  return {lines,timed};
}
function lyricTimes(){
  const n=lyricLines.length;if(!n)return[];
  const dur=Number.isFinite(audio.duration)&&audio.duration>0?audio.duration:0;
  if(!lyricTimed)return dur>0?lyricLines.map((_,i)=>dur*i/n):[];
  const out=new Array(n);let last=-1;
  for(let i=0;i<n;i++){
    const t=lyricLines[i].t;
    if(t!=null){out[i]=t;last=i;continue}
    if(last<0){out[i]=0;continue}
    let next=-1;
    for(let j=i+1;j<n;j++){if(lyricLines[j].t!=null){next=j;break}}
    if(next>=0)out[i]=out[last]+(lyricLines[next].t-out[last])*((i-last)/(next-last));
    else out[i]=out[last]+Math.max(1,dur>0?dur-out[last]:(n-last)*2)*((i-last)/(n-last));
  }
  return out;
}
function syncLyricsHighlight(){
  const host=$('#fs-lyrics'),panel=$('#fs-panel-lyrics');
  if(!host||!panel||panel.hidden||!lyricLines.length)return;
  const times=lyricTimes();
  if(!times.length){lyricActive=-1;return}
  const now=Number(audio.currentTime)||0;
  let idx=-1;
  for(let i=0;i<times.length;i++){if(times[i]<=now+0.05)idx=i;else break}
  if(idx===lyricActive)return;
  lyricActive=idx;
  const prev=host.querySelector('.fs-lyric-line.is-active');
  if(prev)prev.classList.remove('is-active');
  if(idx<0)return;
  const line=host.querySelector('.fs-lyric-line[data-lyric="'+idx+'"]');
  if(!line)return;
  line.classList.add('is-active');
  const top=line.offsetTop-host.clientHeight/2+line.offsetHeight/2;
  const max=Math.max(0,host.scrollHeight-host.clientHeight);
  const target=Math.max(0,Math.min(max,top));
  if(reduceMotion())host.scrollTop=target;
  else if(host.scrollTo)host.scrollTo({top:target,behavior:'smooth'});
  else host.scrollTop=target;
}
function updateFsLyrics(){
  const host=$('#fs-lyrics');if(!host)return;
  const item=current();
  const lock=$('#fs-lyrics-lock');if(lock)lock.hidden=!!access.lyrics||isAdminAccount();
  let kind='lyrics',payload=item?String(item.lyrics||''):'';
  if(!item)kind='empty';
  else if(!(access.lyrics||isAdminAccount()))kind='locked';
  else if(!payload)kind='none';
  const sig=kind+'\u0000'+(item?item.id:'')+'\u0000'+payload;
  if(sig===lyricSig)return;
  lyricSig=sig;lyricActive=-1;
  if(kind==='empty'){lyricLines=[];lyricTimed=false;host.innerHTML='<p class="fs-empty">Play a song to see its lyrics.</p>';return}
  if(kind==='locked'){lyricLines=[];lyricTimed=false;host.innerHTML=`<div class="fs-locked"><p>${esc(site.settings?.lyricsLockedText||'Song lyrics are available on the ₹499 Pro plan.')}</p><button class="button-primary" data-open-plans>Upgrade to unlock lyrics</button></div>`;return}
  if(kind==='none'){lyricLines=[];lyricTimed=false;host.innerHTML='<p class="fs-empty">The studio has not added lyrics for this track yet.</p>';return}
  const parsed=parseLyrics(payload);
  lyricLines=parsed.lines;lyricTimed=parsed.timed;
  if(!lyricLines.length){lyricSig='none\u0000'+item.id+'\u0000';host.innerHTML='<p class="fs-empty">The studio has not added lyrics for this track yet.</p>';return}
  host.innerHTML='<div class="fs-lyrics-text">'+lyricLines.map((l,i)=>'<div class="fs-lyric-line" data-lyric="'+i+'">'+(esc(l.text)||'&nbsp;')+'</div>').join('')+'</div>';
  syncLyricsHighlight();
}

function renderFsPlans(){
  const host=$('#fs-plan-list');if(!host)return;
  host.innerHTML=plans.filter(p=>p.id!=='free').map(p=>`<button class="fs-plan-row ${access.plan===p.id?'is-current':''}" data-plan="${esc(p.id)}"><span><b>${esc(p.title)}</b><small>${esc(p.tagline||'')}</small></span><span class="fs-plan-price">${money(p.price)}</span>${access.plan===p.id?'<span class="fs-plan-tick">✓</span>':''}</button>`).join('');
}
function renderFsQueue(){
  const host=$('#fs-queue');if(!host)return;
  const list=queryItems().filter(x=>x.id!==state.currentId).slice(0,12);
  host.innerHTML=list.map(x=>`<button class="fs-q ${x.id===state.currentId?'is-current':''}" type="button" data-fs-queue="${esc(x.id)}"><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy"><b>${esc(x.name)}</b><small>${esc(x.mediaType==='song'?(site.settings?.cardSongBadge||'SONG'):(site.settings?.cardRadioBadge||'LIVE'))}</small></button>`).join('')||'<p class="fs-empty">Nothing else in this view.</p>';
}
function syncFsProgress(){
  if(!fsOpen)return;
  const item=current();
  const seekable=!!item&&item.mediaType==='song'&&Number.isFinite(audio.duration)&&audio.duration>0;
  const seek=$('#fs-seek');
  if(seek){
    seek.disabled=!seekable;
    if(!fsSeeking)seek.value=seekable?Math.round(audio.currentTime/audio.duration*1000):0;
  }
  const elapsed=$('#fs-elapsed');
  if(elapsed)elapsed.textContent=seekable?fmt(audio.currentTime):'0:00';
  const duration=$('#fs-duration');
  if(duration)duration.textContent=seekable?fmt(audio.duration):(item?.mediaType==='song'?'--:--':(site.settings?.playerLiveTimeLabel||'LIVE'));
  syncLyricsHighlight();
}
function syncFs(){
  if(!fsOpen)return;
  const item=current();
  const cover=item?.coverUrl||fallback;
  const img=$('#fs-cover');
  if(img&&img.getAttribute('src')!==cover){img.dataset.usedFallback='';img.src=cover}
  const bg=$('#fs-bg');if(bg)bg.style.backgroundImage=`url("${cover}")`;
  $('#fs-title').textContent=item?.name||(site.settings?.playerIdleTitle||'Pick a station');
  $('#fs-subtitle').textContent=item?(item.description||item.category):(site.settings?.playerIdleSubtitle||'Good music is waiting for you');
  $('#fs-kicker').textContent=item?(item.mediaType==='song'?'NOW PLAYING · SONG':'NOW PLAYING · LIVE RADIO'):'YOUR SOUNDTRACK';
  $('#fs-play-icon').setAttribute('href',`/assets/icons.svg#${state.playing?'pause':'play'}`);
  $('#fs-play').disabled=!item;
  $('#fs-play').setAttribute('aria-label',state.playing?'Pause':'Play');
  syncFsProgress();
  $('#fs-volume').value=audio.volume;
  $('#fs-mute').setAttribute('aria-label',audio.muted?'Unmute':'Mute');
  $('#fs-shuffle').classList.toggle('active',state.shuffle);
  $('#fs-repeat').classList.toggle('active',state.repeat);
  $('#fs-favorite').classList.toggle('is-favorite',!!item&&favorites.has(item.id));
  const fsDl=$('#fs-download');
  if(fsDl){const isSong=!!item&&item.mediaType==='song';fsDl.hidden=!isSong;fsDl.classList.toggle('is-saved',!!item&&downloads.has(item.id));fsDl.setAttribute('aria-label',item&&downloads.has(item.id)?'Remove download':'Download for offline')}
  $('#fs-player').classList.toggle('is-playing',state.playing);
  const hint=$('#fs-hint');
  if(hint)hint.textContent=!item?(access.loggedIn?'Pick something from your library.':`You can listen for ${access.previewSeconds||30} seconds as a guest.`)
    :state.loading?'Connecting to the stream…':state.playing?(item.mediaType==='song'?'Playing your song.':'You are live on air.'):'Paused — press play to continue.';
  updateFsPlanBadge();updateFsLyrics();renderFsQueue();
}
function openFs(){
  fsOpen=true;
  $('#fs-player').hidden=false;
  document.body.classList.add('fs-open');
  syncFs();
  setTimeout(()=>$('#fs-close').focus(),60);
}
function closeFs(){
  fsOpen=false;
  $('#fs-player').hidden=true;
  document.body.classList.remove('fs-open');
  if($('#fs-open'))$('#fs-open').focus();
}
/* ---------- wiring ---------- */
document.addEventListener('click',event=>{
  const plan=event.target.closest('[data-plan]');
  if(plan){isAdminAccount()?subscribe(plan.dataset.plan):paypalReady()?paypalSubscribe(plan.dataset.plan):subscribe(plan.dataset.plan);return}
  if(event.target.closest('[data-open-plans]')){openPlans();return}
});
document.addEventListener('change',event=>{
  if(event.target.id==='fs-seek'&&Number.isFinite(audio.duration))audio.currentTime=audio.duration*Number(event.target.value)/1000;
  if(event.target.id==='fs-volume'){audio.volume=Number(event.target.value);audio.muted=false;const v=$('#volume');if(v)v.value=audio.volume;volumeUI();memory.set('tamilai-volume',audio.volume)}
});
/* Seek immediately while dragging, and stop timeupdate from snapping the bar back
   to the old position until the drag finishes. */
const fsSeekEl=$('#fs-seek');
if(fsSeekEl){
  fsSeekEl.addEventListener('input',e=>{
    fsSeeking=true;
    if(Number.isFinite(audio.duration)&&audio.duration>0){
      audio.currentTime=audio.duration*Number(e.target.value)/1000;
      const elapsed=$('#fs-elapsed');
      if(elapsed)elapsed.textContent=fmt(audio.currentTime);
    }
  });
  const endFsSeek=()=>{fsSeeking=false};
  ['change','pointerup','pointercancel','keyup','blur'].forEach(type=>fsSeekEl.addEventListener(type,endFsSeek));
}
const accountMenu=$('#account-menu');
function closeAccountMenu(){
  if(!accountMenu||accountMenu.hidden)return;
  accountMenu.hidden=true;
  $('#account-open')?.setAttribute('aria-expanded','false');
}
function openAccountMenu(){
  if(!accountMenu)return;
  accountMenu.hidden=false;
  $('#account-open')?.setAttribute('aria-expanded','true');
  accountMenu.querySelector('button:not([hidden])')?.focus();
}
function toggleAccountMenu(){
  if(!accountMenu)return;
  if(accountMenu.hidden)openAccountMenu();else closeAccountMenu();
}
$('#account-open')?.addEventListener('click',e=>{
  e.stopPropagation();
  if(!access.loggedIn){closeAccountMenu();openLogin();return}
  toggleAccountMenu();
});
document.addEventListener('click',e=>{
  if(!accountMenu||accountMenu.hidden)return;
  if(e.target.closest('#account-menu')||e.target.closest('#account-open'))return;
  closeAccountMenu();
});
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeAccountMenu()});
accountMenu?.addEventListener('click',e=>{
  const btn=e.target.closest('[data-account-action]');
  if(!btn)return;
  const action=btn.dataset.accountAction;
  closeAccountMenu();
  if(action==='profile'){
    openSettings('account');
    setTimeout(()=>{const form=$('#profile-form'),field=$('#profile-name');if(form&&!form.hidden&&field)field.focus()},80);
    return;
  }
  if(action==='settings'){openSettings('account');return}
  if(action==='billing'){openSettings('plan');return}
  if(action==='logout'){signOut();return}
});
$('#fs-open')?.addEventListener('click',openFs);
$('#fs-close')?.addEventListener('click',closeFs);
document.querySelector('.now-playing')?.addEventListener('click',e=>{if(!e.target.closest('button'))openFs()});
$('#fs-play')?.addEventListener('click',togglePlay);
$('#fs-prev')?.addEventListener('click',()=>nextTrack(-1));
$('#fs-next')?.addEventListener('click',()=>nextTrack(1));
$('#fs-shuffle')?.addEventListener('click',()=>{$('#shuffle').click()});
$('#fs-repeat')?.addEventListener('click',()=>{$('#repeat').click()});
$('#fs-mute')?.addEventListener('click',()=>{$('#mute').click();syncFs()});
$('#fs-favorite')?.addEventListener('click',()=>{if(current())toggleFavorite(state.currentId)});
$('#fs-download')?.addEventListener('click',()=>{if(current())downloadSong(state.currentId)});
$('#fs-open-plans')?.addEventListener('click',openPlans);
$('#fs-queue')?.addEventListener('click',e=>{const b=e.target.closest('[data-fs-queue]');if(b){playItem(b.dataset.fsQueue);syncFs()}});
$('#fs-upnext-all')?.addEventListener('click',()=>{closeFs();setView('discover')});
$('#fs-volume')?.addEventListener('input',e=>{audio.volume=Number(e.target.value);audio.muted=false;volumeUI()});
document.querySelectorAll('.fs-tab').forEach(tab=>tab.addEventListener('click',()=>setFsTab(tab.dataset.fsTab)));
$('#login-form')?.addEventListener('submit',submitAuth);
$('#auth-toggle')?.addEventListener('click',()=>{const p=$('#auth-password');p.type=p.type==='password'?'text':'password';$('#auth-toggle').textContent=p.type==='password'?'Show':'Hide'});
document.querySelectorAll('[data-auth-tab]').forEach(tab=>tab.addEventListener('click',()=>setAuthMode(tab.dataset.authTab)));
$('#nag-cta')?.addEventListener('click',()=>{hideNag();openPlans()});
$('#nag-close')?.addEventListener('click',hideNag);
$('#ad-upgrade')?.addEventListener('click',()=>{openPlans()});
document.querySelectorAll('[data-close]').forEach(btn=>btn.addEventListener('click',()=>{const d=document.getElementById(btn.dataset.close);if(d)d.close()}));
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&fsOpen&&!document.querySelector('dialog[open]'))closeFs();
});
/* =========================================================================
   Movies, assistant, settings, search sheet and playback performance layer
   ========================================================================= */
let lastMetaId=null;
const prefs={data:!!memory.get('tamilai-datasaver',false),motion:!!memory.get('tamilai-reduce-motion',false),autoplay:memory.get('tamilai-autoplay',true)!==false,wake:!!memory.get('tamilai-wake',false)};
const savePrefs=()=>{memory.set('tamilai-datasaver',prefs.data);memory.set('tamilai-reduce-motion',prefs.motion);memory.set('tamilai-autoplay',prefs.autoplay);memory.set('tamilai-wake',prefs.wake)};
const autoplayOn=()=>prefs.autoplay!==false;
function applyPrefs(){
  const root=document.documentElement;
  root.classList.toggle('data-saver',!!prefs.data);
  root.classList.toggle('reduce-motion',!!prefs.motion);
  document.body.classList.toggle('data-saver',!!prefs.data);
  document.body.classList.toggle('reduce-motion',!!prefs.motion);
  const n=name=>document.getElementById(name);
  if(n('set-datasaver'))n('set-datasaver').checked=!!prefs.data;
  if(n('set-motion'))n('set-motion').checked=!!prefs.motion;
  if(n('set-autoplay'))n('set-autoplay').checked=autoplayOn();
  if(n('set-wakelock'))n('set-wakelock').checked=!!prefs.wake;
  if(prefs.wake&&state.playing)requestWakeLock();else releaseWakeLock();
}
function updateDocumentTitle(){
  const item=current(),brand=`${site.settings?.brandName||'TamilAI'}${site.settings?.brandSuffix||'.stream'}`;
  document.title=item?`${state.playing?'▶ ':''}${item.name} · ${brand}`:(site.settings?.pageTitle||brand);
}
function syncCards(){
  if(!itemNameMap)itemNameMap=new Map(site.items.map(x=>[x.id,x.name]));
  const itemNames=itemNameMap;
  const cards=document.querySelectorAll('.station-card');
  for(const el of cards){
    const id=el.dataset.cardId,yes=id===state.currentId&&state.playing;
    const loading=id===state.currentId&&state.loading&&!state.playing;
    if(el.classList.contains('is-playing')===yes&&el.classList.contains('is-current')===(id===state.currentId)&&el.classList.contains('is-loading')===loading)continue;
    el.classList.toggle('is-playing',yes);el.classList.toggle('is-current',id===state.currentId);el.classList.toggle('is-loading',loading);
    const btn=el.querySelector('[data-play]'),face=el.querySelector('.card-play');
    if(btn)btn.setAttribute('aria-label',`${yes?'Pause':'Play'} ${itemNames.get(id)||''}`);
    if(face)face.innerHTML=icon(yes?'pause':'play');
  }
  document.querySelectorAll('.movie-card').forEach(el=>el.classList.toggle('is-playing',el.dataset.movie&&state.movieQueue&&state.movieQueue.ids.includes(state.currentId)));
}

/* ---------- movie collections ---------- */
function moviesSection(){
  const s=site.settings,list=site.movies||[];
  if(!list.length)return '';
  const card2=m=>`<button type="button" class="movie-card" data-movie="${esc(m.id)}" aria-label="Open ${esc(m.title)}">
      <span class="movie-art"><img src="${esc(m.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><span class="movie-play">${icon('play')}</span><span class="movie-badge">${esc(m.genre||'COLLECTION')}</span></span>
      <span class="movie-text"><b>${esc(m.title)}</b><small>${esc(m.year||'')}${m.year&&m.trackCount?' · ':''}${m.trackCount?`${m.trackCount} tracks`:''}</small></span>
    </button>`;
  return `<section class="section movie-section" id="movies-section">
    <div class="section-head"><div><p class="section-eyebrow">${esc(s.movieSectionEyebrow||'MOVIE COLLECTIONS')}</p><h2>${esc(s.movieSectionTitle||'Soundtracks for every mood')}</h2><p class="section-desc">${esc(s.movieSectionSubtitle||'')}</p></div><div class="rail-actions"><button class="rail-arrow" type="button" data-rail="left" data-rail-target="movies-rail" aria-label="Previous collections">${icon('arrow-left')}</button><button class="rail-arrow" type="button" data-rail="right" data-rail-target="movies-rail" aria-label="Next collections">${icon('arrow-right')}</button></div></div>
    <div class="movie-rail" id="movies-rail">${list.map(card2).join('')}</div></section>`;
}
function ensureMovieSheet(){
  let d=document.getElementById('movie-sheet');
  if(d)return d;
  d=document.createElement('dialog');
  d.className='site-dialog sheet-dialog movie-sheet';
  d.id='movie-sheet';
  d.innerHTML=`<div class="dialog-inner sheet-inner">
    <button type="button" class="dialog-close" data-movie-close aria-label="Close">✕</button>
    <div class="movie-hero"><img id="movie-cover" src="${fallback}" alt=""><div><p class="dialog-eyebrow" id="movie-genre">COLLECTION</p><h2 id="movie-title">Collection</h2><p class="dialog-sub" id="movie-sub"></p><div class="movie-actions"><button class="button-primary" type="button" id="movie-play">${icon('play')} Play collection</button><button class="button-ghost" type="button" id="movie-favorite">Save</button></div></div></div>
    <p class="dialog-note" id="movie-note"></p>
    <div class="movie-tracks" id="movie-tracks"></div>
  </div>`;
  document.body.appendChild(d);
  d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-movie-close]'))d.close()});
  d.querySelector('#movie-play').addEventListener('click',()=>{const ids=d.dataset.ids?d.dataset.ids.split(','):[];playCollection(ids,0)});
  d.querySelector('#movie-tracks').addEventListener('click',e=>{const b=e.target.closest('[data-track]');if(b){const ids=d.dataset.ids.split(',');playCollection(ids,Math.max(0,ids.indexOf(b.dataset.track)))}});
  return d;
}
function openMovie(id){
  const m=(site.movies||[]).find(x=>x.id===id);if(!m)return;
  const d=ensureMovieSheet();
  const items=(m.itemIds||[]).map(i=>site.items.find(x=>x.id===i)).filter(Boolean);
  d.dataset.ids=items.map(x=>x.id).join(',');
  $('#movie-cover').src=m.coverUrl||fallback;
  $('#movie-genre').textContent=(m.genre||'COLLECTION').toUpperCase();
  $('#movie-title').textContent=m.title;
  $('#movie-sub').textContent=[m.year,m.subtitle].filter(Boolean).join(' · ');
  $('#movie-note').textContent=site.settings?.movieDialogNote||'';
  $('#movie-tracks').innerHTML=items.length?items.map((x,i)=>`<button type="button" class="movie-track ${x.id===state.currentId?'is-current':''}" data-track="${esc(x.id)}"><span class="mt-num">${i+1}</span><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><span class="mt-text"><b>${esc(x.name)}</b><small>${esc(x.mediaType==='song'?'Song':'Live radio')} · ${esc(x.category||'')}</small></span><span class="mt-play">${icon('play')}</span></button>`).join(''):`<p class="fs-empty">No tracks assigned to this collection yet.</p>`;
  if(typeof d.showModal==='function')d.showModal();
}
function playCollection(ids,index=0){
  const list=(ids||[]).filter(Boolean);
  if(!list.length)return;
  state.movieQueue={ids:list,i:index};
  const d=document.getElementById('movie-sheet');if(d&&d.open)d.close();
  playItem(list[index],true);
}

/* ---------- music assistant ---------- */
const ASSISTANT_STOP=new Set(['stop','pause','niritthu','nirutthu','stop pannu','pause pannu','podhum']);
const ASSISTANT_NEXT=new Set(['next','next song','next podu','adutha','adutha paatu']);
const ASSISTANT_PREV=new Set(['previous','prev','back','munthaiya','munnadi']);
function norm(v){return String(v||'').toLowerCase().replace(/[^a-z0-9\u0B80-\u0BFF ]+/g,' ').replace(/\s+/g,' ').trim()}
function scoreItem(item,q){
  const name=norm(item.name),cat=norm(item.category),desc=norm(item.description);
  let score=0;
  if(name===q)score+=14;
  if(name.startsWith(q))score+=8;
  if(name.includes(q))score+=6;
  const tokens=q.split(' ').filter(Boolean);
  for(const t of tokens){
    if(t.length<2)continue;
    if(name.includes(t))score+=4;
    else if(cat.includes(t))score+=2.5;
    else if(desc.includes(t))score+=1;
  }
  if(q.includes('song')||q.includes('paatu'))score+=item.mediaType==='song'?2:0;
  return score;
}
function findMatches(q,limit=4){
  const query=norm(q);
  if(!query)return [];
  return site.items.map(x=>({x,score:scoreItem(x,query)}))
    .filter(r=>r.score>=4)
    .sort((a,b)=>b.score-a.score||a.x.name.localeCompare(b.x.name))
    .slice(0,limit).map(r=>r.x);
}
function aiSay(html,{mine=false}={}){
  const log=$('#ai-log');if(!log)return;
  const row=document.createElement('div');
  row.className=`ai-msg ${mine?'ai-me':'ai-bot'}`;
  row.innerHTML=html;
  log.appendChild(row);
  log.scrollTop=log.scrollHeight;
}
function aiChips(list){
  const host=$('#ai-chips');if(!host)return;
  host.innerHTML=(list||[]).map(c=>`<button type="button" class="ai-chip" data-ai-chip="${esc(c)}">${esc(c)}</button>`).join('');
}
function aiPlay(item,why){
  aiSay(`<b>${esc(item.name)}</b><span>${esc(why)}</span><button type="button" class="ai-play" data-ai-play="${esc(item.id)}">${icon('play')} Play now</button>`);
  playItem(item.id,true);
}
function assistantAnswer(raw){
  const text=norm(raw);
  if(!text)return;
  if(ASSISTANT_STOP.has(text)){userPaused=true;audio.pause();aiSay('Paused. Say “play” whenever you want it back.');return}
  if(text==='play'||text==='resume'||text==='continue'){if(current()){if(audio.paused||audio.ended)togglePlay()}else aiSay('Pick a station or tell me a song name.');return}
  if(ASSISTANT_NEXT.has(text)){nextTrack(1);aiSay('Next one is playing.');return}
  if(ASSISTANT_PREV.has(text)){nextTrack(-1);aiSay('Going back one.');return}
  if(/plan|subscri|upgrade|price/.test(text)){openPlans();aiSay('Here are the plans — the free member tier already unlocks everything.');return}
  if(/lyric/.test(text)){if(current()){openFs();setFsTab('lyrics')}else aiSay('Play a song first and I will open the lyrics.');return}
  if(/volume|sound (up|down)|louder|quieter/.test(text)){
    const up=/up|louder/.test(text);audio.volume=Math.min(1,Math.max(0,audio.volume+(up?0.15:-0.15)));volumeUI();aiSay(`Volume ${Math.round(audio.volume*100)}%.`);return;
  }
  if(/devotional|bakthi|temple|murugan|sivan/.test(text)){
    const list=site.items.filter(x=>/devotional/i.test(x.category));
    if(list.length){aiPlay(list[Math.floor(Math.random()*list.length)],'A devotional station for you.');aiChips(['play Ilayaraja','Kandha Sasti Kavasam','show plans']);return}
  }
  const matches=findMatches(raw,4);
  if(matches.length){
    const top=matches[0];
    aiPlay(top,`Best match for “${raw.trim()}” — ${top.mediaType==='song'?'a recording':'a live station'} in ${top.category||'your library'}.`);
    if(matches.length>1)aiChips(matches.slice(1).map(m=>m.name));
    return;
  }
  aiSay(`I could not find “${esc(raw.trim())}” in the published library yet. Try a singer (Ilayaraja, Anirudh), a station name, a mood (devotional, melody) or say “plans”.`);
  aiChips(['Ilayaraja','Anirudh','devotional','Tamil 90s','show plans']);
}
function openAssistant(seed){
  const p=$('#ai-panel');if(!p)return;
  p.hidden=false;document.body.classList.add('ai-open');
  if(!$('#ai-log').childElementCount){
    aiSay(esc(site.settings?.assistantGreeting||'Vanakkam! Tell me a song and I will play it.'));
    aiChips(['Ilayaraja','Kandha Sasti Kavasam','devotional','Tamil 90s','show plans']);
  }
  if(seed){$('#ai-input').value=seed;$('#ai-form').requestSubmit()}
  setTimeout(()=>$('#ai-input').focus({preventScroll:true}),80);
}
function closeAssistant(){const p=$('#ai-panel');if(p)p.hidden=true;document.body.classList.remove('ai-open')}

/* ---------- search sheet ---------- */
function openSearchSheet(){
  const d=$('#search-sheet');if(!d)return;
  if(typeof d.showModal==='function'&&!d.open)d.showModal();
  setTimeout(()=>$('#sheet-search').focus({preventScroll:true}),80);
  renderSheetResults('');
}
function renderSheetResults(q){
  const host=$('#sheet-results');if(!host)return;
  const query=norm(q);
  const list=(query?findMatches(q,12):site.items.slice(0,8));
  host.innerHTML=list.length?list.map(x=>`<button type="button" class="sheet-result" data-sheet-play="${esc(x.id)}"><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><span><b>${esc(x.name)}</b><small>${esc(x.mediaType==='song'?'Song':'Live radio')} · ${esc(x.category||'')}</small></span>${icon('play')}</button>`).join('')
    :`<p class="fs-empty">Nothing matched “${esc(q)}”. Try another spelling or ask the assistant.</p>`;
}

/* ---------- wake lock ---------- */
let wakeLock=null;
async function requestWakeLock(){
  if(!prefs.wake||!('wakeLock'in navigator)||document.visibilityState!=='visible')return;
  try{wakeLock=await navigator.wakeLock.request('screen');wakeLock.addEventListener('release',()=>{wakeLock=null})}catch{}
}
function releaseWakeLock(){try{wakeLock&&wakeLock.release()}catch{}wakeLock=null}

/* ---------- steady stream: gentle reconnect instead of dead air ---------- */
let reconnectAttempts=0,reconnectTimer=null,pendingReconnect=false;
/* True only when the element is still genuinely attached to this item's
   stream and has something buffered. That is what tells us a cheap play()
   nudge can fix the stall — otherwise only a rebuild will. */
function mediaAlive(item){
  if(!item||audio.ended)return false;
  if(!activeStreamUrl||activeStreamUrl!==guestMediaUrl(item.streamUrl))return false;
  if(!(audio.currentSrc||audio.src))return false;
  /* Only demand an hls.js handle when hls.js is what is driving the element.
     Chrome plays HLS natively, so hls is legitimately null there - treating
     that as "dead" made every unlock/network blip tear the stream down and
     restart it from zero. */
  if(usesHlsJs(item)&&!hls)return false;
  return audio.readyState>=2||audio.buffered.length>0||audio.currentTime>0;
}
function nudgePlayback(item,onFail){
  try{
    const p=audio.play();
    if(p&&typeof p.catch==='function')p.catch(()=>{if(typeof onFail==='function')onFail()});
  }catch{if(typeof onFail==='function')onFail()}
}
function scheduleReconnect(reason){
  if(!state.currentId)return;
  if(!state.playing&&!loadingPending)return;
  interrupted=true;
  if(reconnectAttempts>=3){if(!document.hidden)toast('This station is offline for now. Try another one.');return}
  reconnectAttempts++;
  clearTimeout(reconnectTimer);
  const wait=1200*reconnectAttempts;
  reconnectTimer=setTimeout(()=>{
    if(!state.currentId)return;
    const item=current();if(!item)return;
    if(userPaused)return;
    if(!audio.ended&&audio.currentTime>0)resumePosition=audio.currentTime;
    // Backgrounded: the OS may already have paused us and a full rebuild is
    // heard as a stutter or a restart when the app is unlocked. Nudge the
    // live element and park the real repair for the moment we are visible.
    if(document.hidden){
      pendingReconnect=true;
      if(mediaAlive(item))nudgePlayback(item);
      return;
    }
    // Direct streams have always been repaired with a play() nudge first; HLS
    // used to be torn down immediately, which is audible as a restart. Give
    // HLS one gentle try too, then fall back to the rebuild.
    const gentle=item.format!=='hls'||reconnectAttempts<=1;
    if(gentle&&mediaAlive(item)){nudgePlayback(item,()=>playItem(item.id,true,{resume:true}));return}
    playItem(item.id,true,{resume:true});
  },wait);
  if(reason==='stalled'&&!document.hidden)toast('Reconnecting to keep the music going…');
}
audio.addEventListener('playing',()=>{reconnectAttempts=0;interrupted=false});
audio.addEventListener('stalled',()=>{if(state.playing)scheduleReconnect('stalled')});
audio.addEventListener('error',()=>{if(state.currentId&&audio.currentSrc&&state.playing)scheduleReconnect('error')});

/* Network recovery: the song and its position survive the outage and playback
   continues on the exact second it stopped - no tap needed on reconnect. */
function resumePlayback(){
  if(!state.currentId)return;
  /* Manual pause always wins: every automatic recovery path (visibility
     return, screen unlock, network reconnect, stream repair) funnels
     through here, and none of them may override an explicit user pause. */
  if(userPaused)return;
  const item=current();if(!item)return;
  reconnectAttempts=0;clearTimeout(reconnectTimer);pendingReconnect=false;userPaused=false;
  if(!audio.ended&&audio.currentTime>0)resumePosition=audio.currentTime;
  // Still attached to this stream: nudge it back to life. Unconditional
  // playItem() here used to rebuild HLS from scratch on every unlock, which
  // is what made the audio jump back to the start of the segment.
  if(mediaAlive(item)){
    nudgePlayback(item,()=>playItem(item.id,true,{resume:true}));
    return;
  }
  playItem(item.id,true,{resume:true});
}
window.addEventListener('online',()=>{
  if(!state.currentId)return;
  // Resume only when the player was actually interrupted AND the listener
  // did not manually pause in the meantime. A song paused on purpose stays
  // paused when the connection comes back — manual pause always wins.
  if(userPaused)return;
  if(!(loadingPending||interrupted))return;
  interrupted=false;
  resumePlayback();
});
window.addEventListener('offline',()=>{
  if(state.currentId&&state.playing){interrupted=true;resumePosition=audio.currentTime;toast('Connection lost - your song keeps its place and resumes on its own.')}
});

/* ---------- hidden tab = zero DOM work, audio keeps playing ---------- */
/* Remember the track and the second whenever the page goes to the background,
   so an unexpected reload (tab discarded by the OS, a crash) comes back to the
   same place instead of the idle player. */
function saveNowPlaying(){
  try{
    if(!state.currentId){memory.set('tamilai-nowplaying',null);return}
    let pos=audio.ended?0:Math.round(audio.currentTime||0);
    // A resume that has not seeked yet still reports 0: keep the position the
    // player is about to jump back to instead of overwriting it with 0.
    if(pos===0&&resumeId===state.currentId&&resumePosition>0)pos=Math.round(resumePosition);
    // Persist the manual-pause flag too: a pause the listener asked for must
    // survive refresh/restart/tab-discard and NEVER auto-resume afterwards.
    memory.set('tamilai-nowplaying',{id:state.currentId,pos,userPaused:!!userPaused,playing:!!state.playing&&!audio.paused});
  }catch{}
}
function restoreNowPlaying(){
  try{
    const np=memory.get('tamilai-nowplaying',null);
    if(!np||!np.id||!site.items.some(x=>x.id===np.id))return;
    state.currentId=np.id;resumeId=np.id;resumePosition=Math.max(0,Number(np.pos)||0);
    /* Opening the app or refreshing the page must never start audio on its
       own. The same song and the same second come back, but playback always
       stays paused: only an explicit Play press (togglePlay / playItem from a
       tap) clears userPaused and starts the stream again. */
    userPaused=true;
    updatePlayerUI();
  }catch{}
}
let lastContentRefresh=0;
function refreshContent(){
  try{if(typeof ContentSync!=='undefined'&&ContentSync&&typeof ContentSync.pollForChanges==='function'){ContentSync.pollForChanges();return}}catch{}
  fetchSite(true);
}
let hiddenSince=0,bgWasPlaying=false;
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){
    hiddenSince=Date.now();releaseWakeLock();
    /* Backgrounding must never stop the audio. Minimising the app, switching
       apps or locking the phone keeps the current song or FM running for as
       long as this page session is alive — only an explicit Pause, the
       lock-screen pause button or the end of the track stops it. Remember
       that the session was live so returning to the foreground can repair an
       OS-side pause instead of silently staying silent. */
    bgWasPlaying=!!state.currentId&&!audio.paused&&!audio.ended;
    saveNowPlaying();
    // Freeze the decorative CSS animations (hero blur drift, per-card
    // marquees, ticker) so a backgrounded tab on Android stops burning CPU.
    document.documentElement.classList.add('page-hidden');
  }
  else{
    document.documentElement.classList.remove('page-hidden');
    updatePlayerUI();
    /* Returning to the foreground never starts a fresh session: a reopened
       app or site restores the song and the second with userPaused=true, so
       nothing here can autoplay. This only repairs an existing session that
       was live when the page was hidden and that the OS paused underneath
       us (audio focus taken, WebView backgrounded). An explicit Pause — on
       the page or on the lock screen — sets userPaused and always wins. */
    const repair=bgWasPlaying&&!userPaused&&state.currentId&&audio.paused&&!audio.ended&&(audio.currentSrc||audio.src);
    bgWasPlaying=false;
    pendingReconnect=false;
    if(repair)resumePlayback();
    // Content refresh is not urgent: give the audio a moment to settle and
    // never kick off DOM work for a tab that is being hidden again.
    if(Date.now()-lastContentRefresh>20000){lastContentRefresh=Date.now();setTimeout(()=>{if(!document.hidden)refreshContent()},900)}
    if(pendingGate){pendingGate=false;guestGateReached();return}
    if(pendingAdBreak){pendingAdBreak=false;showAdBreak()}
    else if(adRunning&&adEndsAt&&Date.now()>=adEndsAt)endAdBreak(adResumeOnEnd);
    if(loadingPending){
      if(!userPaused)startLoading(false);
      /* A start that was cancelled by backgrounding must not leave a
         CONNECTING badge behind: park it as paused until Play is pressed. */
      else if(audio.paused){stopLoading();updatePlayerUI()}
    }
    if(prefs.wake&&state.playing)requestWakeLock();
  }
});
/* Android can freeze a backgrounded page without ever firing a hidden→visible
   cycle first. Persist the position there too, but never pause: a frozen page
   is exactly the "keep playing in the background" case. */
document.addEventListener('freeze',()=>{bgWasPlaying=!!state.currentId&&!audio.paused&&!audio.ended;saveNowPlaying()});
document.addEventListener('resume',()=>{document.documentElement.classList.remove('page-hidden');updatePlayerUI()});
/* A tab can be opened straight into the background (restored session, Android
   handing the app off). visibilitychange never fires for that initial state,
   so the animation freeze has to be applied here as well. */
if(document.hidden){hiddenSince=Date.now();document.documentElement.classList.add('page-hidden')}
addEventListener('pagehide',saveNowPlaying);

/* ---------- wiring for the new surfaces ---------- */
$('#mnav-search')?.addEventListener('click',openSearchSheet);
$('#mnav-settings')?.addEventListener('click',()=>{openSettings(access.loggedIn?'account':'playback')});
$('#mnav-settings-legacy')?.addEventListener('click',()=>{
  const d=$('#settings-sheet');
  if(!d)return;
  const acc=$('#settings-account');
  if(acc)acc.innerHTML=access.loggedIn
    ? `<b>${esc(access.user?.name||'Your account')}</b><small>${esc(access.user?.email||'')} · ${esc(access.freeMode?'Free member — everything unlocked':(access.planTitle||'Free'))}</small><span class="settings-actions"><button type="button" class="button-ghost" data-open-plans>${esc(access.freeMode?'Support the station':'Upgrade')}</button><a class="button-ghost" href="/login.html">Account</a></span>`
    : `<b>Not signed in</b><small>Sign in to unlock the whole library and keep listening.</small><span class="settings-actions"><button type="button" class="button-ghost" data-open-login>Sign in</button><a class="button-ghost" href="/login.html">Create account</a></span>`;
  if(typeof d.showModal==='function'&&!d.open)d.showModal();
});
$('#settings-assistant')?.addEventListener('click',()=>{$('#settings-sheet')?.close();openAssistant()});
$('#sheet-search')?.addEventListener('input',e=>{clearTimeout(window.__sheetTimer);window.__sheetTimer=setTimeout(()=>renderSheetResults(e.target.value),90)});
$('#sheet-results')?.addEventListener('click',e=>{
  const b=e.target.closest('[data-sheet-play]');
  if(b){playItem(b.dataset.sheetPlay,true);$('#search-sheet')?.close()}
});
$('#sections')?.addEventListener('click',e=>{
  const movie=e.target.closest('[data-movie]');
  if(movie){openMovie(movie.dataset.movie);return}
});
$('#ai-open')?.addEventListener('click',()=>{const p=$('#ai-panel');if(p&&!p.hidden)closeAssistant();else openAssistant()});
$('#ai-close')?.addEventListener('click',closeAssistant);
$('#ai-form')?.addEventListener('submit',e=>{
  e.preventDefault();
  const input=$('#ai-input'),value=input.value.trim();
  if(!value)return;
  aiSay(esc(value),{mine:true});
  input.value='';
  setTimeout(()=>assistantAnswer(value),90);
});
$('#ai-chips')?.addEventListener('click',e=>{
  const chip=e.target.closest('[data-ai-chip]');if(!chip)return;
  const value=chip.dataset.aiChip;
  aiSay(esc(value),{mine:true});
  assistantAnswer(value);
});
$('#ai-log')?.addEventListener('click',e=>{
  const b=e.target.closest('[data-ai-play]');if(b)playItem(b.dataset.aiPlay,true);
});
document.addEventListener('click',e=>{
  if(e.target.closest('[data-open-login]')){openLogin();return}
  const rail=e.target.closest('[data-rail]');
  if(rail&&rail.dataset.railTarget){
    const el=document.getElementById(rail.dataset.railTarget);
    if(el)el.scrollBy({left:(rail.dataset.rail==='right'?1:-1)*Math.max(240,el.clientWidth*0.8),behavior:prefs.motion?'auto':'smooth'});
  }
});
for(const id of ['set-datasaver','set-motion','set-autoplay','set-wakelock']){
  document.getElementById(id)?.addEventListener('change',e=>{
    const on=e.target.checked;
    if(id==='set-datasaver')prefs.data=on;
    if(id==='set-motion')prefs.motion=on;
    if(id==='set-autoplay')prefs.autoplay=on;
    if(id==='set-wakelock')prefs.wake=on;
    savePrefs();applyPrefs();
    toast(on?'Setting saved.':'Setting saved.');
  });
}
applyPrefs();
updateDocumentTitle();


/* =========================================================================
   Offline downloads (IndexedDB), upcoming stations, music directors,
   splash screen, featured rotation and per-card animation
   ========================================================================= */
const downloads=new Map();          // id -> {id,name,cover,size,at,type}
const blobUrls=new Map();           // id -> object URL for offline playback
const dlBusy=new Set();
let dlDb=null;

function openDlDb(){
  if(dlDb)return dlDb;
  dlDb=new Promise((resolve,reject)=>{
    if(!('indexedDB'in window))return reject(new Error('This browser cannot store songs offline.'));
    const req=indexedDB.open('tamilai-offline',1);
    req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains('songs'))db.createObjectStore('songs',{keyPath:'id'})};
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error||new Error('Offline storage is unavailable.'));
  });
  return dlDb;
}
async function dlStore(mode){
  const db=await openDlDb();
  return db.transaction('songs',mode).objectStore('songs');
}
function dlRequest(req){
  return new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)});
}
async function hydrateDownloads(){
  try{
    const store=await dlStore('readonly');
    const rows=await dlRequest(store.getAll());
    downloads.clear();
    for(const row of rows)downloads.set(row.id,{id:row.id,name:row.name,cover:row.cover,size:row.size,at:row.at,type:row.type});
  }catch{}
  updateDownloadsCount();
}
function updateDownloadsCount(){
  const el=$('#downloads-count');if(el)el.textContent=downloads.size||'';
  document.body.classList.toggle('has-downloads',downloads.size>0);
}
function humanSize(bytes){
  const n=Number(bytes)||0;
  if(n>1024*1024)return `${(n/1024/1024).toFixed(1)} MB`;
  if(n>1024)return `${Math.round(n/1024)} KB`;
  return `${n} B`;
}
function blobFor(id){
  if(blobUrls.has(id))return blobUrls.get(id);
  const rec=downloads.get(id);
  return rec&&rec.blob?rec.blob:null;
}
async function downloadSong(id){
  if(!access.loggedIn){openLogin();toast('Sign in free to download songs for offline listening.');return}
  if(downloads.has(id)){removeDownload(id);return}
  if(dlBusy.has(id))return;
  const item=site.items.find(x=>x.id===id);
  if(!item){toast('That song is no longer published.');return}
  if(item.mediaType!=='song'){toast('Only songs can be saved offline — live radio needs the internet.');return}
  dlBusy.add(id);paintDownloadState(id,'busy');
  toast(`Downloading “${item.name}”…`);
  try{
    const res=await fetch(`/api/download/${encodeURIComponent(id)}`,{cache:'no-store'});
    if(!res.ok){let msg='Download failed.';try{const d=await res.json();if(d.error)msg=d.error}catch{}throw new Error(msg)}
    const total=Number(res.headers.get('content-length'))||0;
    const reader=res.body&&res.body.getReader?res.body.getReader():null;
    let blob;
    if(reader){
      const chunks=[];let received=0,lastPct=-1;
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        chunks.push(value);received+=value.length;
        if(total){const pct=Math.min(99,Math.round(received/total*100));if(pct!==lastPct){lastPct=pct;paintDownloadState(id,'busy',pct)}}
        if(received>200*1024*1024)throw new Error('That file is too large to store.');
      }
      blob=new Blob(chunks,{type:res.headers.get('content-type')||'audio/mpeg'});
    }else{
      blob=await res.blob();
    }
    if(!blob.size)throw new Error('The song came back empty.');
    const store=await dlStore('readwrite');
    const row={id,name:item.name,cover:item.coverUrl||'',size:blob.size,at:Date.now(),type:blob.type,blob};
    await dlRequest(store.put(row));
    downloads.set(id,{id,name:item.name,cover:item.coverUrl||'',size:blob.size,at:row.at,type:blob.type});
    if(blobUrls.has(id)){URL.revokeObjectURL(blobUrls.get(id));blobUrls.delete(id)}
    blobUrls.set(id,URL.createObjectURL(blob));
    updateDownloadsCount();
    toast(`Saved offline · ${humanSize(blob.size)} — plays with no internet.`);
    if(state.view==='downloads')render();
    else paintDownloadState(id,'saved');
  }catch(err){
    toast(err.message||'Download failed.');
    paintDownloadState(id,'idle');
  }finally{dlBusy.delete(id)}
}
async function removeDownload(id){
  try{
    const store=await dlStore('readwrite');
    await dlRequest(store.delete(id));
  }catch{}
  downloads.delete(id);
  if(blobUrls.has(id)){URL.revokeObjectURL(blobUrls.get(id));blobUrls.delete(id)}
  updateDownloadsCount();
  toast('Removed from this device.');
  if(state.view==='downloads')render();else paintDownloadState(id,'idle');
}
function paintDownloadState(id,mode,pct){
  document.querySelectorAll(`[data-download="${CSS.escape(id)}"]`).forEach(btn=>{
    btn.classList.toggle('is-saved',mode==='saved');
    btn.classList.toggle('is-busy',mode==='busy');
    btn.innerHTML=mode==='saved'?icon('check'):mode==='busy'?`<span class="dl-pct">${pct!=null?pct+'%':''}</span>`:icon('download');
  });
}
async function playOffline(id){
  const item=site.items.find(x=>x.id===id)||{id,name:downloads.get(id)?.name||'Saved song',mediaType:'song',category:'Saved offline'};
  if(!blobUrls.has(id)){
    const store=await dlStore('readonly');
    const row=await dlRequest(store.get(id));
    if(!row||!row.blob){toast('That download is missing. Save it again.');return}
    blobUrls.set(id,URL.createObjectURL(row.blob));
  }
  playItem(id,true,{offline:true});
}
function downloadsSection(){
  const s=site.settings||{};
  const rows=[...downloads.values()].sort((a,b)=>(b.at||0)-(a.at||0));
  const total=rows.reduce((n,r)=>n+(r.size||0),0);
  const head=`<div class="section-head"><div><p class="section-eyebrow">ON THIS DEVICE</p><h2>${esc(s.downloadsTitle||'Offline downloads')}</h2><p class="section-desc">${esc(s.downloadsSubtitle||'Songs you saved to this device — they play with the internet off.')}</p></div><span class="results-count">${rows.length} saved · ${humanSize(total)}</span></div>`;
  if(!rows.length)return `<section class="section">${head}${empty('Nothing saved yet','Open Songs, tap the download arrow on any song, and it will play with no internet.')}</section>`;
  const body=rows.map((r,i)=>{
    const live=site.items.find(x=>x.id===r.id);
    return `<article class="offline-row" data-offline-id="${esc(r.id)}"><span class="off-num">${i+1}</span><img src="${esc(r.cover||live?.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><div class="off-text"><b>${esc(r.name)}</b><small>${humanSize(r.size)} · saved ${new Date(r.at).toLocaleDateString()}</small></div><button class="offline-action" data-offline-play="${esc(r.id)}" aria-label="Play ${esc(r.name)}">${icon('play')} Play</button><button class="offline-action ghost" data-offline-remove="${esc(r.id)}" aria-label="Remove ${esc(r.name)}">${icon('trash')}</button></article>`;
  }).join('');
  return `<section class="section">${head}<div class="offline-list">${body}</div><p class="dialog-note">${esc(s.downloadHint||'Saved on this device. Plays without internet.')}</p></section>`;
}

/* ---------- upcoming stations + music directors ---------- */
function upcomingSection(){
  const s=site.settings,list=site.upcoming||[];
  if(!list.length)return '';
  return `<section class="section upcoming-section" id="upcoming-section">
    <div class="section-head"><div><p class="section-eyebrow">${esc(s.upcomingEyebrow||'COMING SOON')}</p><h2>${esc(s.upcomingTitle||'Upcoming stations')}</h2><p class="section-desc">${esc(s.upcomingSubtitle||'')}</p></div></div>
    <div class="upcoming-rail">${list.map((u,i)=>`<article class="upcoming-card" style="--i:${i}"><div class="upcoming-art"><img src="${esc(u.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><span class="upcoming-label">${esc(u.label||'SOON')}</span></div><b>${esc(u.title)}</b><small>${esc(u.subtitle||'')}</small></article>`).join('')}</div></section>`;
}
function directorsSection(){
  const s=site.settings,list=site.directors||[];
  if(!list.length)return '';
  return `<section class="section directors-section" id="directors-section">
    <div class="section-head"><div><p class="section-eyebrow">${esc(s.directorsEyebrow||'MUSIC DIRECTORS')}</p><h2>${esc(s.directorsTitle||'Hits by music director')}</h2><p class="section-desc">${esc(s.directorsSubtitle||'')}</p></div></div>
    <div class="director-rail">${list.map((d,i)=>`<button type="button" class="director-card" data-director="${esc(d.itemId)}" style="--i:${i}" aria-label="Play ${esc(d.name)} hits" title="${esc(d.name)} — hits station"><span class="director-art"><img src="${esc(d.coverUrl||fallback)}" alt="" loading="lazy" decoding="async"><span class="director-play">${icon('play')}</span></span><b>${esc(d.name)}</b><small>Hits station</small></button>`).join('')}</div></section>`;
}

/* ---------- splash screen ---------- */
/* Five seconds of cinema on the initial opening of the app, then Home. The
   gate in index.html decides once per session whether a load counts as an
   opening: a reload or an in-app navigation never plays the intro, and the
   splash itself never waits on a network request. */
function runSplash(){
  const el=$('#splash');if(!el)return;
  const done=()=>{el.classList.add('is-done');document.body.classList.remove('splashing');setTimeout(()=>{if(el.parentNode)el.remove()},700)};
  if(el.classList.contains('is-off')){el.remove();return}
  el.classList.add('is-live');
  document.body.classList.add('splashing');
  /* Count the hold from the moment the gate revealed the splash, so a slow
     script load still adds up to a five second intro overall. */
  const started=Number(window.__splashStart)||Date.now();
  const hold=Math.max(600,4400-(Date.now()-started));
  setTimeout(()=>{
    /* The opening always lands on Home, whatever view the session saved. */
    try{if(state.view!=='discover')setView('discover')}catch{}
    done();
  },hold);
}

/* ---------- featured artwork rotates every 5 s ---------- */
let heroTimer=null,heroIndex=0;
function startFeaturedRotation(){
  const host=$('#hero');if(!host)return;
  const pool=(site.items||[]).filter(x=>x.featured&&x.coverUrl);
  if(pool.length<2||prefs.data||prefs.motion)return;
  let overlay=host.querySelector('.hero-rotor');
  if(!overlay){
    overlay=document.createElement('img');
    overlay.className='hero-rotor';overlay.alt='';
    overlay.setAttribute('aria-hidden','true');
    host.insertBefore(overlay,host.querySelector('.hero-overlay'));
  }
  const apply=()=>{
    heroIndex=(heroIndex+1)%pool.length;
    const next=pool[heroIndex];
    overlay.src=next.coverUrl;
    overlay.classList.add('is-visible');
    const img=$('#hero-image');
    setTimeout(()=>{
      if(img){img.dataset.usedFallback='';img.src=next.coverUrl}
      overlay.classList.remove('is-visible');
    },700);
    const chip=$('#hero-rotor-name');
    if(chip)chip.textContent=next.name;
  };
  const chip=host.querySelector('#hero-rotor-name');
  if(!chip){
    const tag=document.createElement('span');
    tag.className='hero-rotor-chip';tag.id='hero-rotor-name';
    host.querySelector('.hero-content')?.appendChild(tag);
  }
  clearInterval(heroTimer);
  heroTimer=setInterval(()=>{
    // Never swap (and therefore never download) a cover while the page is in
    // the background or the stream is buffering: those requests compete with
    // the thumbnails and with the audio for the same connection.
    if(document.hidden||loadingPending||host.hidden)return;
    apply();
  },5000);
}

/* ---------- avatar from the member's email ---------- */
function paintAvatar(){
  const img=$('#account-avatar'),chip=$('#account-open'),fb=$('#account-avatar-fallback');
  if(!img||!chip)return;
  const user=access.loggedIn?access.user:null;
  const url=user?String(user.avatarUrl||''):'';
  if(!user){
    img.hidden=true;img.removeAttribute('src');
    if(fb)fb.hidden=true;
    chip.classList.remove('has-avatar');return;
  }
  const initials=(String(user.name||user.email||'A').trim().charAt(0)||'A').toUpperCase();
  if(fb){fb.textContent=initials;fb.hidden=false}
  chip.classList.add('has-avatar');
  img.onload=()=>{img.hidden=false;if(fb)fb.hidden=true};
  img.onerror=()=>{img.hidden=true;if(fb)fb.hidden=false};
  img.alt=`${user.name||'Member'} avatar`;
  if(!url){img.hidden=true;if(fb)fb.hidden=false;return}
  if(img.getAttribute('src')!==url){img.hidden=true;img.src=url}
  else if(img.complete&&img.naturalWidth>0){img.hidden=false;if(fb)fb.hidden=true}
}

/* ---------- wiring for the new bits ---------- */
document.addEventListener('click',e=>{
  const dl=e.target.closest('[data-download]');
  if(dl){e.preventDefault();e.stopPropagation();downloadSong(dl.dataset.download);return}
  const ol=e.target.closest('[data-offline-play]');
  if(ol){playOffline(ol.dataset.offlinePlay);return}
  const rm=e.target.closest('[data-offline-remove]');
  if(rm){removeDownload(rm.dataset.offlineRemove);return}
  const dir=e.target.closest('[data-director]');
  if(dir){playItem(dir.dataset.director,true);return}
},true);
$('#settings-downloads')?.addEventListener('click',()=>{$('#settings-sheet')?.close();setView('downloads')});
$('#settings-help')?.addEventListener('click',()=>{paintHelp();const b=$('#help-block');if(b)setTimeout(()=>b.scrollIntoView({behavior:'smooth',block:'start'}),80)});
addEventListener('online',()=>{toast('Back online — streams available again.');document.body.classList.remove('is-offline')});
addEventListener('offline',()=>{toast('You are offline. Saved songs still play.');document.body.classList.add('is-offline')});
if(!navigator.onLine)document.body.classList.add('is-offline');


/* =========================================================================
   Custom homepage sections (studio-managed rows of hand-picked items)
   ========================================================================= */
function customSections(){
  const list=(site.customSections||[]).filter(sec=>sec&&sec.visible!==false);
  if(!list.length)return '';
  return list.map(sec=>{
    const items=(sec.items||[]).filter(Boolean);
    if(!items.length)return '';
    const body=sec.layout==='rail'
      ? `<div class="custom-rail">${items.map((it,i)=>card(it,i)).join('')}</div>`
      : `<div class="cards-grid">${items.map((it,i)=>card(it,i)).join('')}</div>`;
    return `<section class="section custom-section" id="section-${esc(sec.id)}">${sectionHead({eyebrow:sec.eyebrow||'YOUR MUSIC',title:sec.title,subtitle:sec.subtitle||''})}${body}</section>`;
  }).join('');
}

/* =========================================================================
   Help & FAQ — answers published by the studio, plus a form that lands in the
   studio's help inbox.
   ========================================================================= */
function helpPanel(){
  const s=site.settings||{}, faq=site.faq||[];
  if(s.helpEnabled===false)return '';
  const list=faq.length
    ? faq.map((f,i)=>`<details class="faq-item" ${i===0?'open':''}><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('')
    : `<p class="faq-empty">${esc(s.helpEmptyText||'No questions published yet.')}</p>`;
  return `<div class="help-block" id="help-block">
    <p class="section-eyebrow">${esc(s.helpEyebrow||'HELP & FAQ')}</p>
    <h3 class="help-heading">${esc(s.helpTitle||'Questions, answered.')}</h3>
    <p class="help-sub">${esc(s.helpSubtitle||'')}</p>
    <div class="faq-list">${list}</div>
    <form class="help-form" id="help-form" autocomplete="off">
      <p class="help-form-title">${esc(s.helpFormTitle||'Ask us anything')}</p>
      <p class="help-form-hint">${esc(s.helpFormHint||'')}</p>
      <label class="field"><span>${esc(s.helpQuestionLabel||'Your question')}</span><textarea id="help-question" rows="3" maxlength="2000" required placeholder="Type your question…"></textarea></label>
      <div class="help-row">
        <label class="field"><span>${esc(s.helpNameLabel||'Your name')}</span><input id="help-name" maxlength="60" value="${esc(access.user?.name||'')}"></label>
        <label class="field"><span>${esc(s.helpEmailLabel||'Email (optional)')}</span><input id="help-email" type="email" maxlength="160" value="${esc(access.user?.email||'')}"></label>
      </div>
      <p class="form-error" id="help-error" role="alert" hidden></p>
      <button type="submit" class="button-primary" id="help-submit">${esc(s.helpSubmitLabel||'Send question')}</button>
    </form>
  </div>`;
}
function paintHelp(){
  const host=$('#help-host');
  if(!host)return;
  const html=helpPanel();
  if(host.dataset.painted===html)return;
  host.innerHTML=html;
  host.dataset.painted=html;
}
async function sendHelp(ev){
  ev.preventDefault();
  const q=$('#help-question'),err=$('#help-error'),btn=$('#help-submit');
  const question=(q?.value||'').trim();
  if(question.length<10){if(err){err.textContent='Please write at least 10 characters.';err.hidden=false}return}
  if(btn)btn.disabled=true;
  if(err)err.hidden=true;
  try{
    const r=await fetch('/api/help',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({question,name:$('#help-name')?.value||'',email:$('#help-email')?.value||''}),cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(data.error||'Could not send your question.');
    if(q)q.value='';
    toast(data.thanks||'Thanks! We will get back to you soon.');
  }catch(e){if(err){err.textContent=e.message;err.hidden=false}}
  finally{if(btn)btn.disabled=false}
}
document.addEventListener('submit',e=>{if(e.target&&e.target.id==='help-form')sendHelp(e)});

/* =========================================================================
   Activity tracking — aggregate listening time per member, plus presence.
   Throttled to one small request every ~30 s, skipped when the tab is hidden.
   ========================================================================= */
/* =========================================================================
   PayPal subscriptions (only shown when the studio switched PayPal on)
   ========================================================================= */
function paypalReady(){
  const p=site.payments||{};
  return p.provider==='paypal'&&p.paypalReady;
}
async function paypalSubscribe(planId){
  if(isAdminAccount()&&await activateAdminPlan(planId))return;
  if(!access.loggedIn){openLogin();toast('Sign in first, then choose a plan.');return}
  const buttons=[...document.querySelectorAll('.plan-cta')];
  buttons.forEach(b=>b.disabled=true);
  try{
    const r=await fetch('/api/user/paypal/checkout',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({planId}),cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(!r.ok||!data.approvalUrl)throw new Error(data.error||'PayPal could not start checkout.');
    sessionStorage.setItem('tamilai-paypal-plan',planId);
    location.href=data.approvalUrl;
  }catch(err){
    const el=$('#plans-error');if(el){el.textContent=err.message;el.hidden=false}
    buttons.forEach(b=>b.disabled=false);
  }
}
async function finishPaypalReturn(){
  const params=new URLSearchParams(location.search);
  if(params.get('paypal')!=='success')return;
  const id=params.get('subscription_id')||params.get('subscriptionId')||'';
  if(!id||!userCsrf)return;
  try{
    const r=await fetch('/api/user/paypal/activate',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({subscriptionId:id}),cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(r.ok){
      await fetchSite();
      toast(`PayPal subscription active: ${access.planTitle||'your plan'}. Thank you!`);
    } else toast(data.error||'PayPal could not activate that subscription.');
  }catch{toast('PayPal could not be reached to finish the subscription.')}
  try{const u=new URL(location.href);u.searchParams.delete('paypal');u.searchParams.delete('subscription_id');u.searchParams.delete('plan');history.replaceState({},'',u)}catch{}
}


/* =========================================================================
   Permissions — the studio decides which website controls an account sees.
   Only signed-in accounts are restricted; guests keep the public surface.
   ========================================================================= */
function permOn(key){
  if(isAdminAccount()) return true;
  if(!access.loggedIn) return true;
  const p=access.perms||{};
  return p[key]!==false;
}
function applyPermissions(){
  const rules=[
    ['downloads','[data-view="downloads"]'],
    ['downloads','#settings-downloads'],
    ['favourites','[data-view="favorites"]'],
    ['assistant','#ai-open'],
    ['assistant','#settings-assistant'],
    ['plans','.side-plans'],
    ['plans','#settings-plans'],
    ['plans','#account-billing'],
    ['plans','#fs-open-plans'],
    ['fullplayer','#fs-open'],
    ['help','#settings-help'],
    ['help','#set-tab-help']
  ];
  for(const [perm,selector] of rules){
    const show=permOn(perm)&&(perm!=='help'||site.settings?.helpEnabled!==false)&&(perm!=='plans'||plans.length>0);
    document.querySelectorAll(selector).forEach(el=>{el.hidden=!show});
  }
  // Lyrics + downloads inside the full-screen player
  const lyTab=document.querySelector('[data-fs-tab="lyrics"]');
  if(lyTab) lyTab.hidden=!permOn('lyrics');
  const dlBtn=$('#fs-download');
  if(dlBtn&&!permOn('downloads')) dlBtn.hidden=true;
  const accPanel=$('#settings-account');
  const profileForm=$('#profile-form'), pwForm=$('#password-form');
  const canAccount=permOn('account');
  if(profileForm) profileForm.hidden=!canAccount||!access.loggedIn;
  if(pwForm) pwForm.hidden=!canAccount||!access.loggedIn;
  if(accPanel) accPanel.hidden=false;
  if(!access.loggedIn) closeAssistantIfHidden();
}
function closeAssistantIfHidden(){
  const fab=$('#ai-open');
  if(fab&&fab.hidden) closeAssistant();
}

/* ---------- Studio link: admins only, invisible (removed) for everyone else ---------- */
async function checkStudio(){
  const allow=access.studio===true||window.Auth?.isAdmin?.()===true;
  document.querySelectorAll('[data-studio-link]').forEach(el=>{
    if(allow){el.hidden=false;el.removeAttribute('aria-hidden')}
    else el.remove();
  });
}

/* =========================================================================
   Website Settings panel (left panel, bottom): profile, password, plan,
   playback and help.
   ========================================================================= */
function setSettingsTab(tab){
  document.querySelectorAll('[data-set-tab]').forEach(b=>b.classList.toggle('active',b.dataset.setTab===tab));
  document.querySelectorAll('[data-set-panel]').forEach(p=>{p.hidden=p.dataset.setPanel!==tab});
  if(tab==='help') paintHelp();
  if(tab==='plan') paintSettingsPlan();
  if(tab==='account') paintSettingsAccount();
}
function paintSettingsAccount(){
  const host=$('#settings-account');
  if(!host)return;
  if(!access.loggedIn){
    host.innerHTML=`<b>Not signed in</b><small>Sign in to unlock the whole library and keep listening.</small><span class="set-links"><button type="button" class="button-ghost" data-open-login>Sign in</button><button type="button" class="button-ghost" data-auth-register>Create account</button></span>`;
    return;
  }
  const u=access.user||{};
  const role=access.roleLabel?`${esc(access.roleLabel)} · `:'';
  host.innerHTML=`<div class="settings-account-card"><img src="${esc(u.avatarUrl||'/assets/fallback-cover.jpg')}" alt="" class="set-avatar">
    <div><b>${esc(u.name||'Your account')}</b><small>${esc(u.email||'')}</small>
    <small class="set-meta">${role}${esc(access.freeMode?'Free member — everything unlocked':(access.planTitle||'Free'))}${access.expiresAt?` · renews ${esc(new Date(access.expiresAt).toLocaleDateString())}`:''}</small></div></div>
    <span class="set-links"><button type="button" class="button-ghost" id="set-signout">Sign out</button>${permOn('plans')?'<button type="button" class="button-ghost" data-open-plans>Plans</button>':''}</span>`;
  const pf=$('#profile-form');
  if(pf&&$('#profile-name')&&!$('#profile-name').value.trim()) $('#profile-name').value=u.name||'';
  $('#set-signout')?.addEventListener('click',()=>{$('#settings-sheet')?.close();signOut()});
}
async function paintSettingsPlan(){
  const host=$('#set-plan-body');
  if(!host)return;
  const admin=isAdminAccount();
  if(!access.loggedIn&&!admin){
    host.innerHTML=`<p class="set-hint">Sign in to see your plan and receipts.</p><button type="button" class="button-primary" data-open-login>Sign in</button>`;
    return;
  }
  host.innerHTML='<p class="set-hint">Loading your plan…</p>';
  let data=null;
  try{const r=await fetch('/api/user/me',{cache:'no-store'});if(r.ok)data=await r.json()}catch{}
  const orders=(data&&data.orders)||[];
  const receipts=orders.filter(o=>o.status==='paid').map(o=>{
    const when=o.paidAt||o.createdAt;
    const r=o.receipt||{};
    return `<li><b>${esc(money(o.amount))} · ${esc(o.planId==='free'?'Free':o.planId)}</b><small>${esc((r.brand||(o.method==='upi'?'UPI':'Card')))}${r.last4?` •••• ${esc(r.last4)}`:''} · ${esc(new Date(when).toLocaleString())}</small><small>Receipt ${esc(o.id)}</small></li>`;
  }).join('');
  host.innerHTML=`<div class="set-plan-card">
      <p class="set-section-title">Current plan</p>
      <p class="set-plan-name">${esc(access.planTitle||'Free')}${access.expiresAt?` <small>· renews ${esc(new Date(access.expiresAt).toLocaleDateString())}</small>`:''}</p>
      ${permOn('plans')?'<button type="button" class="button-primary" data-open-plans>Change plan</button>':''}
      ${access.plan!=='free'&&access.loggedIn&&!admin?'<button type="button" class="button-ghost" id="set-cancel">Cancel subscription</button>':''}
    </div>
    <p class="set-section-title">Receipts</p>
    ${receipts?`<ul class="set-orders">${receipts}</ul>`:'<p class="set-hint">No payments yet.</p>'}
    <p class="set-hint">${admin?'Admin access is unlimited. Selecting a plan, including ₹499, updates the Admin account immediately without billing details or payment.':'Payments are processed through the secure checkout: billing details, UPI QR or card, then a one-time code. Card numbers are never stored.'}</p>`;
  $('#set-cancel')?.addEventListener('click',async()=>{
    if(!confirm('Cancel your subscription? You will drop back to the free plan.'))return;
    try{
      const r=await fetch('/api/user/cancel',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:'{}',cache:'no-store'});
      const d=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(d.error||'Could not cancel.');
      await fetchSite();paintSettingsPlan();toast('Subscription cancelled. You are on the free plan.');
    }catch(e){toast(e.message)}
  });
}
function openSettings(tab='account'){
  const d=$('#settings-sheet');
  if(!d)return;
  paintSettingsAccount();
  setSettingsTab(tab);
  if(!d.open)d.showModal();
}
$('#profile-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const err=$('#profile-error'),btn=$('#profile-save');
  const name=$('#profile-name').value.trim();
  if(err)err.hidden=true;
  if(btn)btn.disabled=true;
  try{
    const r=await fetch('/api/user/profile',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({name}),cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'Could not save your name.');
    await fetchSite();paintSettingsAccount();toast('Name updated.');
  }catch(e2){if(err){err.textContent=e2.message;err.hidden=false}}
  finally{if(btn)btn.disabled=false}
});
$('#password-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const err=$('#pw-error'),btn=$('#pw-save');
  const current=$('#pw-current').value,next=$('#pw-new').value,repeat=$('#pw-repeat').value;
  if(err)err.hidden=true;
  if(next!==repeat){if(err){err.textContent='The two new passwords do not match.';err.hidden=false}return}
  if(next.length<8){if(err){err.textContent='Use at least 8 characters.';err.hidden=false}return}
  if(btn)btn.disabled=true;
  try{
    const r=await fetch('/api/user/password',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({current,next}),cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'Could not change your password.');
    ['#pw-current','#pw-new','#pw-repeat'].forEach(s=>{const el=$(s);if(el)el.value=''});
    toast('Password changed. Other devices were signed out.');
  }catch(e2){if(err){err.textContent=e2.message;err.hidden=false}}
  finally{if(btn)btn.disabled=false}
});
document.addEventListener('click',e=>{
  const tab=e.target.closest('[data-set-tab]');
  if(tab){setSettingsTab(tab.dataset.setTab);return}
  if(e.target.closest('[data-open-settings]')){openSettings('account');return}
  if(e.target.closest('[data-auth-register]')){openSettings();$('#settings-sheet')?.close();openLogin('register');return}
  const pm=e.target.closest('[data-pay-method]');
  if(pm){setPayMethod(pm.dataset.payMethod);return}
});

/* =========================================================================
   Secure checkout: billing details → UPI QR / card → OTP → verified activation.
   ========================================================================= */
const co={orderId:'',planId:'',price:0,method:'upi',demoCode:'',timer:null};
function setCheckoutStep(step){
  document.querySelectorAll('[data-checkout-panel]').forEach(p=>{p.hidden=Number(p.dataset.checkoutPanel)!==step});
  document.querySelectorAll('[data-step-dot]').forEach(d=>{
    const n=Number(d.dataset.stepDot);
    d.classList.toggle('active',n===step);
    d.classList.toggle('done',n<step);
  });
  const sub=$('#checkout-sub');
  if(sub) sub.textContent=step===1?'Step 1 of 3 · billing details':step===2?'Step 2 of 3 · payment':step===3?'Step 3 of 3 · one-time code':'Subscription active';
}
function coError(id,message){
  const el=$(id);
  if(!el)return;
  if(message){el.textContent=message;el.hidden=false}else{el.textContent='';el.hidden=true}
}
function setPayMethod(method){
  co.method=method;
  document.querySelectorAll('[data-pay-method]').forEach(b=>b.classList.toggle('active',b.dataset.payMethod===method));
  document.querySelectorAll('[data-pay-panel]').forEach(p=>{p.hidden=p.dataset.payPanel!==method});
  coError('#method-error','');
}
async function startCheckout(planId){
  if(isAdminAccount()&&await activateAdminPlan(planId))return;
  if(!access.loggedIn){openLogin();toast('Sign in first, then choose a plan.');return}
  const plan=(plans||[]).find(p=>p.id===planId);
  if($('#plans-dialog')?.open)$('#plans-dialog').close();
  co.planId=planId;co.price=plan?plan.price:0;co.orderId='';co.demoCode='';
  coError('#checkout-error','');coError('#contact-error','');coError('#card-error','');coError('#method-error','');coError('#otp-error','');
  const name=$('#checkout-title');
  if(name)name.textContent=plan?`${plan.title} · ${money(plan.price)}/month`:'Subscribe';
  const sum=$('#checkout-summary');
  if(sum)sum.innerHTML=`<span>${esc(plan?plan.title:planId)}</span><b>${money(co.price)}</b><small>Billed monthly · cancel any time</small>`;
  // Prefill from the signed-in account so the listener types less.
  const u=access.user||{};
  if($('#co-name')&&!$('#co-name').value)$('#co-name').value=u.name||'';
  if($('#co-email')&&!$('#co-email').value)$('#co-email').value=u.email||'';
  setCheckoutStep(1);
  const d=$('#checkout-dialog');
  if(d&&!d.open)d.showModal();
  try{
    const r=await fetch('/api/user/checkout',{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({planId,provider:String(site.settings?.payProvider||'upi'),upiId:String(site.settings?.upiId||''),upiName:String(site.settings?.upiName||''),gpayPaymentLink:String(site.settings?.gpayPaymentLink||'')}),cache:'no-store'});
    const data=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(data.error||'Could not start the checkout.');
    co.orderId=data.order.id;
    const qr=$('#checkout-qr');
    if(qr)qr.innerHTML=data.qrSvg||'<p class="set-hint">QR code unavailable — use the card option.</p>';
    if($('#checkout-upi-id'))$('#checkout-upi-id').textContent=(data.upi&&data.upi.id)||'UPI id not configured';
    if($('#checkout-upi-name'))$('#checkout-upi-name').textContent=(data.upi&&data.upi.name)||'Scan with any UPI app';
    if($('#checkout-upi-amount'))$('#checkout-upi-amount').textContent=money(co.price);
  }catch(e){coError('#checkout-error',e.message)}
}
$('#checkout-contact-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const btn=$('#contact-next');coError('#contact-error','');
  if(!co.orderId){coError('#contact-error','Start the checkout again.');return}
  const body={
    fullName:$('#co-name').value.trim(),email:$('#co-email').value.trim(),phone:$('#co-phone').value.trim(),
    address1:$('#co-address1').value.trim(),address2:$('#co-address2').value.trim(),city:$('#co-city').value.trim(),
    state:$('#co-state').value.trim(),pincode:$('#co-pincode').value.trim(),country:$('#co-country').value.trim()
  };
  if(!/^\d{4,8}$/.test(body.pincode)){coError('#contact-error','Enter a valid PIN / ZIP code (4–8 digits).');return}
  if(btn)btn.disabled=true;
  try{
    const r=await fetch(`/api/user/checkout/${co.orderId}/contact`,{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify(body),cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'Check your billing details.');
    if($('#card-zip'))$('#card-zip').value=body.pincode;
    setCheckoutStep(2);setPayMethod(co.method);
  }catch(e2){coError('#contact-error',e2.message)}
  finally{if(btn)btn.disabled=false}
});
function luhnOk(number){
  const n=String(number).replace(/\D/g,'');
  if(n.length<12||n.length>19)return false;
  let sum=0,alt=false;
  for(let i=n.length-1;i>=0;i--){let d=Number(n[i]);if(alt){d*=2;if(d>9)d-=9}sum+=d;alt=!alt}
  return sum%10===0;
}
async function sendPayment(){
  coError('#method-error','');coError('#card-error','');
  const btn=co.method==='card'?$('#card-pay'):$('#upi-done');
  if(!co.orderId){coError('#method-error','Start the checkout again.');return}
  let card=null;
  if(co.method==='card'){
    const number=$('#card-number').value.replace(/\s|-/g,'');
    const exp=$('#card-exp').value.trim();
    card={number,holder:$('#card-holder').value.trim(),exp,cvv:$('#card-cvv').value.replace(/\D/g,''),zip:$('#card-zip').value.replace(/\D/g,'')};
    if(!luhnOk(number)){coError('#card-error','That card number is not valid.');return}
    if(!/^\d{2}\s*\/\s*\d{2}$/.test(exp)){coError('#card-error','Enter the expiry as MM/YY.');return}
    if(card.holder.length<2){coError('#card-error','Enter the name printed on the card.');return}
    if(!/^\d{3,4}$/.test(card.cvv)){coError('#card-error','Enter the CVV from the back of the card.');return}
    if(!card.zip){coError('#card-error','Enter the card billing ZIP / PIN code.');return}
  }
  if(btn)btn.disabled=true;
  try{
    const r=await fetch(`/api/user/checkout/${co.orderId}/method`,{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({method:co.method,card}),cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'The payment could not be started.');
    co.demoCode=d.demoCode||'';
    const hint=$('#otp-hint');
    if(hint){
      const to=d.maskedPhone?` the number ending ${String(d.maskedPhone).slice(-4)}`:' your phone';
      hint.textContent=d.delivery==='webhook'?`We sent a 6-digit code to${to}. It expires in 10 minutes.`:`Preview build: use the code 000000 only after switching OTP delivery to a real gateway — your demo code is ${co.demoCode}.`;
    }
    setCheckoutStep(3);
    const otp=$('#otp-code');if(otp){otp.value='';setTimeout(()=>otp.focus(),150)}
    startOtpTimer(d.otpExpiresAt);
  }catch(e2){coError(co.method==='card'?'#card-error':'#method-error',e2.message)}
  finally{if(btn)btn.disabled=false}
}
$('#card-pay')?.addEventListener('click',sendPayment);
$('#upi-done')?.addEventListener('click',sendPayment);
function startOtpTimer(expiresAt){
  clearInterval(co.timer);
  const hint=$('#otp-hint');
  const base=hint?hint.textContent:'';
  const tick=()=>{
    const left=Math.max(0,Math.round(((expiresAt||Date.now())-Date.now())/1000));
    if(!hint)return;
    if(left<=0){hint.textContent='That code expired. Send a new one.';clearInterval(co.timer);return}
    hint.textContent=`${co.demoCode?`Preview code ${co.demoCode} · `:''}expires in ${Math.floor(left/60)}:${String(left%60).padStart(2,'0')}`;
  };
  tick();co.timer=setInterval(tick,1000);
}
$('#otp-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const btn=$('#otp-verify');coError('#otp-error','');
  const otp=$('#otp-code').value.replace(/\D/g,'');
  if(otp.length!==6){coError('#otp-error','Enter the 6-digit code.');return}
  if(btn)btn.disabled=true;
  try{
    const r=await fetch(`/api/user/checkout/${co.orderId}/verify`,{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:JSON.stringify({otp}),cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'That code could not be verified.');
    clearInterval(co.timer);
    const rc=d.receipt||{};
    $('#success-title').textContent=`${d.plan?d.plan.title:'Your plan'} is active`;
    $('#success-text').textContent=`Enjoy your premium experience! You now have ${money(co.price)}/month access. Every song, every station, no interruptions.`;
    $('#success-receipt').innerHTML=`<span><b>${esc(money(rc.amount||co.price))}</b> / month</span>
      <span>${esc(rc.brand||'UPI')}${rc.last4?` •••• ${esc(rc.last4)}`:''}</span>
      <span>Receipt ${esc(co.orderId)}</span>
      <span>${esc(new Date(rc.paidAt||Date.now()).toLocaleString())}</span>`;
    setCheckoutStep(4);
    await fetchSite();
    hideNag();
    celebrate();
  }catch(e2){coError('#otp-error',e2.message)}
  finally{if(btn)btn.disabled=false}
});
$('#otp-resend')?.addEventListener('click',async()=>{
  coError('#otp-error','');
  try{
    const r=await fetch(`/api/user/checkout/${co.orderId}/resend`,{method:'POST',headers:userHeaders({'Content-Type':'application/json','X-CSRF-Token':userCsrf}),body:'{}',cache:'no-store'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'Could not send a new code.');
    co.demoCode=d.demoCode||co.demoCode;
    startOtpTimer(d.otpExpiresAt);
    toast('A new code is on its way.');
  }catch(e2){coError('#otp-error',e2.message)}
});

/* =========================================================================
   பூ கொட்டுறோம் — a flower burst across the whole website on success.
   ========================================================================= */
function celebrate(){
  if(site.features&&site.features.celebrations===false)return;
  if(access.perms&&access.perms.celebrations===false)return;
  const layer=$('#petal-layer'),banner=$('#celebration-banner');
  // A modal <dialog> paints in the browser's top layer, so the petals and the
  // banner are moved inside it for the show, then returned to the page.
  const host=($('#checkout-dialog')&&$('#checkout-dialog').open)?$('#checkout-dialog'):document.body;
  if(layer&&layer.parentElement!==host)host.appendChild(layer);
  if(banner&&banner.parentElement!==host)host.appendChild(banner);
  if(banner){
    const line=site.settings&&site.settings.celebrateMessage;
    const small=banner.querySelector('small');
    if(small&&line)small.textContent=line;
    banner.hidden=false;setTimeout(()=>{banner.hidden=true},6200);
  }
  if(!layer)return;
  const glyphs=['✿','❀','✦','🌸','✳','❁'];
  const colors=['#ff795f','#ffd166','#8be9c8','#c9a7ff','#ff9ec7','#7fd1ff'];
  const count=reduceMotion()?18:64;
  layer.hidden=false;
  for(let i=0;i<count;i++){
    const p=document.createElement('i');
    p.className='petal';
    p.textContent=glyphs[i%glyphs.length];
    p.style.left=`${Math.random()*100}%`;
    p.style.color=colors[i%colors.length];
    p.style.fontSize=`${12+Math.random()*26}px`;
    p.style.animationDelay=`${Math.random()*0.9}s`;
    p.style.animationDuration=`${3.2+Math.random()*2.6}s`;
    p.style.setProperty('--drift',`${(Math.random()*2-1)*140}px`);
    p.style.setProperty('--spin',`${(Math.random()*2-1)*540}deg`);
    layer.appendChild(p);
    setTimeout(()=>p.remove(),7000);
  }
  setTimeout(()=>{
    layer.hidden=true;
    if(layer.parentElement!==document.body)document.body.appendChild(layer);
    if(banner&&banner.parentElement!==document.body)document.body.appendChild(banner);
  },7200);
}

/* ---------- mobile navigation drawer ---------- */
function openMobileDrawer(){
  const drawer=$('#mobile-drawer');
  const scrim=$('#mobile-drawer-scrim');
  if(drawer)drawer.classList.add('open');
  if(scrim)scrim.classList.add('open');
  const btn=$('#mobile-drawer-open');
  if(btn){btn.setAttribute('aria-expanded','true');btn.classList.add('is-open')}
}
function closeMobileDrawer(){
  const drawer=$('#mobile-drawer');
  const scrim=$('#mobile-drawer-scrim');
  if(drawer)drawer.classList.remove('open');
  if(scrim)scrim.classList.remove('open');
  const btn=$('#mobile-drawer-open');
  if(btn){btn.setAttribute('aria-expanded','false');btn.classList.remove('is-open')}
}
document.addEventListener('keydown',e=>{if(e.key==='Escape'){const drawer=$('#mobile-drawer');if(drawer&&drawer.classList.contains('open'))closeMobileDrawer()}});

/* ---------- extra activity tracking: search, chat, page view, queue ---------- */
async function boot(){
 const savedView=memory.get('tamilai-view','discover');
 if(typeof savedView==='string'&&savedView)state.view=savedView;
 /* Read (and consume) the sign-in round-trip latch before the first await:
    boot() starts synchronously, so this always beats the pageshow handler.
    Nothing else may start playback when the app opens or refreshes. */
 const loginReturn=consumeLoginReturn();
 loginReturnPending=loginReturn;
 runSplash();
 document.querySelectorAll('[data-set-tab]').forEach(b=>{if(!b.dataset.bound){b.dataset.bound='1'}});
 try{await hydrateDownloads()}catch{}
 await fetchSite();
  restoreNowPlaying();
  /* Guest limit restore: ask the server who this guest is. A guest who
     already reached the mandatory stage (previous visit/tab/refresh) gets
     the login requirement immediately; a signed-in user clears the record. */
  if(access.loggedIn||access.admin){
    if(!guestLoginSynced){guestLoginSynced=true;trackGuestAccess('login')}
    /* Only the login round trip may continue a song on its own; a plain
       open/refresh restores the song and the position but stays paused. */
    guestResumeAfterLogin(loginReturn);
  }else{
    /* Safety net: if the status call never settles the local mirror still has
       to arm, otherwise a guest on a flaky network would never see the gate. */
    setTimeout(()=>{guestSeeded=true},4000);
    fetchGuestAccess().then(d=>{
      if(d&&d.ok){
        guestLastShownStage=d.stage||0;
        if(d.blocked&&!d.converted){guestGateLocked=true;guestShowMandatory()}
      }
    });
  }
  warmStreamOrigin();
  watchStreamOrigins();
  warmHls();
 startFeaturedRotation();
 paintAvatar();
 paintHelp();
 paintSettingsAccount();
 checkStudio();
 finishPaypalReturn();
}
setInterval(()=>{if(!document.hidden)paintHelp()},120000);
/* A Studio session can appear after the page has already painted (a login in
   another tab, or a redirect from admin-login). Re-check so the unlock
   always lands without a manual refresh. */
function refreshAdminUnlock(){
  if(!unlockAdminAccess())return false;
  updateAccountChip();paintAvatar();updateFsPlanBadge();updateFsLyrics();applyPermissions();checkStudio();paintSettingsAccount();
  return true;
}
window.addEventListener('focus',refreshAdminUnlock);
/* Returning from the login page via bfcache/back: clear the gate-busy latch
   (Sign In intentionally suppresses the dismiss callback) and re-sync with
   the server so a completed login continues playback instead of re-popping. */
window.addEventListener('pageshow',()=>{
  guestGateBusy=false;
  /* boot() consumed the sign-in latch before its first await; take it here
     exactly once so a later bfcache restore can never replay it. */
  const pendingSignIn=loginReturnPending;
  loginReturnPending=false;
  if(access.loggedIn||access.admin){
    /* Coming back to the page never resumes on its own — only the round trip
       from the guest gate's Sign In button continues the paused song. */
    if(pendingSignIn)guestResumeAfterLogin(true);
    return;
  }
  // Always re-sync with the server on restore (bfcache/back-button safe):
  // blocked guests get the mandatory login again — exactly once, never in
  // a loop; other guests just re-seed their shown stage so no popup can
  // instant-refire (e.g. after returning from the sign-in page unsigned).
  fetchGuestAccess().then(d=>{
    if(d){
      guestLastShownStage=d.stage||0;
      if(d.blocked&&!d.converted){guestGateLocked=true;guestShowMandatory();return}
    }
    /* Backed out of the sign-in page without signing in and still under the
       limit: put the same song back on instead of reopening the popup they
       just left. The next 30s boundary raises the next one. */
    if(pendingSignIn&&!guestGateLocked&&state.currentId&&audio.paused&&!audio.ended){
      guestResumeAfterLogin(true);
    }
  });
});
window.addEventListener('storage',e=>{if(e.key==='adminSession'||e.key==='tamilAIStream_user')refreshAdminUnlock()});
/* The service worker is what actually makes a second visit instant: it keeps a
   client-side copy of the covers and of the code, so thumbnails no longer wait
   on the network at all (and cross-origin station artwork, which the HTTP
   cache policy cannot reach, is covered too). It registers only after the
   page has fully loaded so it never competes with first paint, the first
   scroll or the audio stream. No controllerchange reload is wired up here on
   purpose — reloading the page would cut the audio. */
function registerServiceWorker(){
  if(!('serviceWorker'in navigator))return;
  if(location.protocol!=='https:'&&location.hostname!=='localhost'&&location.hostname!=='127.0.0.1')return;
  const go=()=>{try{navigator.serviceWorker.register('/sw.js').catch(()=>{})}catch{}};
  if(document.readyState==='complete')setTimeout(go,2000);
  else window.addEventListener('load',()=>setTimeout(go,2000),{once:true});
}
registerServiceWorker();

boot();
window.addEventListener('tamilAIStream-content-synced',()=>fetchSite(true));
window.addEventListener('storage',e=>{if(e.key==='tamilAIStream_contentPulse')refreshContent()});
