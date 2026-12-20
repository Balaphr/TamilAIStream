'use strict';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=name=>`<svg aria-hidden="true"><use href="/assets/icons.svg#${name}"></use></svg>`;
/* Mirrors the site's rupee handling: the published settings once shipped the
   UTF-8 rupee sign decoded as CP1252 ("â‚¹"), which is truthy and so beat the
   `|| '₹'` fallbacks. Repair it, and always show ₹ for INR. */
const paySymbol=s=>{
  const raw=s?.paySymbol;
  const v=typeof raw==='string'?raw.trim():'';
  if(String(s?.payCurrency||'').toUpperCase()==='INR')return '\u20B9';
  if(!v)return '\u20B9';
  if(/^(?:â|Ã|Â)/.test(v)&&/(?:¹|‚|\u0082|Â¹)/.test(v))return '\u20B9';
  return v;
};
let csrf='',draft=null,publishedRevision=0,dirty=false,username='',currentTab='overview',editId=null,toastTimer,defaultStorageProvider='r2',itemAudioUpload=null,itemCoverUpload=null;
let lib={query:'',filter:'all',page:1,size:15};
/* Own Storage connection state for the Library's Own Storage section. Cached
   briefly so search/filter re-renders do not re-query the Worker. */
let ownStorageStatusCache=null,ownStorageStatusAt=0,ownStorageStatusLoading=null;
const selectedOwnIds=new Set();
/* Builder tabs — declared before boot() runs (boot is invoked mid-file);
   referencing this const earlier would throw a TDZ ReferenceError and leave
   the studio stuck on "Opening your studio…". */
const BUILDER_TABS=['overview','library','design','listeners','security','help','trash','settings','preferences','publish'];
const fallback='/assets/fallback-cover.jpg';
function notify(s){const el=$('#toast');el.textContent=s;el.classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('visible'),3800)}
function error(el,message){el.textContent=message;el.hidden=false}
function noError(el){el.hidden=true;el.textContent=''}
function bindImages(root=document){root.querySelectorAll('img').forEach(im=>{if(!im.dataset.bound){im.dataset.bound='1';im.addEventListener('error',()=>{if(!im.dataset.failed){im.dataset.failed='1';im.src=im.hasAttribute('data-logo')?'/assets/logo.svg':fallback}})}})}
async function api(path,opts={}){
 const method=opts.method||'GET',headers={...(opts.headers||{})};
 if(csrf)headers.Authorization=`Bearer ${csrf}`;
 let body=opts.body;if(body && !(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body)}
 const r=await fetch(path,{method,headers,body,cache:'no-store'});
 let data={};try{data=await r.json()}catch{}
 if(!r.ok){const err=new Error(data.error||`Request failed (${r.status})`);err.status=r.status;err.data=data;throw err}
 return data;
}
function applyBrand(s){
 $$('[data-name]').forEach(x=>x.textContent=s.brandName||'TamilAI');$$('[data-suffix]').forEach(x=>x.textContent=s.brandSuffix||'');
 $$('[data-logo]').forEach(x=>{x.dataset.failed='';x.src=s.logoUrl||'/assets/logo.svg'});bindImages();
}
function showAuth(configured=true){$('#startup').hidden=true;$('#studio-view').hidden=true;$('#auth-view').hidden=false;$('#setup-alert').hidden=configured;$('#login-form').hidden=!configured}
function showStudio(){$('#startup').hidden=true;$('#auth-view').hidden=true;$('#studio-view').hidden=false;$('#user-name').textContent=username+(roleLabel?` · ${roleLabel}`:'');renderAll();setTab(currentTab);updateTrashBadge()}
async function boot(){
 // Route precedence on refresh/direct-link: URL hash first, then the last
 // visited tab, then Overview. (The old list omitted 'security' entirely,
 // which is why refreshing from Security landed back on Home.)
 // Guarded: a routing hiccup must never strand the studio on the startup
 // screen — fall back to the saved tab / Overview instead.
 let bootRoute=null;
 try{bootRoute=parseBuilderRoute()}catch{}
 if(bootRoute)currentTab=bootRoute.tab;
 else{
  let savedTab=null;
  try{savedTab=localStorage.getItem('tamilai-tab')}catch{}
  if(typeof savedTab==='string'&&BUILDER_TABS.includes(savedTab))currentTab=savedTab;
 }
 try{
  const [session,publicData]=await Promise.all([api('/api/admin/session'),api('/api/site')]);applyBrand(publicData.settings);
  if(!session.authenticated){showAuth(session.configured);return}
  csrf=session.csrf;username=session.username;applySession(session);await loadDraft();
  if(bootRoute)applyRouteParams(bootRoute);
  showStudio();refreshBadges();
  if(bootRoute)restoreBuilderScroll();
 }catch(e){$('#startup').innerHTML='<span>Could not open the studio. Check your connection and refresh.</span>'}
}
async function loadDraft(){
 await api('/api/admin/r2-reconcile',{method:'POST',body:{}});
 try{
  const sync=await api('/api/admin/own-storage/reconcile',{method:'POST',body:{}});
  if(sync.movedItems)notify(`${sync.movedItems} item(s) linked to Own Storage Trash were removed from the live library.`);
 }catch(err){
  console.error('Own Storage Trash sync failed:',err.message);
  notify(`Own Storage sync failed: ${err.message}`);
 }
 const data=await api('/api/admin/draft');draft=data.draft;if(!Array.isArray(draft.movies))draft.movies=[];publishedRevision=data.publishedRevision;dirty=false;
}
let movieDraft=null;
$('#login-form').addEventListener('submit',async e=>{
 e.preventDefault();noError($('#login-error'));const form=e.currentTarget,button=form.querySelector('button[type=submit]');button.disabled=true;
 try{const data=await api('/api/admin/login',{method:'POST',body:{username:form.username.value,password:form.password.value}});csrf=data.csrf;username=data.username;applySession(data);form.password.value='';await loadDraft();showStudio()}
 catch(err){error($('#login-error'),err.message)}finally{button.disabled=false}
});
function draftState(){
 const el=$('#draft-indicator'),unpublished=dirty||draft.revision!==publishedRevision;
 el.classList.toggle('dirty',unpublished);el.innerHTML=`<i></i> ${dirty?'Unsaved changes':unpublished?'Unpublished changes':'All changes published'}`;
 if($('#publish-summary'))$('#publish-summary').innerHTML=`Draft revision <b>${draft.revision}</b> &nbsp;·&nbsp; Published revision <b>${publishedRevision}</b> &nbsp;·&nbsp; <b>${draft.items.filter(x=>x.enabled).length}</b> visible sounds${dirty?' &nbsp;·&nbsp; unsaved edits':''}`;
}
function markDirty(){dirty=true;draftState()}
async function saveDraft(showMessage=true){
 if(!dirty){if(showMessage)notify('Your draft is already saved.');return true}
 try{
  const result=await api('/api/admin/draft',{method:'PUT',body:draft});draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;draftState();
  if(showMessage)notify('Saved to draft. Publish to update your website.');return true;
 }catch(err){notify(err.message);return false}
}
async function publish(){
 const buttons=[$('#publish-now'),$('#publish-main')];buttons.forEach(x=>x.disabled=true);
 try{
  if(!await saveDraft(false))return;
  const result=await api('/api/admin/publish',{method:'POST',body:{revision:draft.revision}});publishedRevision=result.publishedRevision;dirty=false;draftState();renderOverview();if(currentTab==='design')renderDesign();notify('Published! Your website is up to date.');
  try{localStorage.setItem('tamilAIStream_contentPulse',String(Date.now()))}catch{}
 }catch(err){notify(err.message)}finally{buttons.forEach(x=>x.disabled=false)}
}
$('#save-draft').addEventListener('click',()=>saveDraft());$('#publish-now').addEventListener('click',publish);$('#publish-main').addEventListener('click',publish);
$('#r2-sync-library')?.addEventListener('click',async e=>{
 const button=e.currentTarget;button.disabled=true;
 try{
  const result=await api('/api/admin/r2-sync',{method:'POST',body:{}});
  draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;renderAll();
  updateTrashBadge();
  notify(`${result.added} R2 upload(s) added; ${result.removed||0} missing item(s) removed.`);
 }catch(err){notify(err.message)}finally{button.disabled=false}
});
/* Own Storage Sync — scans the connected Own Storage API and imports its songs
   into the separate Own Storage section. It never reads or writes Cloudflare
   R2 keys, records or listings, and the Worker skips anything already linked,
   so repeated runs never duplicate a song. */
async function runOwnStorageSync(button){
 if(!button)return;
 const label=button.textContent;button.textContent='Syncing…';button.disabled=true;
 try{
  if(dirty&&!await saveDraft(false))return;
  const result=await api('/api/admin/own-storage/sync',{method:'POST',body:{}});
  draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;
  renderAll();updateTrashBadge();
  const warnings=Array.isArray(result.warnings)?result.warnings:[];
  const extra=`${warnings.length?` ${warnings[0]}`:''}${result.truncated?` Run Own Storage Sync again to continue${Number(result.remaining)>0?` (${result.remaining} left)`:''}.`:''}`;
  notify((result.added
   ?`${result.added} Own Storage song(s) added; ${result.ownStorageItems} in the Own Storage section.`
   :'Own Storage is already up to date — no new songs found.')+extra);
 }catch(err){notify(err.message)}
 finally{button.disabled=false;if(button.isConnected)button.textContent=label}
}
/* setTab lives with the session/role helpers near the bottom of this file. */
function stats(){return {total:draft.items.length,visible:draft.items.filter(x=>x.enabled&&x.streamUrl).length,needs:draft.items.filter(x=>!x.streamUrl).length,songs:draft.items.filter(x=>x.mediaType==='song').length,featured:draft.items.filter(x=>x.featured&&x.enabled).length}}
async function renderOverview(){
 const c=stats();$('#sidebar-count').textContent=c.total;
 let liveStats=null;
 try{liveStats=(await api('/api/admin/analytics')).summary}catch{}
 const playing=liveStats?liveStats.online:0;
 const data=[
   ['Songs on the website',liveStats?liveStats.songs:c.songs,'recordings published','music'],
   ['FM stations live',liveStats?liveStats.stations:'—','radio channels','radio'],
   ['Members',liveStats?liveStats.members:'—','signed-in listeners','disc'],
   ['Online right now',playing,'listening this minute','spark'],
   ['Played today',liveStats?liveStats.playsToday:'—',liveStats?fmtDuration(liveStats.secondsToday)+' listened':'','upload'],
   ['Open help messages',liveStats?liveStats.helpOpen:'—','waiting for a reply','settings']
 ];
 $('#overview-stats').innerHTML=data.map(([a,b,sub,i])=>`<div class="stat"><div class="stat-top"><span>${a}</span>${icon(i)}</div><strong>${b}</strong><small>${sub}</small></div>`).join('');
 const extra=$('#overview-live');
 if(extra&&liveStats){
   extra.innerHTML=`<div class="live-strip">
     <div><b>${liveStats.memberSeconds?fmtDuration(liveStats.memberSeconds):'0s'}</b><small>members have listened</small></div>
     <div><b>${liveStats.guestSeconds?fmtDuration(liveStats.guestSeconds):'0s'}</b><small>from guests</small></div>
     <div><b>${liveStats.sections}</b><small>custom homepage rows</small></div>
     <div><b>${liveStats.upcoming}</b><small>upcoming teasers</small></div>
     <div><b>${liveStats.subsActive}</b><small>paid subscriptions</small></div>
     <button type="button" class="button button-outline compact" data-tab="listeners">Open listener dashboard</button>
   </div>`;
 }
 const badge=$('#help-badge');
 if(badge&&liveStats)badge.textContent=liveStats.helpOpen?String(liveStats.helpOpen):'';
 draftState();
}
function renderAll(){applyBrand(draft.settings);renderOverview();renderLibrary();if(!$('#design-view').hidden)renderDesign();draftState()}
function sourceTag(item){
 const x=item.testStatus;
 if(!item.streamUrl)return '<span class="source-tag warning">Needs URL</span>';
 if(x==='previously-tested-relay')return '<span class="source-tag relay" title="Previously tested through the fixed Node relay">Relay · tested earlier</span>';
 if(x==='previously-tested-hls')return '<span class="source-tag direct">HLS · tested earlier</span>';
 if(String(x).startsWith('previously-tested'))return '<span class="source-tag direct">Tested earlier</span>';
 return '<span class="source-tag">Not tested</span>';
}
function libraryItems(){
 let list=draft.items;const f=lib.filter,q=lib.query.toLocaleLowerCase().trim();
 if(f==='enabled')list=list.filter(x=>x.enabled);else if(f==='hidden')list=list.filter(x=>!x.enabled);else if(f==='needs-url')list=list.filter(x=>!x.streamUrl);else if(f==='featured')list=list.filter(x=>x.featured);else if(f==='radio'||f==='song')list=list.filter(x=>x.mediaType===f);
 if(q)list=list.filter(x=>`${x.name} ${x.category} ${x.description} ${x.id} ${x.sourceId}`.toLocaleLowerCase().includes(q));return list;
}
/* ---------- Library folders (Movies / FM / Songs / Recordings) ----------
   Canonical fields mirror the server: libraryCategory, parentMovieId,
   publishDestination. Client normalization keeps the UI consistent before
   publish; the Worker re-derives and enforces at publish time. */
function itemLibraryCategory(item){
 if(item.libraryCategory&&['movie','fm','song','recording'].includes(item.libraryCategory))return item.libraryCategory;
 if(item.mediaType!=='song')return 'fm';
 const dest=String(item.publishDestination||'');
 if(dest.startsWith('movie:'))return 'movie';
 if(dest==='recordings')return 'recording';
 if(item.parentMovieId)return 'movie';
 const inMovie=(draft.movies||[]).some(m=>(m.itemIds||[]).map(String).includes(String(item.id)));
 if(inMovie)return 'movie';
 if(/recording/i.test(item.category||''))return 'recording';
 return 'song';
}
function itemDestination(item){
 const dest=String(item.publishDestination||'');
 if(dest)return dest;
 const cat=itemLibraryCategory(item);
 if(cat==='movie'){const mid=item.parentMovieId||(draft.movies||[]).find(m=>(m.itemIds||[]).map(String).includes(String(item.id)))?.id||'';return mid?'movie:'+mid:'songs'}
 if(cat==='fm')return 'fm';
 if(cat==='recording')return 'recordings';
 if(item.sectionId)return 'section:'+item.sectionId;
 return 'songs';
}
function applyDestinationToItem(item,destination){
 const dest=String(destination||'songs');
 item.publishDestination=dest;
 if(dest.startsWith('movie:')){
   item.libraryCategory='movie';item.parentMovieId=dest.slice(6);
   const movie=(draft.movies||[]).find(m=>String(m.id)===item.parentMovieId);
   if(movie)item.movie=movie.title;
   delete item.sectionId;
 }else if(dest.startsWith('section:')){
   item.libraryCategory=item.mediaType==='song'?(item.libraryCategory==='recording'?'recording':'song'):'fm';
   item.parentMovieId='';item.sectionId=dest.slice(8);
 }else if(dest==='fm'){
   item.libraryCategory='fm';item.parentMovieId='';delete item.sectionId;
 }else{
   item.libraryCategory=dest==='recordings'?'recording':'song';item.parentMovieId='';delete item.sectionId;
 }
 return item;
}
function syncMembershipsFromItems(){
 if(!draft)return;
 const items=draft.items||[];
 if(!Array.isArray(draft.movies))draft.movies=[];
 if(!Array.isArray(draft.customSections))draft.customSections=[];
 for(const m of draft.movies){
   m.itemIds=items.filter(x=>itemDestination(x)==='movie:'+m.id).map(x=>String(x.id));
 }
 for(const s of draft.customSections){
   s.itemIds=items.filter(x=>itemDestination(x)==='section:'+s.id||String(x.sectionId||'')===String(s.id)).map(x=>String(x.id));
 }
}
const LIBRARY_FOLDER_DEFAULTS={movies:true,fm:true,songs:true,recordings:true};
let libraryFolderState={movieOpen:{}};
function libraryFolderOpen(key){
 if(libraryFolderState.movieOpen[key]!==undefined)return libraryFolderState.movieOpen[key];
 return LIBRARY_FOLDER_DEFAULTS[key]!==false;
}
function libraryMovieFolderKey(id){return 'movie:'+id}
function libraryRowHtml(x){
 const label=(x.audioStorageProvider==='own'||x.ownStorageFile)?ownStorageSongLabel(x):(x.name||'');
 return `<tr><td><div class="table-item"><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy"><div><b>${esc(label)}</b><small>${esc(x.sourceId?'APP ID '+x.sourceId:'CUSTOM ITEM')} ${x.featured?' · FEATURED':''}</small></div></div></td><td>${esc(x.category)}</td><td><div>${x.mediaType==='song'?'Song / recording':'Live radio'}</div><div style="margin-top:6px">${sourceTag(x)}</div></td><td><span class="visibility ${x.enabled?'visible':''}"><i></i>${x.enabled?'Visible':'Hidden'}</span></td><td><div class="row-actions"><button data-edit="${esc(x.id)}" title="Edit" aria-label="Edit ${esc(label)}">${icon('edit')}</button><button data-toggle="${esc(x.id)}" title="${x.enabled?'Hide':'Show'}" aria-label="${x.enabled?'Hide':'Show'} ${esc(label)}">${icon('eye')}</button><button data-delete="${esc(x.id)}" class="delete" title="Delete" aria-label="Delete ${esc(label)}">${icon('trash')}</button></div></td></tr>`;
}
function libraryFolderTable(title,subtitle,items,actionsHtml,open){
 const rows=items.length?items.map(libraryRowHtml).join(''):'<tr><td colspan="5" style="padding:22px;text-align:center;color:#a69aa4">No matching items in this folder.</td></tr>';
 return `<details class="library-panel" data-library-folder ${open?'open':''} style="margin-top:14px">
   <summary class="panel-top" style="cursor:pointer;list-style:none"><div><h2>${esc(title)}</h2><p>${subtitle}</p></div><span class="pill">${items.length} items</span></summary>
   <div style="display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px">${actionsHtml||''}</div>
   <div class="table-scroll"><table><thead><tr><th>ITEM</th><th>CATEGORY</th><th>TYPE / SOURCE</th><th>VISIBILITY</th><th>ACTIONS</th></tr></thead><tbody>${rows}</tbody></table></div>
 </details>`;
}
function libraryMovieFolderHtml(movie,all){
 const items=all.filter(x=>itemDestination(x)==='movie:'+movie.id);
 const open=libraryFolderOpen(libraryMovieFolderKey(movie.id));
 const subtitle=`${esc([movie.year,movie.genre].filter(Boolean).join(' · ')||'Movie collection')} — songs here appear only inside this movie on the website.`;
 return `<details class="library-panel" data-library-folder data-movie-folder="${esc(movie.id)}" ${open?'open':''} style="margin-top:14px;margin-left:18px">
   <summary class="panel-top" style="cursor:pointer;list-style:none"><div style="display:flex;gap:10px;align-items:center"><img class="round-thumb" src="${esc(movie.coverUrl||fallback)}" alt="" loading="lazy"><div><h2>${esc(movie.title)}</h2><p>${subtitle}</p></div></div><span class="pill">${items.length} tracks</span></summary>
   <div style="display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px"><button type="button" class="button button-primary compact" data-library-add-destination="movie:${esc(movie.id)}">Add song to ${esc(movie.title)}</button><button type="button" class="button button-outline compact" data-movie-edit="${esc(movie.id)}">Edit movie / thumbnail</button></div>
   <div class="table-scroll"><table><thead><tr><th>ITEM</th><th>CATEGORY</th><th>TYPE / SOURCE</th><th>VISIBILITY</th><th>ACTIONS</th></tr></thead><tbody>${items.length?items.map(libraryRowHtml).join(''):'<tr><td colspan="5" style="padding:22px;text-align:center;color:#a69aa4">No songs in this movie yet.</td></tr>'}</tbody></table></div>
 </details>`;
}
function renderLibrary(){
 if(!draft)return;const c=stats();
 syncMembershipsFromItems();
 $('#library-summary').innerHTML=`<span class="summary-chip"><b>${c.total}</b> total items</span><span class="summary-chip"><b>${c.visible}</b> visible</span><span class="summary-chip warn"><b>${c.needs}</b> need a URL</span><span class="summary-chip"><b>${c.featured}</b> featured</span>`;
 const all=libraryItems();
 const movies=(draft.movies||[]).slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
 const filtering=lib.query.trim()!==''||lib.filter!=='all';
 const movieSections=movies.map(m=>libraryMovieFolderHtml(m,all)).join('');
 const fmItems=all.filter(x=>itemLibraryCategory(x)==='fm');
 const songItems=all.filter(x=>itemLibraryCategory(x)==='song');
 const recordingItems=all.filter(x=>itemLibraryCategory(x)==='recording');
 const moviesFolder=`<details class="library-panel" data-library-folder ${libraryFolderOpen('movies')?'open':''} style="margin-top:14px">
   <summary class="panel-top" style="cursor:pointer;list-style:none"><div><h2>Movies</h2><p>One folder per movie. Songs stored here publish only inside that movie collection — never under general Songs or Recordings.</p></div><span class="pill">${movies.length} movies</span></summary>
   <div style="display:flex;gap:8px;flex-wrap:wrap;margin:0 0 6px"><button type="button" class="button button-outline compact" id="library-add-movie">Add movie</button></div>
   ${movieSections||'<p class="empty-note" style="margin:10px 0">No movies yet. Add a movie, then upload its songs into that folder.</p>'}
 </details>`;
 const host=$('#library-folders')||$('#library-body')?.closest('.library-panel');
 const html=`${moviesFolder}
   ${libraryFolderTable('FM','Live radio stations. These publish to the website FM section only.',fmItems,'<button type="button" class="button button-primary compact" data-library-add-destination="fm">Add FM station</button>',libraryFolderOpen('fm'))}
   ${libraryFolderTable('Songs','General songs. These publish to the website Songs section only (unless a homepage row is selected).',songItems,'<button type="button" class="button button-primary compact" data-library-add-destination="songs">Add song</button>',libraryFolderOpen('songs'))}
   ${libraryFolderTable('Recordings','Recordings publish to the website Recordings destination only.',recordingItems,'<button type="button" class="button button-outline compact" data-library-add-destination="recordings">Add recording</button>',libraryFolderOpen('recordings'))}`;
 if(host){
   if(host.id==='library-folders')host.innerHTML=html;
   else{const wrap=document.createElement('div');wrap.id='library-folders';wrap.innerHTML=html;host.replaceWith(wrap)}
 }
 const pag=$('#library-pagination');if(pag)pag.innerHTML=`<span>${all.length} matching items across folders${filtering?' (search/filter active)':''}</span>`;
 bindImages($('#library-folders'));$('#sidebar-count').textContent=c.total;
 renderOwnStorageLibrary();
}
/* ---------- Own Storage section in the Library ----------
   A separate listing for songs that live in Own Storage. Its sync button, its
   rows and its delete action only ever touch Own Storage files; Cloudflare R2
   items stay in the folders above. */
function ownStorageLibraryItems(){
 if(!draft||!Array.isArray(draft.items))return[];
 return draft.items.filter(x=>x.audioStorageProvider==='own'||isOwnStorageUrl(x.streamUrl||''));
}
function ensureOwnStorageStatus(){
 if(ownStorageStatusCache&&Date.now()-ownStorageStatusAt<30000)return Promise.resolve(ownStorageStatusCache);
 if(ownStorageStatusLoading)return ownStorageStatusLoading;
 ownStorageStatusLoading=(async()=>{
  try{ownStorageStatusCache=await api('/api/admin/own-storage/status')}
  catch(err){ownStorageStatusCache={status:'error',configured:false,error:err.message}}
  ownStorageStatusAt=Date.now();ownStorageStatusLoading=null;
  renderOwnStorageLibrary();
  return ownStorageStatusCache;
 })();
 return ownStorageStatusLoading;
}
   function ownStorageSongLabel(x){
    const file=x.ownStorageFile||{};
    const id=String(x.audioObjectId||file.objectId||'');
    const clean=value=>String(value||'').replace(/\\/g,'/').split('/').pop().replace(/\.[^.]+$/,'').replace(/^\d{10,}[-_ ]*/,'').trim();
    for(const source of [x.name,file.name]){
     const base=clean(source);
     if(!base||base===id||/^\d{4,}$/.test(base)||/^[0-9a-f]{16,}$/i.test(base)||/^[A-Za-z0-9_-]{32,}$/.test(base)||base.toLowerCase()==='upload')continue;
     return base;
    }
    return clean(x.name)||'Own Storage song';
   }
   function ownStorageRowHtml(x){
    const file=x.ownStorageFile||{};
    const objectId=x.audioObjectId||file.objectId||'';
    const folder=x.storagePath||file.path||'';
    const primary=x.movie||x.category||'-';
    const label=ownStorageSongLabel(x);
    return `<tr>
     <td><div class="table-item"><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy"><div><b>${esc(label)}</b><small>${esc(objectId)}</small></div></div></td>
     <td><div>${esc(primary)}</div>${folder&&folder!==primary?`<div style="margin-top:6px"><small>${esc(folder)}</small></div>`:''}</td>
     <td><span class="source-tag direct">Own Storage</span></td>
     <td><span class="visibility ${x.enabled?'visible':''}"><i></i>${x.enabled?'Visible':'Hidden'}</span></td>
     <td><div class="row-actions"><button data-edit="${esc(x.id)}" title="Edit" aria-label="Edit ${esc(label)}">${icon('edit')}</button><button data-toggle="${esc(x.id)}" title="${x.enabled?'Hide':'Show'}" aria-label="${x.enabled?'Hide':'Show'} ${esc(label)}">${icon('eye')}</button><button data-delete="${esc(x.id)}" class="delete" title="Delete" aria-label="Delete ${esc(label)}">${icon('trash')}</button></div></td>
    </tr>`;
   }
function renderOwnStorageLibrary(){
 const host=$('#own-storage-library');if(!host)return;
 if(!ownStorageStatusCache){
  host.innerHTML=`<div class="library-panel own-storage-panel"><div class="panel-top"><div><h2>Own Storage</h2><p>Checking the Own Storage connection…</p></div></div></div>`;
  ensureOwnStorageStatus();return;
 }
 const status=ownStorageStatusCache;
 const connected=status.status==='connected';
 const items=ownStorageLibraryItems();
 const notice=status.status==='error'
  ?`<p class="form-error" role="alert">${esc(status.error||'Own Storage could not be checked.')}</p>`
  :'';
 const head=`<div class="panel-top"><div><h2>Own Storage</h2><p>Songs synced from your connected Own Storage API — original names, folders and metadata kept as they are. Sync, edit and delete here never touch Cloudflare R2 files, folders or listings.</p></div><div class="own-storage-actions"><span class="pill ${connected?'coral':'muted'}">${connected?'Connected':'Disconnected'}</span><button type="button" class="button button-outline compact" data-own-storage-sync ${connected?'':'disabled'}>Own Storage Sync</button></div></div>`;
 if(!connected){
  host.innerHTML=`<div class="library-panel own-storage-panel">${head}${notice}<p class="empty-note" style="padding-bottom:15px">Connect Own Storage in <b>Settings → Storage</b>, then run <b>Own Storage Sync</b> to scan its songs into this section.</p></div>`;
  bindImages(host);return;
 }
   const validIds = new Set(items.map(x=>String(x.id)));
  for(const id of [...selectedOwnIds]){ if(!validIds.has(id)) selectedOwnIds.delete(id); }
  const selectedCount = items.filter(x=>selectedOwnIds.has(String(x.id))).length;
  const allChecked = items.length>0 && selectedCount===items.length;
  const bulkBar = items.length ? `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 10px">
    <label class="check-row" style="margin:0"><input type="checkbox" id="own-select-all" ${allChecked?'checked':''}><span>Select all</span></label>
    <span class="pill muted" id="own-selected-count">${selectedCount} selected</span>
    <button type="button" class="button button-outline danger compact" id="own-delete-selected" ${selectedCount?'':'disabled'}>Delete selected</button>
  </div>` : '';
  const rows=items.length
   ?items.map(ownStorageRowHtml).join('')
   :'<tr><td colspan="5"><p class="empty-note">No Own Storage songs synced yet. Run <b>Own Storage Sync</b> to scan every song the connected Own Storage API reports.</p></td></tr>';
  host.innerHTML=`<div class="library-panel own-storage-panel">${head}${notice}${bulkBar}<div class="table-scroll"><table><thead><tr><th>OWN STORAGE SONG</th><th>MOVIE / FOLDER</th><th>SOURCE</th><th>VISIBILITY</th><th>ACTIONS</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
 bindImages(host);
}
async function updateTrashBadge(){
 const badge=$('#trash-badge');if(!badge||!csrf)return;
 let count=0;
 try{
  const status=await api('/api/admin/own-storage/status');
  if(status.configured){const own=await api('/api/admin/own-storage/trash');count+=(own.items||[]).length}
 }catch(err){console.error('Could not refresh Own Storage Trash count:',err)}
 try{const data=await api('/api/admin/trash');count+=(Array.isArray(data.items)?data.items.length:0)}
 catch(err){console.error('Could not refresh the Builder Trash count:',err)}
 badge.textContent=count?String(count):'';badge.hidden=!count;
}
async function renderTrash(){
 const host=$('#trash-content');if(!host)return;
 host.innerHTML='<p class="empty-note">Loading Trash…</p>';
 try{
  let storageStatus={configured:false,defaultProvider:'r2'},ownTrashError='';
  try{storageStatus=await api('/api/admin/own-storage/status')}
  catch(err){ownTrashError=err.message}
  let ownItems=[];
  if(storageStatus.configured){
   try{
    const own=await api('/api/admin/own-storage/trash');ownItems=Array.isArray(own.items)?own.items:[];
    if(own.changed){
     const latest=await api('/api/admin/draft');draft=latest.draft;publishedRevision=latest.publishedRevision;dirty=false;
     renderOverview();renderLibrary();
    }
   }
   catch(err){ownTrashError=err.message}
  }
  const data=await api('/api/admin/trash'),items=Array.isArray(data.items)?data.items:[];
  $('#trash-summary').textContent=`${items.length} Builder item${items.length===1?'':'s'} in Trash · R2 and Own Storage files are retained until permanent deletion`;
  $('#trash-delete-all').disabled=!items.length;
  const badge=$('#trash-badge'),total=items.length+ownItems.length;badge.textContent=total?String(total):'';badge.hidden=!total;
  const builderTable=items.length?`<div class="library-panel"><div class="table-scroll"><table><thead><tr><th>DELETED ITEM</th><th>STORAGE FILES</th><th>DELETED</th><th>ACTIONS</th></tr></thead><tbody>${items.map(entry=>{
   const files=Array.isArray(entry.files)?entry.files:[];
   const filesLabel=files.length?files.map(file=>{
    const storage=file.provider==='own'?(file.inProviderTrash===false?'still stored in Own Storage':'in Own Storage Trash'):'in Cloudflare R2';
    return `${file.role==='audio'?'Audio':'Thumbnail'} ${file.permanentlyDeleted?'permanently deleted':file.missing?'missing':storage}`;
   }).join(' · '):'No uploaded media linked';
   const unavailable=files.some(file=>file.missing||file.permanentlyDeleted);
   const deletedAt=entry.deletedAt?new Date(entry.deletedAt).toLocaleString():'—';
   return `<tr><td><div class="table-item"><img src="${esc(entry.item?.coverUrl||fallback)}" alt="" loading="lazy"><div><b>${esc(entry.item?.name||'Deleted item')}</b><small>${esc(entry.item?.mediaType==='song'?'Song':'Station')} · ${esc(entry.source==='r2-external-delete'?'R2 file removed externally':'Moved to Trash')}</small></div></div></td><td>${esc(filesLabel)}${entry.missingAudio?' · unavailable':''}</td><td>${esc(deletedAt)}</td><td><div class="row-actions"><button class="button button-outline compact" data-trash-restore="${esc(entry.id)}" ${unavailable?'disabled title="Restore is unavailable because a linked file is missing or permanently deleted."':''}>Restore</button><button class="button button-outline danger compact" data-trash-purge="${esc(entry.id)}">Delete permanently</button></div></td></tr>`;
  }).join('')}</tbody></table></div></div>`:'<div class="library-panel" style="padding:20px"><p class="empty-note">No Builder items are in Trash.</p></div>';
  const ownTable=storageStatus.configured?`<div class="library-panel"><div class="panel-top"><div><h2>Own Storage Trash</h2><p>Files deleted outside this Builder. Restore or permanently delete them here.</p></div><button type="button" class="button button-outline danger compact" id="own-storage-trash-empty" ${ownItems.length?'':'disabled'}>Delete all permanently</button></div><div class="table-scroll"><table><thead><tr><th>FILE</th><th>CATEGORY</th><th>SIZE</th><th>DELETED</th><th>ACTIONS</th></tr></thead><tbody>${ownItems.length?ownItems.map(file=>`<tr><td>${esc(file.name)}<small>${esc(file.objectId)}</small></td><td>${esc(file.category||'—')}</td><td>${file.size?`${(file.size/1024/1024).toFixed(2)} MB`:'—'}</td><td>${file.deletedAt?esc(new Date(file.deletedAt).toLocaleString()):'—'}</td><td><div class="row-actions"><button class="button button-outline compact" data-own-trash-restore="${esc(file.objectId)}">Restore</button><button class="button button-outline danger compact" data-own-trash-purge="${esc(file.objectId)}">Delete permanently</button></div></td></tr>`).join(''):'<tr><td colspan="5"><p class="empty-note">Own Storage Trash is empty.</p></td></tr>'}</tbody></table></div></div>`:'';
  host.innerHTML=`${builderTable}${ownTrashError?`<p class="form-error" role="alert">Could not load Own Storage Trash: ${esc(ownTrashError)}</p>`:''}${ownTable}`;
 }catch(err){host.innerHTML=`<p class="form-error" role="alert">${esc(err.message)}</p>`}
}
$('#library-search').addEventListener('input',e=>{lib.query=e.target.value;lib.page=1;renderLibrary();writeBuilderRoute('library')});
$('#library-filter').addEventListener('change',e=>{lib.filter=e.target.value;lib.page=1;renderLibrary();writeBuilderRoute('library')});
function uuid(){return 'item-'+(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12))}
function editItem(id,defaultType='radio',presetDestination=''){
 const x=id?draft.items.find(a=>a.id===id):null;editId=x?.id||null;
 $('#item-dialog-title').textContent=x?`Edit ${x.mediaType==='song'?'song':'station'}`:defaultType==='song'?'Add a song':'Add to your library';
 $('#item-name-label').textContent=x?.mediaType==='song'||defaultType==='song'?'Song title':'Name';
   $('#item-name').value=(x?((x.audioStorageProvider==='own'||x.ownStorageFile)?ownStorageSongLabel(x):x.name||''):'')||'';$('#item-category').value=x?.category||'';$('#item-description').value=x?.description||'';
 $('#item-type').value=x?.mediaType||defaultType;$('#item-format').value=x?.format||'direct';$('#item-url').value=x?.streamUrl||'';$('#item-cover').value=x?.coverUrl||'';$('#item-lyrics').value=x?.lyrics||'';
 const currentAudioProvider=x?.audioStorageProvider||(isR2MediaUrl(x?.streamUrl||'')?'r2':isOwnStorageUrl(x?.streamUrl||'')?'own':'');
 $('#item-storage-provider').value=x?currentAudioProvider:'';
 itemAudioUpload=null;itemCoverUpload=null;
 $('#item-artist').value=x?.artist||'';$('#item-movie').value=x?.movie||'';$('#item-director').value=x?.director||'';$('#item-singer').value=x?.singer||'';
 $('#item-language').value=x?.language||'Tamil';$('#item-genre').value=x?.genre||'Love';$('#item-year').value=x?.year||'';$('#item-decade').value=x?.decade||'';$('#item-duration').value=x?.duration||'';
 toggleSongFields();
 $('#item-enabled').checked=x?x.enabled:true;$('#item-featured').checked=x?x.featured:false;$('#item-rank').value=x?.featuredRank??100;
 $('#category-options').innerHTML=[...new Set(draft.items.map(y=>y.category))].sort().map(v=>`<option value="${esc(v)}"></option>`).join('');
 $('#item-cover-preview').dataset.failed='';$('#item-cover-preview').src=x?.coverUrl||fallback;
 $('#original-source').hidden=!x?.originalUrl;$('#original-value').textContent=x?.originalUrl||'';
 $('#original-note').textContent=x?.sourceNote||'Reference URL was not independently verified.';
 $('#use-original').disabled=!x?.originalUrl?.startsWith('https://');
 fillSectionPicker(x?x.sectionId:'');
 const destProvider=document.getElementById('item-storage-provider-destination');if(destProvider)destProvider.value=currentAudioProvider||'';
 const destPath=document.getElementById('item-storage-path');if(destPath)destPath.value=x?.storagePath||'';
 bulkQueue=[];bulkBatchId=0;renderBulkQueue();
 document.getElementById('item-zip-upload').value='';document.getElementById('item-audio-multi-upload').value='';document.getElementById('item-batch-cover-upload').value='';
 document.getElementById('item-batch-cover').value='';
 fillPublishLocation(x,presetDestination);
 $('#item-audio-upload').value='';$('#item-cover-upload').value='';noError($('#item-error'));bindImages($('#item-dialog'));$('#item-dialog').showModal();
}
$('#add-item').addEventListener('click',()=>editItem(null));
$('#add-song').addEventListener('click',()=>editItem(null,'song'));
$('#item-type').addEventListener('change',toggleSongFields);
function toggleSongFields(){
 const isSong=$('#item-type').value==='song';
 $$('.song-only').forEach(el=>{el.hidden=!isSong});
 $('#item-name-label').textContent=isSong?'Song title':'Name';
 $('#item-dialog-title').textContent=editId?`Edit ${isSong?'song':'station'}`:isSong?'Add a song':'Add to your library';
 if(isSong&&!$('#item-category').value)$('#item-category').value=$('#item-language').value||'Tamil';
 $('#item-artist').required=isSong&&!editId;
 $('#item-movie').required=isSong&&!editId;
}
$('#item-cover').addEventListener('input',e=>{$('#item-cover-preview').dataset.failed='';$('#item-cover-preview').src=e.target.value||fallback});
$('#item-url').addEventListener('change',e=>{if(/\.m3u8(?:[?#]|$)/i.test(e.target.value))$('#item-format').value='hls'});
$('#use-original').addEventListener('click',()=>{const x=draft.items.find(a=>a.id===editId);if(x?.originalUrl?.startsWith('https://')){$('#item-url').value=x.originalUrl;$('#item-format').value=/\.m3u8(?:[?#]|$)/i.test(x.originalUrl)?'hls':'direct';notify('Reference URL added. Test it before publishing.')}});
function isHttpsOrLocal(s){return !s||s.startsWith('https://')||/^\/(api\/media|uploads|radio|assets)\//.test(s)}
function isR2MediaUrl(value){try{const url=new URL(value,location.origin);return url.origin===location.origin&&url.pathname.startsWith('/api/media/')}catch{return false}}
function isOwnStorageUrl(value){try{const url=new URL(value);return url.origin==='https://tamil-storage.tamilai.stream'&&url.pathname.startsWith('/api/media/')}catch{return false}}
function ownStorageObjectId(value){try{if(!isOwnStorageUrl(value))return'';return decodeURIComponent(new URL(value).pathname.slice('/api/media/'.length).replace(/\/+$/,''))}catch{return''}}
function mediaStorageDetails(url,upload,oldUrl,oldProvider,oldObjectId,selectedProvider){
 if(upload&&upload.url===url)return{provider:upload.provider,objectId:upload.objectId||''};
 if(oldUrl&&url===oldUrl)return{provider:oldProvider||(isR2MediaUrl(url)?'r2':isOwnStorageUrl(url)?'own':'external'),objectId:oldObjectId||ownStorageObjectId(url)};
 if(selectedProvider==='own'&&isOwnStorageUrl(url))return{provider:'own',objectId:ownStorageObjectId(url)};
 if(selectedProvider==='r2'&&isR2MediaUrl(url))return{provider:'r2',objectId:''};
 return{provider:'external',objectId:''};
}
let itemSaveAndPublish=false;
$('#item-form').addEventListener('submit',async e=>{
 e.preventDefault();const err=$('#item-error');noError(err);const old=draft.items.find(x=>x.id===editId);
 if(!editId&&bulkQueue.length){const ok=await saveBulkQueue({publish:itemSaveAndPublish,err});itemSaveAndPublish=false;const nEl=document.getElementById('item-name'),cEl=document.getElementById('item-category');if(nEl)nEl.required=true;if(cEl)cEl.required=true;toggleSongFields();if(ok)$('#item-dialog').close();return}
 const url=$('#item-url').value.trim(),cover=$('#item-cover').value.trim(),enabled=$('#item-enabled').checked;
 if(enabled&&!url){error(err,'Add a working HTTPS stream or audio URL before showing this item.');return}
 if(!isHttpsOrLocal(url)||!isHttpsOrLocal(cover)){error(err,'Use HTTPS or an uploaded file. Raw HTTP links cannot play on an HTTPS site.');return}
 const mediaType=$('#item-type').value;
 const selectedProvider=$('#item-storage-provider').value;
 const audioStorage=mediaStorageDetails(url,itemAudioUpload,old?.streamUrl,old?.audioStorageProvider,old?.audioObjectId,selectedProvider);
 const coverStorage=mediaStorageDetails(cover,itemCoverUpload,old?.coverUrl,old?.coverStorageProvider,old?.coverObjectId,selectedProvider);
 if(mediaType==='song'&&!old&&!selectedProvider){error(err,'Choose Cloudflare R2 or Own Storage before adding a song.');return}
 if(mediaType==='song'&&!old&&audioStorage.provider!==selectedProvider){error(err,`Upload the song to the selected ${selectedProvider==='own'?'Own Storage':'Cloudflare R2'} provider before adding it.`);return}
 if(mediaType==='song'&&!old&&cover&&coverStorage.provider!==selectedProvider){error(err,'Upload the thumbnail to the same storage provider selected for this song.');return}
 const songMetadata=mediaType==='song'?{
  artist:$('#item-artist').value.trim(),
  movie:$('#item-movie').value.trim(),
  director:$('#item-director').value.trim(),
  singer:$('#item-singer').value.trim(),
  language:$('#item-language').value,
  genre:$('#item-genre').value,
  year:$('#item-year').value?Number($('#item-year').value):null,
  decade:$('#item-decade').value,
  duration:$('#item-duration').value.trim()
 }:{};
 if(mediaType==='song'&&!old&&(!songMetadata.artist||!songMetadata.movie)){error(err,'Add the artist and movie for this song.');return}
 const rank=Number($('#item-rank').value);if(!Number.isInteger(rank)||rank<0||rank>9999){error(err,'Featured order must be a whole number from 0 to 9999.');return}
 const item={id:old?.id||uuid(),sourceId:old?.sourceId||'',name:$('#item-name').value.trim(),category:$('#item-category').value.trim(),description:$('#item-description').value.trim(),streamUrl:url,originalUrl:old?.originalUrl||'',coverUrl:cover,audioStorageProvider:audioStorage.provider,audioObjectId:audioStorage.objectId,coverStorageProvider:coverStorage.provider,coverObjectId:coverStorage.objectId,lyrics:$('#item-lyrics').value.slice(0,5000),mediaType,format:$('#item-format').value,enabled,featured:$('#item-featured').checked,featuredRank:rank,testStatus:old&&old.streamUrl===url?old.testStatus:url?'admin-added':'needs-url',sourceNote:old?.sourceNote||'Added by the administrator; not independently tested.',...songMetadata};
 if(!item.name||!item.category){error(err,'Name and category are required.');return}
 // Mandatory Website Display Location (exact destination, clamped to type).
 // New items must choose one; edits fall back to the item's existing home.
 const destSel=$('#item-publish-location')?.value||'';
 if(!old&&!destSel){error(err,'Choose a Website Display Location (a movie folder, FM, Songs, Recordings, or a homepage row).');return}
 const destination=destSel||itemDestination(old||item);
 if(old&&!destSel&&old.publishDestination)item.publishDestination=old.publishDestination;
 applyDestinationToItem(item,destination);
 if(item.mediaType==='song'&&item.libraryCategory==='movie'){
   const movie=(draft.movies||[]).find(m=>String(m.id)===item.parentMovieId);
   if(movie&&!songMetadata.movie)songMetadata.movie=movie.title;
   item.movie=songMetadata.movie||movie?.title||item.movie||'';
 }
 const destPathVal=document.getElementById('item-storage-path')?.value.trim()||'';
 if(destPathVal)item.storagePath=sanitizeStoragePath(destPathVal,item.audioStorageProvider==='own'?'songs':'audio');
 else delete item.storagePath;
 if(old)draft.items[draft.items.findIndex(x=>x.id===old.id)]=item;else draft.items.unshift(item);
 syncMembershipsFromItems();
 markDirty();const button=$('#item-save');button.disabled=true;
 const ok=await saveDraft();button.disabled=false;
 if(ok){
   $('#item-dialog').close();renderOverview();renderLibrary();renderMovies();
   if(itemSaveAndPublish){itemSaveAndPublish=false;await publish()}
   else notify(item.mediaType==='song'?'Song saved to draft. Publish when ready.':'Saved to draft. Publish when ready.');
 }
 else error(err,'Could not save. Check the URL format and try again.');
});
function uploadCategoryFor(kind){
 if(kind!=='audio')return 'thumbnail';
 const type=document.getElementById('item-type');
 return type&&type.value==='song'?'song':'fm';
}
function showUploadProgress(label){
 const box=document.getElementById('upload-progress'),text=document.getElementById('upload-progress-label'),bar=document.getElementById('upload-progress-bar');
 if(!box)return;
 box.hidden=false;if(text)text.textContent=label;if(bar)bar.value=0;
}
function setUploadProgress(pct){
 const bar=document.getElementById('upload-progress-bar');if(bar)bar.value=Math.max(0,Math.min(100,pct));
}
function hideUploadProgress(){
 const box=document.getElementById('upload-progress');if(box)box.hidden=true;
}
function uploadWithProgress(path,formData,onProgress){
 return new Promise((resolve,reject)=>{
  const xhr=new XMLHttpRequest();
  xhr.open('POST',path);
  if(csrf)xhr.setRequestHeader('Authorization',`Bearer ${csrf}`);
  xhr.upload.onprogress=e=>{if(e.lengthComputable&&onProgress)onProgress(Math.min(99,Math.round(e.loaded/e.total*100)))};
  xhr.onload=()=>{
   let data={};try{data=JSON.parse(xhr.responseText)}catch{}
   if(xhr.status>=200&&xhr.status<300){if(onProgress)onProgress(100);resolve(data);return}
   const err=new Error(data.error||`Request failed (${xhr.status})`);err.status=xhr.status;err.data=data;reject(err);
  };
  xhr.onerror=()=>reject(new Error('The upload could not reach the server. Check your connection and try again.'));
  xhr.onabort=()=>reject(new Error('The upload was cancelled.'));
  xhr.send(formData);
 });
}
function sanitizeStoragePath(raw,fallback){
 const parts=String(raw||'').replace(/\\/g,'/').split('/').map(s=>s.trim().replace(/[^a-zA-Z0-9._-]+/g,'-')).filter(s=>s&&s!=='.'&&s!=='..');
 const joined=parts.join('/').slice(0,120);
 return joined||fallback;
}
async function uploadFile(file,kind,provider=defaultStorageProvider,destinationPath=''){
 if(!file||file.size===0)throw new Error('No file selected or the file is empty.');
 const limit=kind==='audio'?50*1024*1024:8*1024*1024;
 if(file.size>limit)throw new Error(kind==='audio'?'Audio files must be 50 MB or smaller.':'Images must be 8 MB or smaller.');
 const category=uploadCategoryFor(kind);
  if(provider==='own'){
   const body=new FormData();body.append('category',category);body.append('filename',file.name||'upload');body.append('file',file);
   return uploadWithProgress('/api/admin/own-storage/upload',body,setUploadProgress);
  }
 if(provider!=='r2')throw new Error('Choose Cloudflare R2 or Own Storage before uploading.');
 const baseFolder=kind==='audio'?'audio':'albums';
 const folder=sanitizeStoragePath(destinationPath,baseFolder)||baseFolder;
  const body=new FormData();body.append('folder',folder);body.append('category',category);body.append('filename',file.name||'upload');body.append('file',file);
  return uploadWithProgress('/api/upload',body,setUploadProgress);
}

/* ---------- AI song upload: ZIP extraction + metadata detection ---------- */
const BULK_MAX_FILES=50,BULK_MAX_ENTRY_BYTES=50*1024*1024,BULK_MAX_TOTAL_BYTES=200*1024*1024;
const AUDIO_EXT_RE=/\.(mp3|wav|ogg|oga|aac|m4a|flac|opus|webm)$/i;
let bulkQueue=[];let bulkBatchId=0;
function bulkAudioMime(name){
 const ext=(name.split('.').pop()||'').toLowerCase();
 return {mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',oga:'audio/ogg',aac:'audio/aac',m4a:'audio/mp4',flac:'audio/flac',opus:'audio/ogg',webm:'audio/webm'}[ext]||'application/octet-stream';
}
async function inflateRaw(bytes){
 if(typeof DecompressionStream==='undefined')throw new Error('This browser cannot unzip deflated entries. Re-zip with Store compression or use another browser.');
 const ds=new DecompressionStream('deflate-raw');
 const stream=new Blob([bytes]).stream().pipeThrough(ds);
 return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function extractZipAudioFiles(zipFile){
 const buf=new Uint8Array(await zipFile.arrayBuffer());
 const view=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
 let eocd=-1;
 for(let i=buf.length-22;i>=0;i--){if(view.getUint32(i,true)===0x06054b50){eocd=i;break}}
 if(eocd<0)throw new Error('Not a valid ZIP archive.');
 const count=view.getUint16(eocd+10,true);
 let off=view.getUint32(eocd+16,true);
 const decoder=new TextDecoder('utf-8');
 const files=[];let total=0;
 for(let n=0;n<count;n++){
  if(off+46>buf.length||view.getUint32(off,true)!==0x02014b50)break;
  const method=view.getUint16(off+10,true);
  const compSize=view.getUint32(off+20,true);
  const uncompSize=view.getUint32(off+24,true);
  const nameLen=view.getUint16(off+28,true);
  const extraLen=view.getUint16(off+30,true);
  const commentLen=view.getUint16(off+32,true);
  const localOff=view.getUint32(off+42,true);
  const rawName=decoder.decode(buf.subarray(off+46,off+46+nameLen));
  off+=46+nameLen+extraLen+commentLen;
  const name=rawName.replace(/\\/g,'/');
  if(!name||name.endsWith('/')||name.startsWith('/')||name.split('/').includes('..'))continue;
  if(!AUDIO_EXT_RE.test(name))continue;
  if(uncompSize>BULK_MAX_ENTRY_BYTES)throw new Error(`"${name}" is larger than 50 MB.`);
  total+=uncompSize;
  if(total>BULK_MAX_TOTAL_BYTES)throw new Error('ZIP contents exceed the 200 MB bulk limit.');
  if(files.length>=BULK_MAX_FILES)throw new Error(`ZIP contains more than ${BULK_MAX_FILES} audio files.`);
  if(localOff+30>buf.length||view.getUint32(localOff,true)!==0x04034b50)continue;
  const lName=view.getUint16(localOff+26,true),lExtra=view.getUint16(localOff+28,true);
  const dataStart=localOff+30+lName+lExtra;
  const comp=buf.subarray(dataStart,dataStart+compSize);
  let data;
  if(method===0)data=new Uint8Array(comp);
  else if(method===8)data=await inflateRaw(comp);
  else continue;
  if(data.length>BULK_MAX_ENTRY_BYTES)throw new Error(`"${name}" is larger than 50 MB.`);
  const baseName=name.split('/').pop();
  files.push(new File([data],baseName,{type:bulkAudioMime(baseName),lastModified:zipFile.lastModified||Date.now()}));
 }
 if(!files.length)throw new Error('No audio files found inside that ZIP.');
 return files;
}
function decodeTagText(bytes,encoding){
 try{
  if(encoding===1)return new TextDecoder('utf-16').decode(bytes).replace(/\u0000+$/,'').trim();
  if(encoding===2)return new TextDecoder('utf-16be').decode(bytes).replace(/\u0000+$/,'').trim();
  if(encoding===3)return new TextDecoder('utf-8').decode(bytes).replace(/\u0000+$/,'').trim();
  return new TextDecoder('windows-1252').decode(bytes).replace(/\u0000+$/,'').trim();
 }catch{return ''}
}
async function readId3Tags(file){
 try{
  const head=new Uint8Array(await file.slice(0,1024*1024).arrayBuffer());
  if(!(head[0]===73&&head[1]===68&&head[2]===51))return{};
  const size=((head[6]&127)<<21)|((head[7]&127)<<14)|((head[8]&127)<<7)|(head[9]&127);
  const body=head.subarray(10,Math.min(head.length,10+size));
  const out={};let pos=0;
  while(pos+10<=body.length){
   const id=new TextDecoder().decode(body.subarray(pos,pos+4));
   if(!/^[A-Z0-9]{4}$/.test(id))break;
   const sz=(body[pos+4]<<24)|(body[pos+5]<<16)|(body[pos+6]<<8)|body[pos+7];
   if(sz<=0||pos+10+sz>body.length)break;
   const payload=body.subarray(pos+10,pos+10+sz);
   if(payload.length>1){const text=decodeTagText(payload.subarray(1),payload[0]);if(text)out[id]=text}
   pos+=10+sz;
  }
  return{title:out.TIT2||'',artist:out.TPE1||'',album:out.TALB||'',composer:out.TCOM||'',genre:out.TCON||'',year:(out.TYER||out.TDRC||'').match(/\d{4}/)?.[0]||''};
 }catch{return{}}
}
async function readVorbisTags(file){
 try{
  const head=new Uint8Array(await file.slice(0,512*1024).arrayBuffer());
  const dec=new TextDecoder('utf-8',{fatal:false});
  const out={};
  const indexOfSeq=(needle,from=0)=>{outer:for(let i=from;i+needle.length<=head.length;i++){for(let j=0;j<needle.length;j++)if(head[i+j]!==needle[j])continue outer;return i}return -1};
  const parseComment=(block)=>{
   if(block.length<8)return;
   const dv=new DataView(block.buffer,block.byteOffset,block.byteLength);
   let p=dv.getUint32(0,true);
   const vendorLen=dv.getUint32(4,true);p+=4+vendorLen;
   if(p+4>block.length)return;
   let count=dv.getUint32(p,true);p+=4;
   for(let i=0;i<count&&p+4<=block.length;i++){
    const l=dv.getUint32(p,true);p+=4;if(p+l>block.length)break;
    const kv=dec.decode(block.subarray(p,p+l));p+=l;
    const eq=kv.indexOf('=');if(eq>0)out[kv.slice(0,eq).toLowerCase()]=kv.slice(eq+1).trim();
   }
  };
  const flacAt=indexOfSeq([0x66,0x4c,0x61,0x43]);
  if(flacAt>=0){
   let off=flacAt+4;
   while(off+4<=head.length){
    const last=head[off]&128,type=head[off]&127;
    const len=(head[off+1]<<16)|(head[off+2]<<8)|head[off+3];
    if(type===4)parseComment(head.subarray(off+4,off+4+len));
    off+=4+len;if(last)break;
   }
  }else{
   const marker=[0x03,0x76,0x6f,0x72,0x62,0x69,0x73];
   const at=indexOfSeq(marker);
   if(at>=0){
    const block=head.subarray(at,Math.min(head.length,at+256*1024));
    const dv=new DataView(block.buffer,block.byteOffset,block.byteLength);
    let p=7;
    if(p+4<=block.length){
     const vendorLen=dv.getUint32(p,true);p+=4+vendorLen;
     if(p+4<=block.length){
      let count=dv.getUint32(p,true);p+=4;
      for(let i=0;i<count&&p+4<=block.length;i++){
       const l=dv.getUint32(p,true);p+=4;if(p+l>block.length)break;
       const kv=dec.decode(block.subarray(p,p+l));p+=l;
       const eq=kv.indexOf('=');if(eq>0)out[kv.slice(0,eq).toLowerCase()]=kv.slice(eq+1).trim();
      }
     }
    }
   }
  }
  return{title:out.title||'',artist:out.artist||'',album:out.album||'',composer:out.composer||'',singer:out.performer||out.artist||'',genre:out.genre||'',year:(out.date||out.year||'').match(/\d{4}/)?.[0]||''};
 }catch{return{}}
}
async function detectSongMetadata(file){
 const intel=window.AIAutomation?.parseFilenameIntelligence?window.AIAutomation.parseFilenameIntelligence(file.name):{};
 const isFlacOrOgg=/\.(flac|ogg|oga|opus)$/i.test(file.name);
 const isMp3=/\.mp3$/i.test(file.name);
 const [id3,vorbis]=await Promise.all([
  isMp3?readId3Tags(file).catch(()=>({})):Promise.resolve({}),
  isFlacOrOgg?readVorbisTags(file).catch(()=>({})):Promise.resolve({})
 ]);
 const tagTitle=id3.title||vorbis.title||'';
 const tagArtist=id3.artist||vorbis.artist||'';
 const tagAlbum=id3.album||vorbis.album||'';
 const tagComposer=id3.composer||vorbis.composer||'';
 let durationSec=0,hash='';
 try{
  if(window.AIAutomation?.extractAudioMetadata){const m=await window.AIAutomation.extractAudioMetadata(file);durationSec=m.duration||0;hash=m.hash||''}
 }catch{}
 if(!durationSec){
  try{
   const url=URL.createObjectURL(file);const a=document.createElement('audio');a.preload='metadata';
   durationSec=await new Promise(res=>{const to=setTimeout(()=>res(0),4000);a.onloadedmetadata=()=>{clearTimeout(to);res(Number.isFinite(a.duration)?Math.round(a.duration):0)};a.onerror=()=>{clearTimeout(to);res(0)};a.src=url});
   URL.revokeObjectURL(url);
  }catch{}
 }
 const fmtDur=s=>{if(!s||!Number.isFinite(s)||s<=0)return'';const m=Math.floor(s/60);const ss=Math.round(s%60);return m+':'+String(ss===60?0:ss).padStart(2,'0')};
 const genreAllowed=['Love','Action','Comedy','Emotional','Devotional'];
 const rawGenre=id3.genre||vorbis.genre||intel.genre||'';
 const genre=genreAllowed.find(g=>g.toLowerCase()===String(rawGenre).toLowerCase().replace(/[()]/g,''))||'';
 const langAllowed=['Tamil','Hindi','Telugu','Malayalam'];
 const language=langAllowed.find(l=>l.toLowerCase()===String(intel.language||'').toLowerCase())||'';
 let existingMatches=[];
 try{
  if(window.AIAutomation?.detectDuplicates){
   const probe={title:tagTitle||intel.title||'',artist:tagArtist||intel.artist||'',movie:tagAlbum||intel.movie||'',hash,duration:durationSec};
   existingMatches=window.AIAutomation.detectDuplicates(probe,draft.items||[]).slice(0,2);
  }
 }catch{}
 return{
  title:tagTitle||intel.title||'',artist:tagArtist||intel.artist||'',movie:tagAlbum||intel.movie||'',
  director:tagComposer||'',singer:vorbis.singer||tagArtist||'',
  duration:fmtDur(durationSec),durationSec,year:String(id3.year||vorbis.year||intel.year||'').match(/\d{4}/)?.[0]||'',
  language,genre,hash,existingMatches
 };
}


$('#item-audio-upload').addEventListener('change',async e=>{try{const provider=$('#item-storage-provider').value;if(!provider)throw new Error('Choose Cloudflare R2 or Own Storage before uploading.');showUploadProgress('Uploading audio…');const __f=e.target.files[0];const out=await uploadFile(__f,'audio',provider,document.getElementById('item-storage-path')?.value||'');itemAudioUpload={url:out.url,provider,objectId:out.objectId||'',filename:out.filename||''};$('#item-url').value=out.url;$('#item-format').value='direct';notify('Audio uploaded. Save this item to your draft.');try{const md=await detectSongMetadata(__f);const fillOnly=(id,val)=>{const el=document.getElementById(id);if(el&&!el.value&&val)el.value=val};fillOnly('item-artist',md.artist);fillOnly('item-movie',md.movie);fillOnly('item-director',md.director);fillOnly('item-singer',md.singer);fillOnly('item-year',md.year);fillOnly('item-duration',md.duration);if(md.language){const el=document.getElementById('item-language');if(el&&!el.value)el.value=md.language}if(md.genre){const el=document.getElementById('item-genre');if(el&&!el.value)el.value=md.genre}const nameEl=document.getElementById('item-name');if(nameEl&&!nameEl.value){const label=(md.title||String(out.filename||'').replace(/\.[^.]+$/,'').replace(/^\d{10,}[-_ ]*/,'').trim());if(label)nameEl.value=label}}catch{}}catch(err){error($('#item-error'),err.message)}finally{hideUploadProgress();e.target.value=''}});
/* ---------- bulk queue, publish location, destination sync ---------- */
function syncDestinationProvider(from){
 const dest=document.getElementById('item-storage-provider-destination');
 const orig=document.getElementById('item-storage-provider');
 if(!dest||!orig)return;
 if(from==='dest'){orig.value=dest.value}
 else{dest.value=orig.value||''}
}
function selectedStorageProvider(){
 const dest=document.getElementById('item-storage-provider-destination');
 const orig=document.getElementById('item-storage-provider');
 return dest?.value||orig?.value||'';
}
function fillPublishLocation(item,presetDestination=''){
 const sel=document.getElementById('item-publish-location');
 if(!sel)return;
 const sections=(draft.customSections||[]).slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
 const movies=(draft.movies||[]).slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
 const isSongType=$('#item-type')?.value==='song';
 let current='';
 if(item)current=itemDestination(item);
 else if(presetDestination)current=presetDestination;
 // Mandatory exact destination — no "automatic" escape hatch for new items.
 sel.innerHTML='<option value="">Choose where this appears on the website…</option>'
  +(movies.length?'<optgroup label="Movies">'+movies.map(m=>`<option value="movie:${esc(m.id)}">Movies → ${esc(m.title)}</option>`).join('')+'</optgroup>':'')
  +'<optgroup label="Library">'
  +'<option value="fm">FM</option>'
  +'<option value="songs">Songs</option>'
  +'<option value="recordings">Recordings</option>'
  +'</optgroup>'
  +(sections.length?'<optgroup label="Homepage rows">'+sections.map(s=>`<option value="section:${esc(s.id)}">Homepage row → ${esc(s.title)}</option>`).join('')+'</optgroup>':'');
 // Clamp type-incompatible preselections (radio can't be a movie/song dest).
 if(current==='fm'&&isSongType)current='';
 if(current&&current!=='fm'&&!isSongType)current='fm';
 if(current&&![...sel.options].some(o=>o.value===current))current='';
 sel.value=current;
 const s2=document.getElementById('item-section');if(s2)s2.value=current.startsWith('section:')?current.slice(8):'';
}
function readPublishLocation(){
 const sel=document.getElementById('item-publish-location');
 const val=sel?sel.value:'';
 const sectionSel=document.getElementById('item-section');
 if(val.startsWith('section:')){const id=val.slice(8);if(sectionSel)sectionSel.value=id;return{sectionId:id,movieId:'',destination:val}}
 if(val.startsWith('movie:')){if(sectionSel)sectionSel.value='';return{sectionId:'',movieId:val.slice(6),destination:val}}
 if(sectionSel)sectionSel.value='';
 return{sectionId:'',movieId:'',destination:val};
}
function effectiveDestinationFor(item){
 // Clamp the selected destination to the item type (radio => fm only).
 const sel=document.getElementById('item-publish-location');
 let dest=sel?sel.value:'';
 const isSong=item.mediaType==='song';
 if(!isSong)return 'fm';
 if(dest==='fm'||!dest)return 'songs';
 return dest;
}
async function addFilesToBulkQueue(fileList,sourceLabel){
 const provider=selectedStorageProvider();
 if(!provider){notify('Choose Cloudflare R2 or Own Storage in Storage Destination first.');return}
 const batch=++bulkBatchId;
 const err=$('#item-error');
 try{
  showUploadProgress(sourceLabel?`Preparing ${sourceLabel}...`:'Reading songs...');
  const entries=[];
  for(const file of fileList){
   const md=await detectSongMetadata(file);
   entries.push({id:'q'+Date.now().toString(36)+Math.random().toString(36).slice(2,7),file,meta:md,coverUrl:'',coverUpload:null,status:'ready'});
  }
  if(batch!==bulkBatchId)return;
  bulkQueue=bulkQueue.concat(entries);
  renderBulkQueue();
  const dupCount=entries.filter(e=>e.meta.existingMatches&&e.meta.existingMatches.length).length;
  notify(`${entries.length} song(s) queued for review.${dupCount?` ${dupCount} possible duplicate(s) flagged.`:''} Edit detected fields, then Save to draft or Save & Publish.`);
 }catch(ex){error(err,ex.message||'Could not read those files.')}
 finally{hideUploadProgress()}
}
function renderBulkQueue(){
 const box=document.getElementById('bulk-queue');
 const list=document.getElementById('bulk-queue-list');
 const count=document.getElementById('bulk-queue-count');
 const note=document.getElementById('bulk-queue-note');
 if(!box||!list)return;
 box.hidden=!bulkQueue.length;
 if(count)count.textContent=bulkQueue.length?`${bulkQueue.length} queued`:'';
 if(note)note.textContent=bulkQueue.length?'Detected fields are editable. Blank means not detected — nothing was invented. Thumbnails stay manual.':'';
 const langOpts=m=>['Tamil','Hindi','Telugu','Malayalam'].map(l=>`<option ${m.language===l?'selected':''} value="${l}">${l}</option>`).join('');
 const genreOpts=m=>['Love','Action','Comedy','Emotional','Devotional'].map(g=>`<option ${m.genre===g?'selected':''} value="${g}">${g}</option>`).join('');
 list.innerHTML=bulkQueue.map((q,idx)=>{
  const m=q.meta||{};
  const dup=q.meta.existingMatches&&q.meta.existingMatches.length?`<p class="faint" style="color:#b7791f">Possible duplicate in library: ${q.meta.existingMatches.map(x=>esc(x.name||x.title||'existing song')).join(', ')}. If the uploaded file matches, that song is updated instead of duplicated.</p>`:'';
  return `<div class="bulk-row" data-bulk-index="${idx}" style="border:1px solid var(--border);border-radius:12px;padding:12px;margin-top:10px">
   <div style="display:flex;justify-content:space-between;gap:10px;align-items:center"><b>${esc(q.file.name)}</b><span class="faint">${esc(m.duration||'duration unknown')}</span></div>
   ${dup}
   <div class="form-grid" style="margin-top:8px">
    <label class="field">Song title<input data-bulk-field="title" value="${esc(m.title||'')}" maxlength="140" placeholder="Not detected"></label>
    <label class="field">Artist<input data-bulk-field="artist" value="${esc(m.artist||'')}" maxlength="120" placeholder="Not detected"></label>
    <label class="field">Movie<input data-bulk-field="movie" value="${esc(m.movie||'')}" maxlength="140" placeholder="Not detected"></label>
    <label class="field">Music director<input data-bulk-field="director" value="${esc(m.director||'')}" maxlength="120" placeholder="Not detected"></label>
    <label class="field">Singer<input data-bulk-field="singer" value="${esc(m.singer||'')}" maxlength="120" placeholder="Not detected"></label>
    <label class="field">Duration<input data-bulk-field="duration" value="${esc(m.duration||'')}" maxlength="8" placeholder="3:45"></label>
    <label class="field">Language<select data-bulk-field="language"><option value="">Not detected</option>${langOpts(m)}</select></label>
    <label class="field">Genre<select data-bulk-field="genre"><option value="">Not detected</option>${genreOpts(m)}</select></label>
    <label class="field">Year<input data-bulk-field="year" value="${esc(m.year||'')}" maxlength="4" inputmode="numeric" placeholder="Not detected"></label>
    <label class="field full">Thumbnail (manual)<div class="field-row"><input data-bulk-cover type="text" value="${esc(q.coverUrl||'')}" placeholder="HTTPS image URL, or upload below"><label class="upload-button">Upload image<input data-bulk-cover-upload type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden></label></div><small>Never auto-generated. Empty uses the shared batch thumbnail or default cover.</small></label>
   </div>
   <div style="display:flex;gap:8px;margin-top:8px"><button type="button" class="button button-outline compact" data-bulk-remove>Remove</button><span class="faint" data-bulk-status>${esc(q.status||'')}</span></div>
  </div>`;
 }).join('');
 list.querySelectorAll('[data-bulk-field]').forEach(input=>{
  input.addEventListener('input',()=>{
   const row=input.closest('[data-bulk-index]');if(!row)return;
   const q=bulkQueue[Number(row.dataset.bulkIndex)];if(!q)return;
   q.meta[input.dataset.bulkField]=input.value;
  });
 });
 list.querySelectorAll('[data-bulk-cover]').forEach(input=>{
  input.addEventListener('input',()=>{
   const row=input.closest('[data-bulk-index]');if(!row)return;
   const q=bulkQueue[Number(row.dataset.bulkIndex)];if(!q)return;
   q.coverUrl=input.value.trim();q.coverUpload=null;
  });
 });
 list.querySelectorAll('[data-bulk-cover-upload]').forEach(input=>{
  input.addEventListener('change',async ()=>{
   const file=input.files[0];if(!file)return;
   const row=input.closest('[data-bulk-index]');if(!row)return;
   const q=bulkQueue[Number(row.dataset.bulkIndex)];if(!q)return;
   try{
    const provider=selectedStorageProvider();if(!provider)throw new Error('Choose a storage provider first.');
    showUploadProgress('Uploading thumbnail...');
    const out=await uploadFile(file,'image',provider,document.getElementById('item-storage-path')?.value||'');
    q.coverUpload={url:out.url,provider,objectId:out.objectId||''};q.coverUrl=out.url;
    const urlInput=row.querySelector('[data-bulk-cover]');if(urlInput)urlInput.value=out.url;
    notify('Thumbnail uploaded for this song.');
   }catch(ex){notify(ex.message||'Thumbnail upload failed.')}
   finally{hideUploadProgress();input.value=''}
  });
 });
 list.querySelectorAll('[data-bulk-remove]').forEach(btn=>{
  btn.addEventListener('click',()=>{
   const row=btn.closest('[data-bulk-index]');if(!row)return;
   bulkQueue.splice(Number(row.dataset.bulkIndex),1);renderBulkQueue();
  });
 });
}

async function saveBulkQueue({publish:doPublish=false,err}={}){ /* bulk-save */
 const provider=selectedStorageProvider();
 if(!provider){error(err,'Choose Cloudflare R2 or Own Storage in Storage Destination before saving queued songs.');return false}
 const destPath=sanitizeStoragePath(document.getElementById('item-storage-path')?.value||'',provider==='own'?'songs':'audio');
 const batchCover=document.getElementById('item-batch-cover')?.value.trim()||'';
 const loc=readPublishLocation();
 const bulkDestination=loc.destination||'songs';
 if(!loc.destination){error(err,'Choose a Website Display Location for the queued songs (a movie folder, Songs, Recordings, or a homepage row).');return false}
 let saved=0,updated=0;const failures=[];
 try{
  showUploadProgress('Uploading queued songs...');
  for(const [i,q] of bulkQueue.entries()){
   try{
    setUploadProgress(Math.round(i/Math.max(1,bulkQueue.length)*100));
    if(!q.meta.title||!q.meta.artist||!q.meta.movie)throw new Error(`"${q.file.name}" needs title, artist and movie — fill the blank fields before saving.`);
    const out=await uploadFile(q.file,'audio',provider,destPath);
    const coverUrl=q.coverUrl||batchCover||'';
    const coverStorage=mediaStorageDetails(coverUrl,q.coverUpload||null,'','','',provider);
    if(coverUrl&&coverStorage.provider!==provider)throw new Error(`Thumbnail for "${q.file.name}" must be uploaded to the selected provider or left empty.`);
    let existing=null;
    if(q.meta.hash)existing=draft.items.find(x=>x.mediaType==='song'&&x.sourceHash===q.meta.hash)||null;
    if(!existing&&out.objectId)existing=draft.items.find(x=>x.mediaType==='song'&&x.audioObjectId===out.objectId&&x.audioStorageProvider===provider)||null;
    if(!existing&&q.meta.existingMatches&&q.meta.existingMatches[0])existing=draft.items.find(x=>x.mediaType==='song'&&x.id===q.meta.existingMatches[0].id)||null;
    const item={...(existing||{}),id:existing?.id||uuid(),sourceId:existing?.sourceId||'',name:q.meta.title,category:q.meta.language||'Tamil',description:existing?.description||'',streamUrl:out.url,originalUrl:existing?.originalUrl||'',coverUrl,audioStorageProvider:provider,audioObjectId:out.objectId||out.key||'',coverStorageProvider:coverStorage.provider,coverObjectId:coverStorage.objectId,lyrics:existing?.lyrics||'',mediaType:'song',format:'direct',enabled:true,featured:existing?!!existing.featured:false,featuredRank:existing?.featuredRank??100,testStatus:'admin-added',sourceNote:'Added via AI bulk upload; metadata reviewed by admin.',artist:q.meta.artist,movie:q.meta.movie,director:q.meta.director||'',singer:q.meta.singer||'',language:q.meta.language||'Tamil',genre:q.meta.genre||'Love',year:q.meta.year?Number(q.meta.year):null,decade:existing?.decade||'',duration:q.meta.duration||'',storagePath:destPath,sourceHash:q.meta.hash||existing?.sourceHash||''};
    applyDestinationToItem(item,bulkDestination);
    if(existing){draft.items[draft.items.findIndex(x=>x.id===existing.id)]=item;updated++}
    else{draft.items.unshift(item);saved++}
   }catch(ex){failures.push(ex.message||('Failed: '+q.file.name))}
  }
 }finally{hideUploadProgress()}
 if(!saved&&!updated){error(err,failures.join(' '));return false}
 syncMembershipsFromItems();
 markDirty();
 const ok=await saveDraft(false);
 if(!ok){error(err,'Files were uploaded but the draft could not be saved. Your library is unchanged — try Save again.');return false}
 bulkQueue=[];renderBulkQueue();
 renderOverview();renderLibrary();renderMovies();
 if(failures.length)notify('Some files could not be saved: '+failures.join('; '));
 if(doPublish){await publish();notify(`${saved} new song(s) published${updated?`, ${updated} updated`:''}.`)}
 else notify(`${saved} song(s) saved to draft${updated?`, ${updated} updated (no duplicates)`:''}. Publish when ready.`);
 return true;
}
/* bulk intake + destination wiring */
document.getElementById('item-zip-upload')?.addEventListener('change',async e=>{
 const zip=e.target.files[0];if(!zip)return;
 try{
  if(zip.size>250*1024*1024)throw new Error('ZIP is larger than 250 MB.');
  showUploadProgress('Extracting songs from ZIP...');
  const files=await extractZipAudioFiles(zip);
  await addFilesToBulkQueue(files,'ZIP archive');
 }catch(ex){error($('#item-error'),ex.message||'Could not read that ZIP.')}
 finally{hideUploadProgress();e.target.value=''}
});
document.getElementById('item-audio-multi-upload')?.addEventListener('change',async e=>{
 const files=[...e.target.files].filter(f=>AUDIO_EXT_RE.test(f.name)||/^audio\//.test(f.type||''));
 if(files.length)await addFilesToBulkQueue(files,'selected songs');
 e.target.value='';
});
document.getElementById('item-batch-cover-upload')?.addEventListener('change',async e=>{
 const file=e.target.files[0];if(!file)return;
 try{
  const provider=selectedStorageProvider();if(!provider)throw new Error('Choose a storage provider in Storage Destination first.');
  showUploadProgress('Uploading batch thumbnail...');
  const out=await uploadFile(file,'image',provider,document.getElementById('item-storage-path')?.value||'');
  document.getElementById('item-batch-cover').value=out.url;
  notify('Batch thumbnail uploaded. Queued songs without their own thumbnail will use it.');
 }catch(ex){notify(ex.message||'Batch thumbnail upload failed.')}
 finally{hideUploadProgress();e.target.value=''}
});
document.getElementById('item-storage-provider-destination')?.addEventListener('change',()=>syncDestinationProvider('dest'));
document.getElementById('item-storage-provider')?.addEventListener('change',()=>syncDestinationProvider('orig'));
function relaxSingleSongRequired(){
 // Bulk saves don't use the single-song Name/Category/Artist/Movie fields; don't
 // let native validation silently block submission while a queue is present.
 const relax=!!bulkQueue.length;
 const nameEl=document.getElementById('item-name'),catEl=document.getElementById('item-category');
 const artistEl=document.getElementById('item-artist'),movieEl=document.getElementById('item-movie');
 if(nameEl)nameEl.required=!relax;
 if(catEl)catEl.required=!relax;
 if(artistEl)artistEl.required=!relax&&$('#item-type').value==='song'&&!editId;
 if(movieEl)movieEl.required=!relax&&$('#item-type').value==='song'&&!editId;
}
document.getElementById('item-save-publish')?.addEventListener('click',()=>{
 itemSaveAndPublish=true;
 relaxSingleSongRequired();
 document.getElementById('item-form').requestSubmit();
});
document.getElementById('item-save')?.addEventListener('click',()=>{itemSaveAndPublish=false;relaxSingleSongRequired()});

$('#item-cover-upload').addEventListener('change',async e=>{try{const provider=$('#item-storage-provider').value;if(!provider)throw new Error('Choose Cloudflare R2 or Own Storage before uploading.');showUploadProgress('Uploading thumbnail…');const out=await uploadFile(e.target.files[0],'image',provider,document.getElementById('item-storage-path')?.value||'');itemCoverUpload={url:out.url,provider,objectId:out.objectId||''};$('#item-cover').value=out.url;$('#item-cover-preview').dataset.failed='';$('#item-cover-preview').src=out.url;notify('Thumbnail uploaded. Save this item to your draft.')}catch(err){error($('#item-error'),err.message)}finally{hideUploadProgress();e.target.value=''}});
$('#export-draft').addEventListener('click',()=>{const blob=new Blob([JSON.stringify(draft,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='tamilai-draft-backup.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);notify('Draft exported. Back up uploaded files separately.')});
$('#import-draft').addEventListener('change',async e=>{
 const file=e.target.files[0];if(!file)return;
 try{if(file.size>4*1024*1024)throw new Error('Backup is too large (maximum 4 MB).');if(!confirm('Replace the current draft with this backup? Your live site will not change until you publish.'))return;
 const data=JSON.parse(await file.text());if(!data.settings||!Array.isArray(data.items))throw new Error('This is not a valid TamilAI backup.');data.revision=draft.revision;const old=draft;draft=data;markDirty();if(!await saveDraft()){draft=old;dirty=false;draftState();throw new Error('Import failed validation. Your previous draft was kept.')}renderAll();notify('Backup imported to draft. Publish when ready.');
 }catch(err){notify(err.message||'Invalid backup file.')}finally{e.target.value=''}
});
function field(key,label,opts={}){
 const val=draft.settings[key]??'',cl=opts.full?'field full':'field';
 if(opts.textarea)return `<label class="${cl}">${esc(label)}<textarea data-setting="${key}" maxlength="${opts.max||350}">${esc(val)}</textarea>${opts.hint?`<small>${esc(opts.hint)}</small>`:''}</label>`;
 if(opts.color)return `<label class="${cl}">${esc(label)}<span class="color-row"><input type="color" data-setting="${key}" value="${esc(val)}"><code data-color-label="${key}">${esc(val)}</code></span></label>`;
 if(opts.upload)return `<div class="${cl}"><label for="setting-${key}">${esc(label)}</label><div class="field-row"><input id="setting-${key}" data-setting="${key}" value="${esc(val)}" placeholder="HTTPS image URL or upload"><label class="upload-button">Upload<input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-settings-upload="${key}" hidden></label></div><small>HTTPS image or JPG, PNG, WebP, GIF upload.</small></div>`;
 return `<label class="${cl}">${esc(label)}<input data-setting="${key}" value="${esc(val)}" maxlength="${opts.max||100}" ${opts.type?`type="${opts.type}"`:''}>${opts.hint?`<small>${esc(opts.hint)}</small>`:''}</label>`;
}
function sectionEditor(id,index){
 const key=id+'Section',s=draft.settings[key],label={featured:'Featured carousel',radio:'Stations',songs:'Songs & recordings'}[id];
 return `<div class="section-editor"><div class="section-editor-head"><label class="check-row"><input type="checkbox" data-section-visible="${id}" ${s.visible?'checked':''}><b>${label}</b></label><div class="move"><button type="button" data-move-section="${id}:up" aria-label="Move ${label} up" ${index===0?'disabled':''}>${icon('up')}</button><button type="button" data-move-section="${id}:down" aria-label="Move ${label} down" ${index===2?'disabled':''}>${icon('down')}</button></div></div><div class="form-grid"><label class="field">Eyebrow<input data-section="${id}:eyebrow" maxlength="80" value="${esc(s.eyebrow)}"></label><label class="field">Title<input data-section="${id}:title" maxlength="100" value="${esc(s.title)}"></label><label class="field full">Subtitle<input data-section="${id}:subtitle" maxlength="180" value="${esc(s.subtitle)}"></label></div></div>`;
}
function renderDesign(){
 if(!draft)return;
 const s=draft.settings;
 $('#design-content').innerHTML=`<div class="design-layout"><div class="design-stack">
 <div class="design-panel"><div class="panel-top"><div><h2>Brand & identity</h2><p>Make the website instantly yours.</p></div>${icon('spark')}</div><div class="form-grid">${field('brandName','Brand name',{max:80})}${field('brandSuffix','Brand suffix',{max:30})}${field('brandTagline','Logo tagline',{max:80})}${field('pageTitle','Browser title',{max:150})}${field('logoUrl','Website logo',{full:true,upload:true})}${field('accentColor','Accent colour',{color:true})}${field('backgroundColor','Background colour',{color:true})}${field('themeColor','Browser theme colour',{color:true})}${field('metaDescription','Search engine description',{full:true,max:200})}${field('faviconUrl','Browser tab icon (favicon)',{full:true,upload:true})}</div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Homepage hero</h2><p>The first thing your listeners see.</p></div><label class="check-row"><input type="checkbox" data-setting="heroEnabled" ${s.heroEnabled?'checked':''}><b>Show hero</b></label></div><div class="form-grid">${field('heroEyebrow','Eyebrow text',{max:100})}${field('heroButton','Play button label',{max:60})}${field('heroTitle','Hero headline',{full:true,textarea:true,max:150,hint:'A new line appears as a line break.'})}${field('heroDescription','Hero description',{full:true,textarea:true,max:350})}${field('heroImage','Hero background image',{full:true,upload:true})}${field('heroExploreButton','Explore button label',{max:50})}${field('announcement','Top announcement',{max:120})}</div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Homepage sections</h2><p>Show, hide, rename, and reorder the sections.</p></div>${icon('grid')}</div>${s.sectionOrder.map((id,i)=>sectionEditor(id,i)).join('')}</div>
 <details class="design-panel"><summary><b>Navigation & website labels</b> <span class="details-hint">Edit menus and on-page text</span></summary><div class="form-grid detail-fields">${field('navDiscover','Discover menu label',{max:40})}${field('navRadio','Radio menu label',{max:40})}${field('navSongs','Songs menu label',{max:40})}${field('navFavorites','Favourites menu label',{max:40})}${field('navDownloads','Sidebar downloads label',{max:40})}${field('welcomeEyebrow','Welcome eyebrow',{max:100})}${field('searchPlaceholder','Search placeholder',{max:100})}${field('welcomeTitle','Welcome heading',{max:80})}${field('welcomeAccent','Welcome heading accent',{max:80})}${field('moodHits','Hits menu label',{max:60})}${field('moodOnline','Online menu label',{max:60})}${field('moodDevotional','Devotional menu label',{max:60})}${field('moodAir','AIR menu label',{max:60})}${field('sidebarPromoTitle','Sidebar card title',{max:100})}${field('sidebarPromoButton','Sidebar card button',{max:50})}${field('sidebarPromoText','Sidebar card description',{full:true,max:160})}${field('stripLabel','Music strip heading',{max:100})}${field('stripOne','Music strip label 1',{max:50})}${field('stripTwo','Music strip label 2',{max:50})}${field('stripThree','Music strip label 3',{max:50})}${field('stripEnd','Music strip ending',{max:100})}${field('footerStudioLabel','Studio link label',{max:50})}</div></details>
 <details class="design-panel"><summary><b>Player, menus &amp; system text</b> <span class="details-hint">Every remaining label on the website</span></summary><div class="form-grid detail-fields">${field('sideMusicLabel','Sidebar heading 1',{max:40})}${field('sideMoodLabel','Sidebar heading 2',{max:40})}${field('sidebarStudioLabel','Sidebar studio link',{max:50})}${field('studioLinkLabel','Top bar studio button',{max:40})}${field('topStatusLabel','Top bar status',{max:60})}${field('todayChipLabel','Header chip',{max:60})}${field('heroStampTop','Hero stamp top line',{max:40})}${field('heroStampBottom','Hero stamp bottom line',{max:40})}${field('playerKickerIdle','Player kicker (idle)',{max:50})}${field('playerIdleTitle','Player idle title',{max:80})}${field('playerIdleSubtitle','Player idle subtitle',{max:100})}${field('playerReadyLabel','Player ready badge',{max:40})}${field('playerConnectingLabel','Player connecting badge',{max:40})}${field('playerLiveLabel','Radio on-air badge',{max:40})}${field('playerPlayingLabel','Song playing badge',{max:40})}${field('playerPausedLabel','Paused badge',{max:40})}${field('playerLiveTimeLabel','Live duration label',{max:20})}${field('loadMoreLabel','Show more button',{max:60})}${field('viewAllLabel','View all link',{max:40})}${field('allSoundsLabel','All filter pill',{max:40})}${field('viewsRadioTitle','All stations page title',{max:60})}${field('viewsSongsTitle','Songs page title',{max:60})}${field('viewsFavoritesTitle','Favourites page title',{max:60})}${field('favoritesEyebrow','Favourites eyebrow',{max:40})}${field('favoritesSubtitle','Favourites subtitle',{max:160})}${field('searchEyebrow','Search eyebrow',{max:40})}${field('searchResultsTitle','Search heading prefix',{max:40})}${field('searchSubtitle','Search subtitle',{max:160})}${field('emptyFavoritesTitle','Empty favourites title',{max:60})}${field('emptyFavoritesText','Empty favourites text',{max:160})}${field('emptySearchTitle','Empty search title',{max:60})}${field('emptySearchText','Empty search text',{max:160})}${field('socialInstagramLabel','Instagram link label',{max:30})}${field('socialYoutubeLabel','YouTube link label',{max:30})}${field('socialEmailLabel','Email link label',{max:30})}</div></details>
  
 <div class="design-panel"><div class="panel-top"><div><h2>Who can listen &amp; how</h2><p>Free mode gives every signed-in member the whole library, lyrics and no ads. Paid mode turns the three plans into the gate.</p></div><span class="panel-icon">✧</span></div>
 <div class="form-grid"><label class="field">Access model<select data-setting="accessMode"><option value="free" ${String(s.accessMode||'paid')==='free'?'selected':''}>Free for members — no ads, no reminders</option><option value="paid" ${String(s.accessMode||'paid')==='paid'?'selected':''}>Paid plans gate the library</option></select><small>Change it any time; publish to apply it live.</small></label>${field('freeTitle','Name for free members',{max:40})}${field('guestPreviewSeconds','Guest preview (seconds)',{max:3})}${field('freeModeNote','Free mode note',{full:true,textarea:true,max:200})}<label class="check-row compact-check"><input type="checkbox" data-setting="moviesEnabled" ${s.moviesEnabled?'checked':''}><b>Show movie collections on the home page</b></label>${field('navHomeLabel','Bottom bar: home label',{max:30})}${field('navSearchLabel','Bottom bar: search label',{max:30})}${field('navSettingsLabel','Bottom bar: settings label',{max:30})}${field('settingsTitle','Settings sheet title',{max:60})}${field('settingsSubtitle','Settings sheet subtitle',{full:true,max:180})}${field('dataSaverLabel','Data saver label',{max:60})}${field('dataSaverHint','Data saver hint',{full:true,max:160})}${field('reduceMotionLabel','Reduce motion label',{max:60})}${field('autoplayLabel','Autoplay label',{max:60})}${field('assistantTitle','AI assistant title',{max:60})}${field('assistantSubtitle','AI assistant subtitle',{full:true,max:160})}${field('assistantGreeting','AI assistant greeting',{full:true,textarea:true,max:240})}${field('assistantPlaceholder','AI input placeholder',{max:80})}</div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Movie collections</h2><p>Poster cards that play a curated set of stations and songs. Pick the tracks inside each collection.</p></div><button type="button" class="button button-outline compact" id="movie-add">+ Add collection</button></div><div class="form-grid">${field('movieSectionEyebrow','Section eyebrow',{max:60})}${field('movieSectionTitle','Section title',{max:100})}${field('movieSectionSubtitle','Section subtitle',{full:true,textarea:true,max:180})}${field('movieDialogNote','Note inside a collection',{full:true,max:200})}</div><div id="movies-list" class="movies-list"></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Upcoming stations</h2><p>Teaser cards that sit right under the featured station. Up to 20 images.</p></div><button type="button" class="button button-outline compact" id="upcoming-add">+ Add teaser</button></div><div class="form-grid">${field('upcomingEyebrow','Section eyebrow',{max:60})}${field('upcomingTitle','Section title',{max:100})}${field('upcomingSubtitle','Section subtitle',{full:true,textarea:true,max:180})}</div><p class="list-hint" id="upcoming-hint"></p><div id="upcoming-list" class="movies-list"></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Music directors</h2><p>Round cards that jump straight into a music director's hits station. Pick which station each name plays.</p></div><button type="button" class="button button-outline compact" id="director-add">+ Add director</button></div><div class="form-grid">${field('directorsEyebrow','Section eyebrow',{max:60})}${field('directorsTitle','Section title',{max:100})}${field('directorsSubtitle','Section subtitle',{full:true,textarea:true,max:180})}</div><p class="list-hint" id="directors-hint"></p><div id="directors-list" class="movies-list"></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Colours &amp; shape</h2><p>Every surface colour on the website, plus the corner radius. Changes apply the moment you publish.</p></div><span class="panel-icon">◐</span></div><div class="form-grid">${field('accentColor','Accent colour',{color:true})}${field('backgroundColor','Page background',{color:true})}${field('surfaceColor','Panel surface',{color:true})}${field('cardColor','Cards &amp; tiles',{color:true})}${field('textColor','Text colour',{color:true})}${field('mutedColor','Secondary text',{color:true})}${field('themeColor','Mobile browser bar',{color:true})}${field('uiRadius','Corner radius (px)',{max:2})}</div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Homepage sections</h2><p>Add your own rows and choose which songs go into them. Items you assign to a section leave the automatic Radio / Songs grids so nothing repeats.</p></div><button type="button" class="button button-outline compact" id="section-add">+ Add section</button></div><p class="list-hint" id="sections-hint"></p><div id="custom-sections-list" class="movies-list"></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Help &amp; FAQ</h2><p>The panel inside the website settings sheet. Users submit questions here and they appear in your Help inbox.</p></div><button type="button" class="button button-outline compact" id="faq-add">+ Add question</button></div><div class="form-grid">${field('helpEyebrow','Eyebrow',{max:60})}${field('helpTitle','Panel title',{max:100})}${field('helpSubtitle','Panel subtitle',{full:true,max:200})}${field('helpFormTitle','Form title',{max:100})}${field('helpFormHint','Form hint',{max:200})}${field('helpQuestionLabel','Question field label',{max:80})}${field('helpNameLabel','Name field label',{max:40})}${field('helpEmailLabel','Email field label',{max:40})}${field('helpSubmitLabel','Send button label',{max:40})}${field('helpThanksText','Thank-you message',{full:true,max:200})}${field('helpEmptyText','Empty FAQ message',{full:true,max:200})}<label class="check-row full"><input type="checkbox" data-setting="helpEnabled" ${draft.settings.helpEnabled!==false?'checked':''}><span><b>Show the Help &amp; FAQ panel on the website</b></span></label></div><p class="list-hint" id="faq-hint"></p><div id="faq-list" class="movies-list"></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Offline downloads</h2><p>Copy for the download buttons and the downloads page. Listeners keep saved songs on their device and play them with no internet.</p></div><span class="panel-icon">⤓</span></div><div class="form-grid">${field('downloadsTitle','Downloads page title',{max:100})}${field('downloadsSubtitle','Downloads page subtitle',{full:true,max:180})}${field('downloadButtonLabel','Download button tooltip',{max:40})}${field('savedOfflineLabel','Saved state tooltip',{max:40})}${field('downloadHint','Note under the list',{full:true,max:200})}</div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Subscription plans</h2><p>Prices in your currency and what each plan unlocks — these drive the website, the upgrade reminders and the account page.</p></div><span class="panel-icon">♛</span></div><div class="form-grid">${field('paySymbol','Currency symbol',{max:4})}${field('guestSongs','Songs visible with no plan',{max:4})}${field('guestPreviewSeconds','Guest preview (seconds)',{max:3})}${field('nagSeconds','Upgrade reminder every (seconds)',{max:3})}</div><div class="plan-editor"><h3>First plan (₹99)</h3><div class="form-grid">${field('plan99Title','Starter plan name',{max:40})}${field('plan99Price','Price',{max:7})}${field('plan99Tagline','Plan tagline',{full:true,max:100})}${field('plan99Features','What is included (one per line)',{full:true,textarea:true,max:400})}<label class='check-row compact-check'><input type='checkbox' data-setting='plan99Ads' ${s.plan99Ads?'checked':''}><b>Shows ads</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan99Fast' ${s.plan99Fast?'checked':''}><b>Fast start (no pre-roll ads)</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan99Lyrics' ${s.plan99Lyrics?'checked':''}><b>Lyrics included</b></label>${field('plan99Songs','Song library unlocked (%)',{max:3})}</div></div><div class="plan-editor"><h3>Second plan (₹199)</h3><div class="form-grid">${field('plan199Title','Plus plan name',{max:40})}${field('plan199Price','Price',{max:7})}${field('plan199Tagline','Plan tagline',{full:true,max:100})}${field('plan199Features','What is included (one per line)',{full:true,textarea:true,max:400})}<label class='check-row compact-check'><input type='checkbox' data-setting='plan199Ads' ${s.plan199Ads?'checked':''}><b>Shows ads</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan199Fast' ${s.plan199Fast?'checked':''}><b>Fast start (no pre-roll ads)</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan199Lyrics' ${s.plan199Lyrics?'checked':''}><b>Lyrics included</b></label>${field('plan199Songs','Song library unlocked (%)',{max:3})}</div></div><div class="plan-editor"><h3>Third plan (₹499)</h3><div class="form-grid">${field('plan499Title','Pro plan name',{max:40})}${field('plan499Price','Price',{max:7})}${field('plan499Tagline','Plan tagline',{full:true,max:100})}${field('plan499Features','What is included (one per line)',{full:true,textarea:true,max:400})}<label class='check-row compact-check'><input type='checkbox' data-setting='plan499Ads' ${s.plan499Ads?'checked':''}><b>Shows ads</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan499Fast' ${s.plan499Fast?'checked':''}><b>Fast start (no pre-roll ads)</b></label><label class='check-row compact-check'><input type='checkbox' data-setting='plan499Lyrics' ${s.plan499Lyrics?'checked':''}><b>Lyrics included</b></label>${field('plan499Songs','Song library unlocked (%)',{max:3})}</div></div></div>
 <div class="design-panel"><div class="panel-top"><div><h2>Sponsor slots &amp; upgrade copy</h2><p>Shown to ad-supported plans only. Your Pro members never see them.</p></div></div><div class="form-grid">${field('adLabel','Ad label',{max:30})}${field('adTitle','Ad headline',{max:80})}${field('adText','Ad description',{full:true,textarea:true,max:200})}${field('adCta','Ad button label',{max:60})}${field('adUrl','Advertise link (HTTPS)',{full:true,max:2500})}${field('adBreakSeconds','Ad break every (seconds of listening)',{max:4})}${field('adLengthSeconds','Ad length (seconds)',{max:2})}${field('lyricsLockedText','Locked lyrics message',{full:true,max:160})}${field('plansTitle','Plans popup title',{max:60})}${field('plansSubtitle','Plans popup subtitle',{full:true,max:180})}${field('upgradeButton','Upgrade button label',{max:40})}</div></div>
  <div class="design-panel"><div class="panel-top"><div><h2>Footer & links</h2><p>Connect your listeners to your world.</p></div>${icon('arrow-up-right')}</div><div class="form-grid">${field('footerText','Footer message',{full:true,max:200})}${field('contactEmail','Contact email',{max:150})}${field('instagramUrl','Instagram HTTPS URL',{max:2500})}${field('youtubeUrl','YouTube HTTPS URL',{max:2500})}</div></div>
 </div><aside class="design-preview"><div class="design-panel"><div class="panel-top"><div><h2>Little preview</h2><p>A snapshot of your look.</p></div></div><div class="preview-card"><div class="preview-top"><i></i><i></i><i></i><span id="preview-brand"></span></div><div class="preview-hero" id="preview-hero"><small id="preview-eyebrow"></small><b id="preview-title"></b><span id="preview-desc"></span><em id="preview-button"></em></div><div class="preview-foot"><i></i><i></i><i></i></div></div><p class="preview-hint">Your live site changes only when you publish. Visit the website for the full view.</p></div></aside></div>`;
 updatePreview();renderMovies();renderUpcoming();renderDirectors();renderCustomSections();renderFaq();fillSectionPicker();
}
function updatePreview(){const s=draft.settings;$('#preview-brand').textContent=s.brandName+s.brandSuffix;$('#preview-eyebrow').textContent=s.heroEyebrow;$('#preview-title').textContent=s.heroTitle;$('#preview-desc').textContent=s.heroDescription;$('#preview-button').textContent=s.heroButton;$('#preview-button').style.backgroundColor=s.accentColor;$('#preview-hero').style.backgroundImage=`linear-gradient(90deg,#21101de8,#24101c2b), url(${JSON.stringify(s.heroImage||'/assets/hero.jpg')})`;$$('[data-color-label]').forEach(x=>x.textContent=s[x.dataset.colorLabel])}
$('#design-content').addEventListener('input',e=>{
 const target=e.target;
 const NUMERIC=new Set(['plan99Price','plan199Price','plan499Price','plan99Songs','plan199Songs','plan499Songs','guestSongs','guestPreviewSeconds','nagSeconds','adBreakSeconds','adLengthSeconds','uiRadius']);
 if(target.dataset.setting){const key=target.dataset.setting;draft.settings[key]=target.type==='checkbox'?target.checked:(NUMERIC.has(key)?Number(target.value.replace(/[^0-9]/g,'')||0):target.value);markDirty();updatePreview();if(['brandName','brandSuffix','logoUrl'].includes(key))applyBrand(draft.settings)}
 if(target.dataset.section){const [id,key]=target.dataset.section.split(':');draft.settings[id+'Section'][key]=target.value;markDirty()}
 if(target.dataset.sectionVisible){draft.settings[target.dataset.sectionVisible+'Section'].visible=target.checked;markDirty()}
});
$('#design-content').addEventListener('change',async e=>{
 const key=e.target.dataset.settingsUpload;if(!key)return;
 try{const out=await uploadFile(e.target.files[0],'image');draft.settings[key]=out.url;markDirty();renderDesign();applyBrand(draft.settings);notify('Image uploaded. Save and publish when ready.')}
 catch(err){notify(err.message)}
});
$('#design-content').addEventListener('click',e=>{
 const button=e.target.closest('[data-move-section]');if(!button)return;
 const [id,way]=button.dataset.moveSection.split(':'),order=draft.settings.sectionOrder,index=order.indexOf(id),other=index+(way==='up'?-1:1);
 if(other<0||other>=order.length)return;[order[index],order[other]]=[order[other],order[index]];markDirty();renderDesign();
});
$('#password-open').addEventListener('click',()=>{noError($('#password-error'));$('#password-form').reset();$('#password-dialog').showModal()});
$('#password-form').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;noError($('#password-error'));if(f.next.value!==f.confirm.value){error($('#password-error'),'Passwords do not match.');return}try{await api('/api/admin/password',{method:'POST',body:{current:f.current.value,next:f.next.value}});csrf='';$('#password-dialog').close();showAuth(true);notify('Password updated. Please sign in again.')}catch(err){error($('#password-error'),err.message)}});
$('#logout').addEventListener('click',async()=>{if(dirty&&!confirm('You have unsaved changes. Sign out anyway?'))return;try{await api('/api/admin/logout',{method:'POST',body:{}})}catch{}csrf='';draft=null;showAuth(true)});
document.addEventListener('click',async e=>{
 const tab=e.target.closest('[data-tab]');if(tab&&draft){setTab(tab.dataset.tab);return}
 const close=e.target.closest('[data-close-dialog]');if(close){document.getElementById(close.dataset.closeDialog).close();return}
 const ownSelectAll=e.target.closest('#own-select-all');if(ownSelectAll){
  const items=ownStorageLibraryItems();
  if(ownSelectAll.checked) items.forEach(x=>selectedOwnIds.add(String(x.id))); else items.forEach(x=>selectedOwnIds.delete(String(x.id)));
  renderOwnStorageLibrary();return;
 }
 const ownSelect=e.target.closest('[data-own-select]');if(ownSelect){
  const id=String(ownSelect.dataset.ownSelect||''); if(ownSelect.checked) selectedOwnIds.add(id); else selectedOwnIds.delete(id);
  renderOwnStorageLibrary();return;
 }
  const ownDeleteSelected=e.target.closest('#own-delete-selected');if(ownDeleteSelected){
  const ids=ownStorageLibraryItems().filter(x=>selectedOwnIds.has(String(x.id))).map(x=>String(x.id));
  if(!ids.length){notify('Select at least one Own Storage song to delete.');return}
  if(!confirm(`Delete ${ids.length} selected Own Storage song(s)? This removes them from Builder/website and permanently deletes their Own Storage files.`))return;
  ownDeleteSelected.disabled=true;
  const label=ownDeleteSelected.textContent;
  try{
    if(dirty&&!await saveDraft(false))return;
    let deleted=0, removedFromLive=false; const missing=[];
    const chunkSize=3; // 2 Own Storage API calls per song; keep under Worker subrequest limits
    for(let i=0;i<ids.length;i+=chunkSize){
      const chunk=ids.slice(i,i+chunkSize);
      ownDeleteSelected.textContent=`Deleting ${Math.min(i+chunkSize,ids.length)}/${ids.length}...`;
      const result=await api('/api/admin/trash',{method:'POST',body:{itemIds:chunk}});
      draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;
      deleted += Number(result.deletedCount||0);
      removedFromLive = removedFromLive || !!result.removedFromLive;
      (result.missingIds||[]).forEach(id=>missing.push(id));
      chunk.forEach(id=>{ if((result.items||[]).some(it=>String(it.item?.id||'')===String(id)) || (result.missingIds||[]).includes(id)) selectedOwnIds.delete(String(id)); });
    }
    ids.forEach(id=>selectedOwnIds.delete(String(id)));
    renderAll();updateTrashBadge(); if(currentTab==='trash')await renderTrash();
    notify((removedFromLive?`Deleted ${deleted} item(s) and removed them from the live website.`:`Deleted ${deleted} item(s).`)+(missing.length?` (${missing.length} already missing)`:'' ));
  }catch(err){notify(err.message)}
  finally{ownDeleteSelected.textContent=label;renderOwnStorageLibrary()}
  return;
 }
 const ownSync=e.target.closest('[data-own-storage-sync]');if(ownSync){runOwnStorageSync(ownSync);return}
 const edit=e.target.closest('[data-edit]');if(edit){editItem(edit.dataset.edit);return}
 const restore=e.target.closest('[data-trash-restore]');if(restore){try{const result=await api('/api/admin/trash/restore',{method:'POST',body:{id:restore.dataset.trashRestore}});draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;renderAll();await renderTrash();updateTrashBadge();notify('Item restored from Trash.')}catch(err){notify(err.message)}return}
 const purge=e.target.closest('[data-trash-purge]');if(purge){if(confirm('Permanently delete this Trash item and its unshared R2 or Own Storage files? This cannot be undone.')){try{const result=await api('/api/admin/trash/permanent-delete',{method:'POST',body:{id:purge.dataset.trashPurge}});await renderTrash();updateTrashBadge();notify(`Permanently deleted ${result.deletedItems} item(s) and ${result.deletedFiles} file(s). ${result.retainedSharedFiles} shared file(s) were kept.`)}catch(err){notify(err.message)}}return}
 const purgeAll=e.target.closest('#trash-delete-all');if(purgeAll){if(confirm('Permanently delete every item in Builder Trash and all unshared R2 or Own Storage files? This cannot be undone.')){try{const result=await api('/api/admin/trash/permanent-delete',{method:'POST',body:{all:true}});await renderTrash();updateTrashBadge();notify(`Permanently deleted ${result.deletedItems} item(s) and ${result.deletedFiles} file(s). ${result.retainedSharedFiles} shared file(s) were kept.`)}catch(err){notify(err.message)}}return}
 const ownRestore=e.target.closest('[data-own-trash-restore]');if(ownRestore){try{await api(`/api/admin/own-storage/trash/${encodeURIComponent(ownRestore.dataset.ownTrashRestore)}/restore`,{method:'POST',body:{}});await renderTrash();updateTrashBadge();notify('Own Storage file restored.')}catch(err){notify(err.message)}return}
 const ownPurge=e.target.closest('[data-own-trash-purge]');if(ownPurge){if(confirm('Permanently delete this Own Storage file? This cannot be undone.')){try{await api(`/api/admin/own-storage/trash/${encodeURIComponent(ownPurge.dataset.ownTrashPurge)}/permanent`,{method:'DELETE'});await renderTrash();updateTrashBadge();notify('Own Storage file permanently deleted.')}catch(err){notify(err.message)}}return}
 const ownPurgeAll=e.target.closest('#own-storage-trash-empty');if(ownPurgeAll){if(confirm('Permanently delete every file in Own Storage Trash, including files linked to Builder items? Those files cannot be restored.')){try{await api('/api/admin/own-storage/trash',{method:'DELETE'});await renderTrash();updateTrashBadge();notify('Own Storage Trash permanently deleted.')}catch(err){notify(err.message)}}return}
   const del=e.target.closest('[data-delete]');if(del){const x=draft.items.find(a=>String(a.id)===String(del.dataset.delete));if(x&&confirm(`Delete "${x.name}"? This removes it from Builder/website and permanently deletes its Own Storage file (R2 files are not touched).`)){if(dirty&&!await saveDraft(false))return;try{const result=await api('/api/admin/trash',{method:'POST',body:{itemId:x.id}});draft=result.draft;publishedRevision=result.publishedRevision;dirty=false;selectedOwnIds.delete(String(x.id));renderAll();updateTrashBadge();if(currentTab==='trash')await renderTrash();notify(result.removedFromLive?'Deleted and removed from the live website.':'Deleted from Builder.')}catch(err){notify(err.message)}}return}
 const toggle=e.target.closest('[data-toggle]');if(toggle){const x=draft.items.find(a=>a.id===toggle.dataset.toggle);if(!x)return;if(!x.streamUrl){editItem(x.id);notify('Add a working URL before showing this item.');return}x.enabled=!x.enabled;markDirty();if(await saveDraft()){renderLibrary();renderOverview()}return}
 const page=e.target.closest('[data-page]');if(page){lib.page+=page.dataset.page==='next'?1:-1;renderLibrary();writeBuilderRoute('library')}
});
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=''}});
boot();

/* ---------- movie collections (studio) ---------- */
function movieSlug(text){
  const base=String(text||'collection').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'collection';
  let slug=base,n=1;const used=new Set((draft.movies||[]).map(m=>m.id));
  while(used.has(slug))slug=`${base}-${++n}`;
  return slug;
}
function renderMovies(){
  const host=document.getElementById('movies-list');if(!host)return;
  const list=(draft.movies||[]).slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  host.innerHTML=list.length?list.map(m=>`<div class="movie-row" data-movie-row="${esc(m.id)}">
      <img src="${esc(m.coverUrl||fallback)}" alt="" loading="lazy">
      <div class="movie-row-text"><b>${esc(m.title)}</b><small>${esc([m.year,m.genre].filter(Boolean).join(' · ')||'Collection')} · ${(m.itemIds||[]).length} tracks</small></div>
      <span class="visibility ${m.enabled?'visible':''}"><i></i>${m.enabled?'Visible':'Hidden'}</span>
      <div class="row-actions"><button type="button" data-movie-edit="${esc(m.id)}" aria-label="Edit ${esc(m.title)}">${icon('edit')}</button><button type="button" data-movie-toggle="${esc(m.id)}" aria-label="Show or hide ${esc(m.title)}">${icon('eye')}</button><button type="button" class="delete" data-movie-delete="${esc(m.id)}" aria-label="Delete ${esc(m.title)}">${icon('trash')}</button></div>
    </div>`).join(''):'<p class="empty-note">No collections yet — add your first poster card.</p>';
}
function moviePoolRender(term){
  const host=document.getElementById('movie-track-pool');if(!host||!movieDraft)return;
  const query=String(term||'').toLowerCase().trim();
  const chosen=movieDraft.itemIds;
  let pool=(draft.items||[]).filter(x=>x.enabled!==false);
  if(query)pool=pool.filter(x=>`${x.name} ${x.category}`.toLowerCase().includes(query));
  else pool=pool.filter(x=>chosen.has(x.id)).concat(pool.filter(x=>!chosen.has(x.id)).slice(0,14));
  pool=pool.slice(0,30);
  host.innerHTML=pool.map(x=>`<label class="pool-row"><input type="checkbox" data-pool-id="${esc(x.id)}" ${chosen.has(x.id)?'checked':''}><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy"><span><b>${esc(x.name)}</b><small>${esc(x.mediaType==='song'?'Song':'Live radio')} · ${esc(x.category||'')}</small></span></label>`).join('')||'<p class="empty-note">Nothing matched that search.</p>';
  document.getElementById('movie-track-count').textContent=`${chosen.size} selected`;
}
function openMovieDialog(id){
  const m=id?(draft.movies||[]).find(x=>x.id===id):null;
  movieDraft={id:m?m.id:null,itemIds:new Set(m?(m.itemIds||[]):[])};
  const set=(sel,val)=>{const el=document.querySelector(sel);if(el)el.value=val??''};
  set('#movie-dialog-title',m?'Edit collection':'Add a collection');
  document.getElementById('movie-dialog-title').textContent=m?'Edit collection':'Add a collection';
  set('#movie-title',m?m.title:'');set('#movie-year',m?m.year:'');set('#movie-genre',m?m.genre:'');set('#movie-subtitle',m?m.subtitle:'');
  set('#movie-cover',m?m.coverUrl:'');set('#movie-rank',m?m.rank:100);
  document.getElementById('movie-enabled').checked=m?m.enabled!==false:true;
  document.getElementById('movie-delete').hidden=!m;
  set('#movie-track-search','');
  noError(document.getElementById('movie-error'));
  moviePoolRender('');
  bindImages(document.getElementById('movie-dialog'));
  document.getElementById('movie-dialog').showModal();
}
function saveMovie(event){
  event.preventDefault();
  const err=document.getElementById('movie-error');
  const title=document.getElementById('movie-title').value.trim();
  if(!title){error(err,'Give the collection a title.');return}
  const cover=document.getElementById('movie-cover').value.trim();
  const row={
    id:movieDraft.id||movieSlug(title),
    title,
    year:document.getElementById('movie-year').value.trim(),
    genre:document.getElementById('movie-genre').value.trim(),
    subtitle:document.getElementById('movie-subtitle').value.trim(),
    coverUrl:cover,
    rank:Number(document.getElementById('movie-rank').value||100),
    enabled:document.getElementById('movie-enabled').checked,
    itemIds:[...movieDraft.itemIds]
  };
  if(!Array.isArray(draft.movies))draft.movies=[];
  const i=draft.movies.findIndex(m=>m.id===row.id);
  if(i>=0)draft.movies[i]=row;else draft.movies.push(row);
  // Keep item destinations in lockstep with the track pool: selected songs
  // belong to this movie only; removed songs fall back to general Songs
  // (unless they live in a homepage row); renames update member movie text.
  for(const item of draft.items||[]){
    const wasHere=String(item.parentMovieId||'')===String(row.id)||itemDestination(item)==='movie:'+row.id;
    if(movieDraft.itemIds.has(item.id)){
      applyDestinationToItem(item,'movie:'+row.id);
      item.movie=title;
    }else if(wasHere){
      applyDestinationToItem(item,item.sectionId?'section:'+item.sectionId:'songs');
    }
  }
  syncMembershipsFromItems();
  markDirty();renderMovies();if(typeof renderLibrary==='function')renderLibrary();
  document.getElementById('movie-dialog').close();
  notify('Collection saved to draft. Publish to show it live.');
}
function detachMovieMembers(movieId){
  for(const item of draft.items||[]){
    if(String(item.parentMovieId||'')===String(movieId)||itemDestination(item)==='movie:'+movieId){
      applyDestinationToItem(item,item.sectionId?'section:'+item.sectionId:'songs');
    }
  }
  syncMembershipsFromItems();
}
function deleteMovie(){
  if(!movieDraft||!movieDraft.id)return;
  if(!confirm('Delete this collection? The stations and songs inside it stay in your library.'))return;
  detachMovieMembers(movieDraft.id);
  draft.movies=(draft.movies||[]).filter(m=>m.id!==movieDraft.id);
  markDirty();renderMovies();if(typeof renderLibrary==='function')renderLibrary();
  document.getElementById('movie-dialog').close();
  notify('Collection deleted from the draft. Its songs moved to general Songs.');
}
document.addEventListener('click',e=>{
  const addDest=e.target.closest('[data-library-add-destination]');
  if(addDest){editItem(null,addDest.dataset.libraryAddDestination==='fm'?'radio':'song',addDest.dataset.libraryAddDestination);return}
  const addMovie=e.target.closest('#library-add-movie');
  if(addMovie){openMovieDialog(null);return}
  const add=e.target.closest('#movie-add');
  if(add){openMovieDialog(null);return}
  const edit=e.target.closest('[data-movie-edit]');
  if(edit){openMovieDialog(edit.dataset.movieEdit);return}
  const tog=e.target.closest('[data-movie-toggle]');
  if(tog){
    const m=(draft.movies||[]).find(x=>x.id===tog.dataset.movieToggle);
    if(m){m.enabled=!m.enabled;markDirty();renderMovies()}
    return;
  }
  const del=e.target.closest('[data-movie-delete]');
  if(del){
    const m=(draft.movies||[]).find(x=>x.id===del.dataset.movieDelete);
    if(m&&confirm(`Delete “${m.title}”?`)){detachMovieMembers(m.id);draft.movies=draft.movies.filter(x=>x.id!==m.id);markDirty();renderMovies();if(typeof renderLibrary==='function')renderLibrary();notify('Collection deleted from the draft. Its songs moved to general Songs.')}
  }
});
document.getElementById('movie-form')?.addEventListener('submit',saveMovie);
document.getElementById('movie-delete')?.addEventListener('click',deleteMovie);
document.addEventListener('toggle',e=>{
  const folder=e.target.closest?.('[data-library-folder]');
  if(!folder)return;
  const movieId=folder.dataset.movieFolder;
  const key=movieId?libraryMovieFolderKey(movieId):(folder.querySelector('h2')?.textContent||'').trim().toLowerCase();
  const mapKey={movies:'movies',fm:'fm',songs:'songs',recordings:'recordings'}[key]||key;
  libraryFolderState.movieOpen[mapKey]=folder.open;
  if(currentTab==='library')writeBuilderRoute('library');
},true);
document.getElementById('movie-track-search')?.addEventListener('input',e=>moviePoolRender(e.target.value));
document.getElementById('movie-track-pool')?.addEventListener('change',e=>{
  const box=e.target.closest('[data-pool-id]');if(!box||!movieDraft)return;
  if(box.checked)movieDraft.itemIds.add(box.dataset.poolId);else movieDraft.itemIds.delete(box.dataset.poolId);
  document.getElementById('movie-track-count').textContent=`${movieDraft.itemIds.size} selected`;
});
for(const [input,label] of [['upcoming-cover-upload','#upcoming-cover'],['director-cover-upload','#director-cover']]){
  document.getElementById(input)?.addEventListener('change',async e=>{
    const file=e.target.files[0];if(!file)return;
    const errBox=document.getElementById(input.startsWith('upcoming')?'upcoming-error':'director-error');
    try{const out=await uploadFile(file,'image');document.querySelector(label).value=out.url;notify('Image uploaded. Save it to your draft.')}
    catch(ex){error(errBox,ex.message)}
    finally{e.target.value=''}
  });
}

document.getElementById('movie-cover-upload')?.addEventListener('change',async e=>{
  const file=e.target.files[0];
  const err=document.getElementById('movie-error');
  try{const out=await uploadFile(file,'image');document.getElementById('movie-cover').value=out.url;notify('Poster uploaded. Save this collection to your draft.')}
  catch(ex){error(err,ex.message)}
  finally{e.target.value=''}
});

/* ---------- upcoming stations (studio) ---------- */
let upcomingDraft=null;
function slugFor(list,text,fallback){
  const base=String(text||fallback).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||fallback;
  let slug=base,n=1;const used=new Set((list||[]).map(x=>x.id));
  while(used.has(slug))slug=`${base}-${++n}`;
  return slug;
}
function renderUpcoming(){
  const host=document.getElementById('upcoming-list');if(!host)return;
  if(!Array.isArray(draft.upcoming))draft.upcoming=[];
  const list=draft.upcoming.slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  const hint=document.getElementById('upcoming-hint');
  if(hint)hint.textContent=`${list.length} of 20 used · ${list.filter(x=>x.enabled!==false).length} visible on the website`;
  host.innerHTML=list.length?list.map(u=>`<div class="movie-row" data-upcoming-row="${esc(u.id)}">
      <img src="${esc(u.coverUrl||fallback)}" alt="" loading="lazy">
      <div class="movie-row-text"><b>${esc(u.title)}</b><small>${esc(u.label||'Soon')} · ${esc(u.subtitle||'No subtitle')}</small></div>
      <span class="visibility ${u.enabled!==false?'visible':''}"><i></i>${u.enabled!==false?'Visible':'Hidden'}</span>
      <div class="row-actions"><button type="button" data-upcoming-edit="${esc(u.id)}" aria-label="Edit ${esc(u.title)}">${icon('edit')}</button><button type="button" data-upcoming-toggle="${esc(u.id)}" aria-label="Show or hide ${esc(u.title)}">${icon('eye')}</button><button type="button" class="delete" data-upcoming-delete="${esc(u.id)}" aria-label="Delete ${esc(u.title)}">${icon('trash')}</button></div>
    </div>`).join(''):'<p class="empty-note">No teasers yet — add the stations you are working on.</p>';
}
function openUpcomingDialog(id){
  const u=id?(draft.upcoming||[]).find(x=>x.id===id):null;
  upcomingDraft={id:u?u.id:null};
  const set=(sel,val)=>{const el=document.querySelector(sel);if(el)el.value=val??''};
  set('#upcoming-title',u?u.title:'');set('#upcoming-label',u?u.label:'');
  set('#upcoming-subtitle',u?u.subtitle:'');set('#upcoming-cover',u?u.coverUrl:'');
  set('#upcoming-rank',u?u.rank:100);
  document.getElementById('upcoming-enabled').checked=u?u.enabled!==false:true;
  document.getElementById('upcoming-delete').hidden=!u;
  noError(document.getElementById('upcoming-error'));
  bindImages(document.getElementById('upcoming-dialog'));
  document.getElementById('upcoming-dialog').showModal();
}
function saveUpcoming(event){
  event.preventDefault();
  const err=document.getElementById('upcoming-error');
  const title=document.getElementById('upcoming-title').value.trim();
  if(!title){error(err,'Give the teaser a title.');return}
  if(!Array.isArray(draft.upcoming))draft.upcoming=[];
  const isNew=!upcomingDraft.id;
  if(isNew&&draft.upcoming.length>=20){error(err,'You can publish up to 20 upcoming teasers. Remove one first.');return}
  const row={
    id:upcomingDraft.id||slugFor(draft.upcoming,title,'teaser'),
    title,
    label:document.getElementById('upcoming-label').value.trim()||'SOON',
    subtitle:document.getElementById('upcoming-subtitle').value.trim(),
    coverUrl:document.getElementById('upcoming-cover').value.trim(),
    rank:Number(document.getElementById('upcoming-rank').value||100),
    enabled:document.getElementById('upcoming-enabled').checked
  };
  const i=draft.upcoming.findIndex(x=>x.id===row.id);
  if(i>=0)draft.upcoming[i]={...draft.upcoming[i],...row};else draft.upcoming.push(row);
  markDirty();renderUpcoming();
  document.getElementById('upcoming-dialog').close();
  notify('Teaser saved to draft. Publish to show it live.');
}
function deleteUpcoming(){
  if(!upcomingDraft||!upcomingDraft.id)return;
  if(!confirm('Delete this teaser?'))return;
  draft.upcoming=(draft.upcoming||[]).filter(x=>x.id!==upcomingDraft.id);
  markDirty();renderUpcoming();
  document.getElementById('upcoming-dialog').close();
}

/* ---------- music directors (studio) ---------- */
let directorDraft=null;
function renderDirectors(){
  const host=document.getElementById('directors-list');if(!host)return;
  if(!Array.isArray(draft.directors))draft.directors=[];
  const list=draft.directors.slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  const hint=document.getElementById('directors-hint');
  if(hint)hint.textContent=`${list.length} of 40 used · ${list.filter(x=>x.enabled!==false).length} visible on the website`;
  const nameOf=id=>(draft.items||[]).find(x=>x.id===id)?.name||'⚠ station missing';
  host.innerHTML=list.length?list.map(d=>`<div class="movie-row" data-director-row="${esc(d.id)}">
      <img class="round-thumb" src="${esc(d.coverUrl||fallback)}" alt="" loading="lazy">
      <div class="movie-row-text"><b>${esc(d.name)}</b><small>Plays ${esc(nameOf(d.itemId))} · ${d.round!==false?'Round':'Square'} card</small></div>
      <span class="visibility ${d.enabled!==false?'visible':''}"><i></i>${d.enabled!==false?'Visible':'Hidden'}</span>
      <div class="row-actions"><button type="button" data-director-edit="${esc(d.id)}" aria-label="Edit ${esc(d.name)}">${icon('edit')}</button><button type="button" data-director-toggle="${esc(d.id)}" aria-label="Show or hide ${esc(d.name)}">${icon('eye')}</button><button type="button" class="delete" data-director-delete="${esc(d.id)}" aria-label="Delete ${esc(d.name)}">${icon('trash')}</button></div>
    </div>`).join(''):'<p class="empty-note">No music directors yet — add a name and pick their hits station.</p>';
}
function directorOptions(selected){
  const sel=document.getElementById('director-item');if(!sel)return;
  const items=(draft.items||[]).filter(x=>x.enabled!==false).sort((a,b)=>(a.rank??100)-(b.rank??100));
  sel.innerHTML=items.map(x=>`<option value="${esc(x.id)}" ${x.id===selected?'selected':''}>${esc(x.name)} — ${esc(x.mediaType==='song'?'Song':'Radio')}</option>`).join('')||'<option value="">Add a station first</option>';
}
function openDirectorDialog(id){
  const d=id?(draft.directors||[]).find(x=>x.id===id):null;
  directorDraft={id:d?d.id:null};
  const set=(sel,val)=>{const el=document.querySelector(sel);if(el)el.value=val??''};
  set('#director-name',d?d.name:'');
  directorOptions(d?d.itemId:(draft.items||[])[0]?.id);
  set('#director-rank',d?d.rank:100);set('#director-cover',d?d.coverUrl:'');
  document.getElementById('director-round').checked=d?d.round!==false:true;
  document.getElementById('director-enabled').checked=d?d.enabled!==false:true;
  document.getElementById('director-delete').hidden=!d;
  noError(document.getElementById('director-error'));
  bindImages(document.getElementById('director-dialog'));
  document.getElementById('director-dialog').showModal();
}
function saveDirector(event){
  event.preventDefault();
  const err=document.getElementById('director-error');
  const name=document.getElementById('director-name').value.trim();
  const itemId=document.getElementById('director-item').value;
  if(!name){error(err,'Add the music director name.');return}
  if(!itemId){error(err,'Pick the station their card should play.');return}
  if(!Array.isArray(draft.directors))draft.directors=[];
  const isNew=!directorDraft.id;
  if(isNew&&draft.directors.length>=40){error(err,'You can publish up to 40 music directors. Remove one first.');return}
  const row={
    id:directorDraft.id||slugFor(draft.directors,name,'director'),
    name,itemId,
    coverUrl:document.getElementById('director-cover').value.trim(),
    rank:Number(document.getElementById('director-rank').value||100),
    round:document.getElementById('director-round').checked,
    enabled:document.getElementById('director-enabled').checked
  };
  const i=draft.directors.findIndex(x=>x.id===row.id);
  if(i>=0)draft.directors[i]={...draft.directors[i],...row};else draft.directors.push(row);
  markDirty();renderDirectors();
  document.getElementById('director-dialog').close();
  notify('Music director saved to draft. Publish to show it live.');
}
function deleteDirector(){
  if(!directorDraft||!directorDraft.id)return;
  if(!confirm('Delete this music director card?'))return;
  draft.directors=(draft.directors||[]).filter(x=>x.id!==directorDraft.id);
  markDirty();renderDirectors();
  document.getElementById('director-dialog').close();
}
document.addEventListener('click',e=>{
  if(e.target.closest('#upcoming-add')){openUpcomingDialog(null);return}
  const ue=e.target.closest('[data-upcoming-edit]');
  if(ue){openUpcomingDialog(ue.dataset.upcomingEdit);return}
  const ut=e.target.closest('[data-upcoming-toggle]');
  if(ut){const u=(draft.upcoming||[]).find(x=>x.id===ut.dataset.upcomingToggle);if(u){u.enabled=u.enabled===false;markDirty();renderUpcoming()}return}
  const ud=e.target.closest('[data-upcoming-delete]');
  if(ud){const u=(draft.upcoming||[]).find(x=>x.id===ud.dataset.upcomingDelete);if(u&&confirm(`Delete “${u.title}”?`)){draft.upcoming=draft.upcoming.filter(x=>x.id!==u.id);markDirty();renderUpcoming();notify('Teaser deleted from the draft.')}return}
  if(e.target.closest('#director-add')){openDirectorDialog(null);return}
  const de=e.target.closest('[data-director-edit]');
  if(de){openDirectorDialog(de.dataset.directorEdit);return}
  const dt=e.target.closest('[data-director-toggle]');
  if(dt){const d=(draft.directors||[]).find(x=>x.id===dt.dataset.directorToggle);if(d){d.enabled=d.enabled===false;markDirty();renderDirectors()}return}
  const dd=e.target.closest('[data-director-delete]');
  if(dd){const d=(draft.directors||[]).find(x=>x.id===dd.dataset.directorDelete);if(d&&confirm(`Delete “${d.name}”?`)){draft.directors=draft.directors.filter(x=>x.id!==d.id);markDirty();renderDirectors();notify('Music director deleted from the draft.')}}
});
document.getElementById('upcoming-form')?.addEventListener('submit',saveUpcoming);
document.getElementById('upcoming-delete')?.addEventListener('click',deleteUpcoming);
document.getElementById('director-form')?.addEventListener('submit',saveDirector);
document.getElementById('director-delete')?.addEventListener('click',deleteDirector);

/* =========================================================================
   Session role + tab routing
   ========================================================================= */
let permissions=[],roleLabel='Owner',sessionRole='owner',staffId=null;
function can(perm){return permissions.includes(perm)}
function applySession(session){
  permissions=session.permissions||[];
  roleLabel=session.roleLabel||'Owner';
  sessionRole=session.role||'owner';
  staffId=session.staffId||null;
  const badge=$('#user-name');
  if(badge)badge.textContent=`${username} · ${roleLabel}`;
  const navSettings=$('#nav-settings');
  if(navSettings)navSettings.hidden=!(can('payments')||can('staff'));
  const pub=[$('#publish-now'),$('#publish-main')];
  pub.forEach(b=>{if(b)b.hidden=!can('publish')});
}
/* ---------- URL routing: #/<tab>?<params> (refresh/Back/Forward safe) ---------- */
/* BUILDER_TABS is declared near the top of this file (boot() runs mid-file). */
let routeWriteGuard=false;
function parseBuilderRoute(){
  const hash=String(location.hash||'');
  const m=/^#\/([a-z]+)(?:\?(.*))?$/.exec(hash);
  if(!m||!BUILDER_TABS.includes(m[1]))return null;
  return{tab:m[1],params:new URLSearchParams(m[2]||'')};
}
function builderRouteFor(tab){
  const params=new URLSearchParams();
  const set=(k,v)=>{if(v!==''&&v!==null&&v!==undefined&&v!=='all')params.set(k,String(v))};
  if(tab==='library'){set('q',lib.query);set('filter',lib.filter);if(lib.page>1)set('page',lib.page);const openFolders=Object.entries(libraryFolderState.movieOpen||{}).filter(([,v])=>v).map(([k])=>k);if(openFolders.length)set('libFolders',openFolders.join(','))}
  else if(tab==='listeners'){for(const k of['from','to','uid','contentId','sid','type','q'])set(k,listenerFilters[k])}
  else if(tab==='security'&&typeof securityFolders!=='undefined'){
    const sf=securityFolders;
    if(sf.mainOpen)params.set('secOpen','1');
    for(const[scope,prefix]of[['website','w'],['builder','b']]){
      const f=sf[scope];
      if(f.open)params.set(prefix+'Open','1');
      set(prefix+'Q',f.q);set(prefix+'Level',f.level);set(prefix+'Action',f.action);set(prefix+'Category',f.category);set(prefix+'Source',f.source);set(prefix+'From',f.from);set(prefix+'To',f.to);
      if(f.page>1)params.set(prefix+'Page',f.page);
    }
  }
  const qs=params.toString();
  return '#/'+tab+(qs?'?'+qs:'');
}
function writeBuilderRoute(tab,{push=false}={}){
  try{
    const target=builderRouteFor(tab);
    if(target===location.hash)return;
    routeWriteGuard=true;
    if(push)history.pushState({builderTab:tab},'',target);else history.replaceState({builderTab:tab},'',target);
    setTimeout(()=>{routeWriteGuard=false},0);
  }catch{}
}
function applyRouteParams(route){
  if(!route)return;
  const params=route.params;
  const get=k=>params.get(k)||'';
  if(route.tab==='library'){
    lib.query=get('q');lib.filter=get('filter')||'all';lib.page=Math.max(1,Number(get('page'))||1);
    // libFolders present => exactly those folders open; absent => defaults.
    const foldersParam=get('libFolders');
    if(foldersParam){
      libraryFolderState={movieOpen:{movies:false,fm:false,songs:false,recordings:false}};
      for(const key of foldersParam.split(',').map(s=>s.trim()).filter(Boolean))libraryFolderState.movieOpen[key]=true;
    }else{
      libraryFolderState={movieOpen:{movies:true,fm:true,songs:true,recordings:true}};
    }
    const qEl=$('#library-search'),fEl=$('#library-filter');
    if(qEl)qEl.value=lib.query;if(fEl)fEl.value=lib.filter;
  }else if(route.tab==='listeners'){
    for(const k of['from','to','uid','contentId','sid','type','q'])listenerFilters[k]=get(k);
  }else if(route.tab==='security'&&typeof securityFolders!=='undefined'){
    securityFolders.mainOpen=get('secOpen')==='1';
    for(const[scope,prefix]of[['website','w'],['builder','b']]){
      const f=securityFolders[scope];
      Object.assign(f,{open:get(prefix+'Open')==='1',q:get(prefix+'Q'),level:get(prefix+'Level'),action:get(prefix+'Action'),category:get(prefix+'Category'),source:get(prefix+'Source'),from:get(prefix+'From'),to:get(prefix+'To'),page:Math.max(1,Number(get(prefix+'Page'))||1)});
    }
  }
}
function builderScrollKey(){return location.hash||'#/overview'}
function loadBuilderScrolls(){try{return JSON.parse(sessionStorage.getItem('tamilai-scrolls')||'{}')||{}}catch{return{}}}
function saveBuilderScroll(){try{const map=loadBuilderScrolls();map[builderScrollKey()]=window.scrollY||0;sessionStorage.setItem('tamilai-scrolls',JSON.stringify(map))}catch{}}
function restoreBuilderScroll(){
  const y=loadBuilderScrolls()[builderScrollKey()]||0;
  if(y>0){requestAnimationFrame(()=>window.scrollTo(0,y));setTimeout(()=>{if((window.scrollY||0)<y-4)window.scrollTo(0,y)},150)}
}
let builderScrollTimer=null;
window.addEventListener('scroll',()=>{clearTimeout(builderScrollTimer);builderScrollTimer=setTimeout(saveBuilderScroll,250)},{passive:true});
window.addEventListener('beforeunload',saveBuilderScroll);
function handleBuilderRouteEvent(){
  if(routeWriteGuard)return;
  if(!draft)return;
  const route=parseBuilderRoute();
  if(!route)return;
  saveBuilderScroll();
  applyRouteParams(route);
  setTab(route.tab,{push:false,restore:true});
}
window.addEventListener('popstate',handleBuilderRouteEvent);
window.addEventListener('hashchange',handleBuilderRouteEvent);
function setTab(tab,opts={}){
  const allowed=BUILDER_TABS;
  if(!allowed.includes(tab))return;
  const leaving=currentTab;
  if(leaving&&leaving!==tab)saveBuilderScroll();
  currentTab=tab;
  try{localStorage.setItem('tamilai-tab',tab)}catch{}
  $$('.tab-view').forEach(x=>x.hidden=x.id!==`${tab}-view`);
  $$('[data-tab]').forEach(x=>{if(x.closest('.studio-nav')||x.closest('.mobile-tabs'))x.classList.toggle('active',x.dataset.tab===tab)});
  const titles={overview:'Overview',library:'Music library',design:'Website design',listeners:'Listeners',security:'Security',help:'Help inbox',trash:'Trash',settings:'Team & API',preferences:'Settings',publish:'Publish'};
  $('#header-tab').textContent=titles[tab]||'Studio';
  if(tab==='library')renderLibrary();
  if(tab==='trash')renderTrash();
  if(tab==='design')renderDesign();
  if(tab==='overview')renderOverview();
  if(tab==='listeners')renderListeners();
  if(tab==='security')renderSecurity();
  if(tab==='help')renderHelp();
  if(tab==='settings')renderSettings();
  if(tab==='preferences')renderStudioSettings();
  draftState();
  if(opts.push!==false)writeBuilderRoute(tab,{push:true});
  if(opts.restore)restoreBuilderScroll();
  else window.scrollTo({top:0,behavior:'smooth'});
}

/* =========================================================================
   Listeners dashboard (real server analytics)
   ========================================================================= */
function fmtDuration(seconds){
  const s=Math.max(0,Math.round(Number(seconds)||0));
  const h=Math.floor(s/3600), m=Math.floor((s%3600)/60);
  if(h) return `${h}h ${m}m`;
  if(m) return `${m}m ${s%60}s`;
  return `${s}s`;
}
function ago(value){
  if(!value&&value!==0)return '—';
  const stamp=typeof value==='number'?value:Date.parse(value);
  if(!Number.isFinite(stamp))return '—';
  const diff=Date.now()-stamp;
  if(diff<0)return 'just now';
  const mins=Math.round(diff/60000);
  if(mins<1)return 'just now';
  if(mins<60)return `${mins} min ago`;
  const hours=Math.round(mins/60);
  if(hours<24)return `${hours}h ago`;
  const days=Math.round(hours/24);
  return days===1?'yesterday':`${days} days ago`;
}
/* Listener dashboard filters. Empty string means "everything", so the API
   never has to guess what an absent parameter means. */
const listenerFilters={from:'',to:'',uid:'',contentId:'',sid:'',type:'',q:'',limit:100};
function listenerQueryString(){
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(listenerFilters)){
    if(value===''||value===null||value===undefined)continue;
    params.set(key,String(value));
  }
  return params.toString();
}
function readListenerFilters(){
  const host=$('#listener-history');if(!host)return;
  const read=id=>{const el=host.querySelector(`#${id}`);return el?el.value.trim():''};
  listenerFilters.from=read('lf-from');
  listenerFilters.to=read('lf-to');
  listenerFilters.uid=read('lf-user');
  listenerFilters.contentId=read('lf-content');
  listenerFilters.sid=read('lf-session');
  listenerFilters.type=read('lf-type');
  listenerFilters.q=read('lf-q');
}
function clearListenerFilters(){
  Object.assign(listenerFilters,{from:'',to:'',uid:'',contentId:'',sid:'',type:'',q:''});
}
function dateInputValue(ms){
  if(!ms)return '';
  const d=new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function filterBar(data){
  const users=(data.users||[]).filter(u=>u.uid||u.id).map(u=>`<option value="${esc(u.uid||u.id)}">${esc(u.name||u.email||u.id)}</option>`).join('');
  const content=(data.topItems||[]).map(it=>`<option value="${esc(it.contentId)}">${esc(it.name)}</option>`).join('');
  const types=['session_start','session_end','presence','play_start','play_progress','play_end','search','login','logout']
    .map(t=>`<option value="${t}"${listenerFilters.type===t?' selected':''}>${t.replace(/_/g,' ')}</option>`).join('');
  const active=[listenerFilters.from,listenerFilters.to,listenerFilters.uid,listenerFilters.contentId,listenerFilters.sid,listenerFilters.type,listenerFilters.q].some(v=>v);
  return `<div class="filter-bar">
    <label><span>From</span><input type="date" id="lf-from" value="${esc(listenerFilters.from)}"></label>
    <label><span>To</span><input type="date" id="lf-to" value="${esc(listenerFilters.to)}"></label>
    <label><span>Member</span><select id="lf-user"><option value="">Everyone</option>${users}</select></label>
    <label><span>Song / station</span><select id="lf-content"><option value="">Everything</option>${content}</select></label>
    <label><span>Session</span><input type="text" id="lf-session" placeholder="s_…" value="${esc(listenerFilters.sid)}"></label>
    <label><span>Event</span><select id="lf-type"><option value="">All events</option>${types}</select></label>
    <label class="grow"><span>Search</span><input type="search" id="lf-q" placeholder="Track, station or query" value="${esc(listenerFilters.q)}"></label>
    <div class="filter-actions">
      <button type="button" class="button button-solid compact" data-listener-apply>Apply</button>
      <button type="button" class="button button-outline compact" data-listener-reset${active?'':' disabled'}>Reset</button>
    </div>
  </div>`;
}
function guestRow(g){
  return `<tr data-guest-row="${esc(g.id)}">
    <td><div class="user-cell"><span class="presence ${g.online?'on':''}" title="${g.online?'Online now':'Offline'}"></span><span class="guest-chip">G</span><div><b>${esc(g.id)}</b><small>${g.online?'on the site now':`last seen ${ago(g.lastSeenAt)}`}</small></div></div></td>
    <td>${fmtDuration(g.seconds)}</td>
    <td>${g.plays}<small class="faint"> ${g.songPlays} songs · ${g.fmPlays} FM</small></td>
    <td class="last-song">${g.lastPlayedName?`<b>${esc(g.lastPlayedName)}</b><small>${ago(g.lastPlayedAt)}</small>`:'<span class="faint">Nothing yet</span>'}</td>
    <td>${g.searches}</td>
    <td>${g.sessions}</td>
    <td>${g.online?'<span class="badge-live">Online</span>':`<span class="badge-off">Seen ${ago(g.lastSeenAt)}</span>`}</td>
  </tr>`;
}
function historyRow(ev){
  const who=ev.kind==='member'?(ev.name||ev.uid||'Member'):`Guest ${String(ev.vid||'').slice(0,6)}`;
  const what=ev.type==='search'?ev.query
    :ev.type==='play_start'?ev.title
    :ev.type==='play_progress'?`${(ev.deltaMs/1000).toFixed(1)}s of ${ev.title||ev.contentId||'listening'}`
    :ev.type==='play_end'?(ev.title||ev.contentId||'')
    :ev.type==='presence'?(ev.contentId?`listening to ${ev.title||ev.contentId}`:`browsing ${ev.page||''}`)
    :ev.page||'';
  return `<tr>
    <td>${ago(ev.ts)}</td>
    <td><span class="pill ${ev.kind==='member'?'':'muted'}">${ev.kind==='member'?'Member':'Guest'}</span> ${esc(who)}</td>
    <td><span class="feed-chip">${esc(ev.type.replace(/_/g,' '))}</span></td>
    <td class="last-song">${what?`<b>${esc(what)}</b>`:'<span class="faint">—</span>'}</td>
    <td class="faint mono">${esc(ev.sid||'')}</td>
  </tr>`;
}
async function renderListeners(){
  const host=$('#listeners-content');if(!host)return;
  if(!host.dataset.built){
    host.dataset.built='1';
    host.innerHTML='<div id="live-board"><p class="empty-note">Connecting to the live board…</p></div><div id="listener-history"><p class="empty-note">Loading listener data…</p></div>';
  }
  startLiveBoard();
  const panel=document.getElementById('listener-history');
  if(!panel)return;
  panel.innerHTML='<p class="empty-note">Loading listener data…</p>';
  let overview,dash;
  try{
    [overview,dash]=await Promise.all([
      api('/api/admin/analytics'),
      api(`/api/listeners/dashboard?${listenerQueryString()}`)
    ]);
  }catch(e){panel.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`;return}
  const m=overview.summary||{};
  const cards=[
    ['Songs on the website',m.songs??'—','recordings published','music'],
    ['FM stations live',m.stations??'—','radio channels','radio'],
    ['Registered members',m.registeredUsers??'—',`${m.subsActive||0} on a paid plan`,'disc'],
    ['Guest listeners',m.knownGuests??'—',`${m.activeGuests||0} here now`,'eye'],
    ['Online right now',m.online??0,`${m.activeMembers||0} members · ${m.activeGuests||0} guests`,'spark'],
    ['Played today',m.playsToday??0,`${fmtDuration(m.secondsToday||0)} listened`,'upload'],
    ['Member listening',fmtDuration(m.memberSeconds||0),`${m.memberPlays||0} plays in total`,'heart'],
    ['Guest listening',fmtDuration(m.guestSeconds||0),`${m.guestPlays||0} plays in total`,'eye'],
    ['Open help messages',m.helpOpen??'—','waiting in the inbox','settings']
  ];
  const users=dash.users||[];
  const guests=dash.guests||[];
  const rows=users.length?users.map(u=>`<tr data-user-row="${esc(u.id)}">
      <td><div class="user-cell"><span class="presence ${u.online?'on':''}" title="${u.online?'Online now':'Offline'}"></span><img src="${esc(u.avatarUrl||'')}" alt=""><div><b>${esc(u.name||'Unnamed listener')}</b><small>${esc(u.email||u.id)}</small></div></div></td>
      <td><span class="pill ${u.plan?'':'muted'}">${esc(u.plan||'free')}</span></td>
      <td>${fmtDuration(u.seconds)}</td>
      <td>${u.plays}<small class="faint"> ${u.songPlays} songs · ${u.fmPlays} FM</small></td>
      <td class="last-song">${u.lastPlayedName?`<b>${esc(u.lastPlayedName)}</b><small>${ago(u.lastPlayedAt)}</small>`:'<span class="faint">Nothing yet</span>'}</td>
      <td>${u.online?'<span class="badge-live">Online</span>':`<span class="badge-off">${u.loggedOutAt?`Signed out ${ago(u.loggedOutAt)}`:`Seen ${ago(u.lastSeenAt)}`}</span>`}</td>
    </tr>`).join('')
    :'<tr><td colspan="6"><p class="empty-note">No member accounts have visited yet. Share the website to get your first listeners.</p></td></tr>';
  const guestRows=guests.length?guests.map(guestRow).join('')
    :'<tr><td colspan="7"><p class="empty-note">No guest visitors yet. Everyone who arrives without signing in will be listed here under a random code.</p></td></tr>';
  const top=(dash.topItems||[]).length?dash.topItems.map((it,i)=>`<div class="top-row"><span class="top-num">${i+1}</span><div><b>${esc(it.name)}</b><small>${esc(it.mediaType==='song'?'Song':'Radio')} · ${it.listeners} listener${it.listeners===1?'':'s'} · ${ago(it.lastAt)}</small></div><span class="top-plays">${it.plays}×<small>${fmtDuration(it.seconds)}</small></span></div>`).join('')
    :'<p class="empty-note">Nothing has been played yet.</p>';
  const days=dash.days||[];
  const maxDay=Math.max(1,...days.map(d=>d.seconds));
  const chart=days.length?days.map(d=>`<div class="day-bar" title="${d.date}: ${fmtDuration(d.seconds)} · ${d.plays} plays"><i style="height:${Math.max(4,Math.round(d.seconds/maxDay*100))}%"></i><small>${d.date.slice(5)}</small></div>`).join('')
    :'<p class="empty-note">Listening data appears here after the first play.</p>';
  const searches=(dash.recentSearches||[]);
  const searchList=searches.length?searches.map(s=>`<div class="top-row"><div><b>${esc(s.q)}</b><small>${esc(s.by||'Someone')} · ${s.kind==='member'?'member':'guest'}</small></div><span class="top-plays">${ago(s.at)}</span></div>`).join('')
    :'<p class="empty-note">Searches appear here as soon as someone looks for something.</p>';
  const history=(dash.history||[]);
  const historyRows=history.length?history.map(historyRow).join('')
    :'<tr><td colspan="5"><p class="empty-note">No events match these filters yet.</p></td></tr>';
  panel.innerHTML=`
    <div class="stats-grid">${cards.map(([label,value,sub,ic])=>`<div class="stat"><div class="stat-top"><span>${label}</span>${icon(ic)}</div><strong>${value}</strong><small>${sub}</small></div>`).join('')}</div>
    ${filterBar(dash)}
    <div class="split-two">
      <div class="design-panel"><div class="panel-top"><div><h2>Registered listeners</h2><p>Accounts only. Sorted by time listened; the green dot means they are on the site right now.</p></div><span class="panel-icon">◉</span></div>
        <div class="table-scroll"><table class="listener-table"><thead><tr><th>LISTENER</th><th>PLAN</th><th>TIME LISTENED</th><th>PLAYS</th><th>LAST SONG</th><th>STATUS</th></tr></thead><tbody>${rows}</tbody></table></div>
      </div>
      <div class="design-panel"><div class="panel-top"><div><h2>Guest listeners</h2><p>Anyone who arrived without an account. They are identified only by a random code — no name, no e-mail.</p></div><span class="panel-icon">◉</span></div>
        <div class="table-scroll"><table class="listener-table"><thead><tr><th>GUEST</th><th>TIME LISTENED</th><th>PLAYS</th><th>LAST HEARD</th><th>SEARCHES</th><th>SESSIONS</th><th>STATUS</th></tr></thead><tbody>${guestRows}</tbody></table></div>
      </div>
    </div>
    <div class="split-two">
      <div class="design-panel"><div class="panel-top"><div><h2>Most played</h2><p>Top items across members and guests, with how many distinct people reached them.</p></div></div>${top}</div>
      <div class="design-panel"><div class="panel-top"><div><h2>Last three weeks</h2><p>Minutes listened per day.</p></div></div><div class="day-chart">${chart}</div></div>
    </div>
    <div class="split-two">
      <div class="design-panel"><div class="panel-top"><div><h2>Recent searches</h2><p>What people typed into the search box.</p></div></div>${searchList}</div>
      <div class="design-panel"><div class="panel-top"><div><h2>Activity history</h2><p>Every recorded event, newest first. Use the filters above to narrow it to one person, track or session.</p></div><span class="faint">${dash.historyTotal||0} matching</span></div>
        <div class="table-scroll"><table class="listener-table"><thead><tr><th>WHEN</th><th>WHO</th><th>EVENT</th><th>DETAIL</th><th>SESSION</th></tr></thead><tbody>${historyRows}</tbody></table></div>
      </div>
    </div>
    <p class="fine-print">Everything on this page is counted on our own server from events the site sends after a visitor accepts the privacy notice. Guests are never identified beyond a random code, passwords and payment details are never collected, and only this studio account can open this dashboard.</p>`;
  bindImages(panel);
}

/* =========================================================================
   Security centre (server-enforced bot/AI-crawler detection + controls)
   ========================================================================= */
const securityFilters={q:'',level:'',action:'',category:'',source:'',scope:'all',limit:100};
function securityQueryString(){
  const params=new URLSearchParams();
  for(const [k,v] of Object.entries(securityFilters)){if(v===''||v===null||v===undefined)continue;params.set(k,String(v))}
  return params.toString();
}
function readSecurityFilters(){
  const host=$('#security-content');if(!host)return;
  const read=id=>{const el=host.querySelector(`#${id}`);return el?el.value.trim():''};
  securityFilters.q=read('sf-q');securityFilters.level=read('sf-level');securityFilters.action=read('sf-action');securityFilters.category=read('sf-category');securityFilters.source=read('sf-source');securityFilters.scope=read('sf-scope')||'all';
}
/* Separate Website/Builder log folders — independent search, date range and
   pagination per folder. State is mirrored into the URL route (#/security?...). */
const SECURITY_FOLDER_PAGE_SIZE=25;
const securityFolders={
  mainOpen:false,
  website:{open:false,q:'',level:'',action:'',category:'',source:'',from:'',to:'',page:1,loaded:false,total:null},
  builder:{open:false,q:'',level:'',action:'',category:'',source:'',from:'',to:'',page:1,loaded:false,total:null},
};
function securityFolderQuery(scope){
  const f=securityFolders[scope];
  const params=new URLSearchParams({scope,limit:String(SECURITY_FOLDER_PAGE_SIZE),offset:String((f.page-1)*SECURITY_FOLDER_PAGE_SIZE)});
  for(const k of['q','level','action','category','source','from','to']){if(f[k])params.set(k,String(f[k]))}
  return params.toString();
}
function securityEventRows(events){
  if(!events||!events.length)return '<tr><td colspan="7"><p class="empty-note">No matching events in this folder.</p></td></tr>';
  return events.map(ev=>`<tr>
      <td>${esc(securityDateTime(ev.ts))}<div><small class="faint">${ago(ev.ts)}</small></div></td>
      <td><b>${esc(ev.ip)}</b><small class="faint"> ${esc(ev.country||'XX')}${ev.asn?` · AS${esc(ev.asn)}`:''}</small></td>
      <td>${securityLevelBadge(ev.level)}</td>
      <td><span class="pill">${esc(ev.sourceKind||ev.botClass||'browser')}</span><div><small class="faint">${esc(ev.sourceLabel||ev.botLabel||'')}</small></div><div><small class="faint">${esc((ev.ua||'').slice(0,120))}</small></div></td>
      <td class="mono">${esc(ev.method||'')} ${esc(ev.path||'')}<div><small class="faint">${esc(ev.category||'')}</small></div>${(ev.searches||[]).length?`<div>${ev.searches.slice(0,3).map(q=>`<span class="pill muted">${esc(q)}</span>`).join(' ')}</div>`:''}</td>
      <td>${esc(ev.reason||'')}</td>
      <td>${ev.action==='blocked'?'<span class="badge-off">Blocked</span>':ev.action==='challenged'?'<span class="pill">Rate-limited</span>':'<span class="pill muted">Logged</span>'}</td>
    </tr>`).join('');
}
function readSecurityFolderFilters(scope){
  const host=$('#security-content');if(!host)return;
  const f=securityFolders[scope];
  const read=id=>{const el=host.querySelector(`#${id}`);return el?el.value.trim():''};
  f.q=read(`sf-${scope}-q`);f.level=read(`sf-${scope}-level`);f.action=read(`sf-${scope}-action`);f.category=read(`sf-${scope}-category`);f.source=read(`sf-${scope}-source`);f.from=read(`sf-${scope}-from`);f.to=read(`sf-${scope}-to`);
  f.page=1;
}
function clearSecurityFolderFilters(scope){
  Object.assign(securityFolders[scope],{q:'',level:'',action:'',category:'',source:'',from:'',to:'',page:1});
}
function securityFolderPanel(scope,title,subtitle){
  const f=securityFolders[scope];
  return `<details class="design-panel" data-security-folder="${esc(scope)}" ${f.open?'open':''}>
    <summary class="panel-top" style="cursor:pointer;list-style:none"><div><h2>${esc(title)}</h2><p>${subtitle}</p></div><span class="pill" data-folder-total="${esc(scope)}">${f.total===null?'…':f.total+' matching'}</span></summary>
    <div class="filter-bar">
      <input type="search" id="sf-${esc(scope)}-q" placeholder="Search IP, user-agent, path…" value="${esc(f.q)}">
      <select id="sf-${esc(scope)}-level"><option value="">Any level</option>${['critical','high','medium','low'].map(l=>`<option value="${l}" ${f.level===l?'selected':''}>${l}</option>`).join('')}</select>
      <select id="sf-${esc(scope)}-action"><option value="">Any action</option>${['blocked','challenged','logged'].map(a=>`<option value="${a}" ${f.action===a?'selected':''}>${a}</option>`).join('')}</select>
      <select id="sf-${esc(scope)}-category"><option value="">Any category</option>${['streaming-media','admin-api','api','guest-access','listeners','analytics','user-api'].map(c=>`<option value="${c}" ${f.category===c?'selected':''}>${c}</option>`).join('')}</select>
      <select id="sf-${esc(scope)}-source"><option value="">Any source</option>${[['ai','AI-claimed'],['search','Search bots'],['scraper','Scrapers / unknown automation'],['browser','Browsers'],['googlebot','Googlebot claim'],['gptbot-claimed','GPTBot claim'],['claude-claimed','Claude claim']].map(([v,l])=>`<option value="${v}" ${f.source===v?'selected':''}>${l}</option>`).join('')}</select>
      <label><span>From</span><input type="date" id="sf-${esc(scope)}-from" value="${esc(f.from)}"></label>
      <label><span>To</span><input type="date" id="sf-${esc(scope)}-to" value="${esc(f.to)}"></label>
      <button type="button" class="button button-primary" data-security-folder-apply="${esc(scope)}">Apply</button>
      <button type="button" class="button button-outline" data-security-folder-clear="${esc(scope)}">Clear</button>
    </div>
    <div class="table-scroll"><table class="listener-table"><thead><tr><th>WHEN</th><th>SOURCE IP</th><th>THREAT</th><th>CLIENT</th><th>REQUEST</th><th>REASON</th><th>ACTION</th></tr></thead><tbody data-folder-body="${esc(scope)}"><tr><td colspan="7"><p class="empty-note">Loading…</p></td></tr></tbody></table></div>
    <div class="table-pagination"><span data-folder-pageinfo="${esc(scope)}"></span><div class="pagination-buttons"><button type="button" data-security-folder-prev="${esc(scope)}">← Previous</button><button type="button" data-security-folder-next="${esc(scope)}">Next →</button></div></div>
  </details>`;
}
async function renderSecurityFolder(scope){
  const f=securityFolders[scope];
  const body=document.querySelector(`[data-folder-body="${scope}"]`);
  const totalEl=document.querySelector(`[data-folder-total="${scope}"]`);
  const pageEl=document.querySelector(`[data-folder-pageinfo="${scope}"]`);
  if(!body)return;
  let dash;
  try{dash=await api(`/api/admin/security?${securityFolderQuery(scope)}`)}
  catch(e){body.innerHTML=`<tr><td colspan="7"><p class="empty-note">${esc(e.message)}</p></td></tr>`;return}
  f.loaded=true;f.total=dash.eventsTotal||0;
  const pages=Math.max(1,Math.ceil(f.total/SECURITY_FOLDER_PAGE_SIZE));
  if(f.page>pages){f.page=pages;return renderSecurityFolder(scope)}
  body.innerHTML=securityEventRows(dash.events||[]);
  if(totalEl)totalEl.textContent=f.total+' matching';
  if(pageEl)pageEl.textContent=`${f.total?((f.page-1)*SECURITY_FOLDER_PAGE_SIZE+1):0}–${Math.min(f.page*SECURITY_FOLDER_PAGE_SIZE,f.total)} of ${f.total} events`;
  const prev=document.querySelector(`[data-security-folder-prev="${scope}"]`),next=document.querySelector(`[data-security-folder-next="${scope}"]`);
  if(prev)prev.disabled=f.page<=1;
  if(next)next.disabled=f.page>=pages;
  bindImages(body);
}
function securityLevelBadge(level){
  if(level==='critical'||level==='high')return '<span class="badge-off">'+level+'</span>';
  if(level==='medium')return '<span class="pill">Medium</span>';
  return '<span class="pill muted">Low</span>';
}
function securityDateTime(value){
  const ms=typeof value==='number'?value:Date.parse(value||'');
  if(!Number.isFinite(ms))return '—';
  return new Date(ms).toLocaleString(undefined,{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
}
function securitySourceLabel(r){
  return r.sourceLabel||r.botLabel||r.sourceKind||r.botClass||'Browser / user';
}
function securitySearchPreview(r,scope){
  const searches=(Array.isArray(r.recentSearches)?r.recentSearches:[]).filter(s=>!s.scope||scope==='all'||s.scope===scope);
  if(!searches.length)return '<span class="faint">No captured search in this scope</span>';
  return searches.slice(0,3).map(s=>`<span class="pill muted">${esc(s.q||'')}</span>`).join(' ');
}
function securityPathPreview(r,scope){
  const allPaths=Array.isArray(r.recentPaths)&&r.recentPaths.length?r.recentPaths:(Array.isArray(r.lastPaths)?r.lastPaths:[]);
  const paths=allPaths.filter(p=>!p.scope||scope==='all'||p.scope===scope);
  if(!paths.length)return '<span class="faint">—</span>';
  return paths.slice(0,3).map(p=>`<div class="mono">${esc(p.method||'')} ${esc(p.path||'')}<small class="faint"> · ${esc(p.category||'')}</small></div>`).join('');
}
function securityScopeStats(r,scope){
  if(scope==='builder')return{requests:r.builderRequests||0,events:r.builderEvents||0,searches:r.builderSearchCount||0,blocked:r.builderBlocked===true,whitelisted:r.builderWhitelisted===true,lastSeen:r.builderLastSeen||0};
  return{requests:r.websiteRequests||0,events:r.websiteEvents||0,searches:r.websiteSearchCount||0,blocked:r.websiteBlocked===true,whitelisted:r.websiteWhitelisted===true,lastSeen:r.websiteLastSeen||0};
}
function securityIpRows(rows,scope){
  if(!rows.length)return `<tr><td colspan="6"><p class="empty-note">No ${esc(scope)} IPs tracked yet.</p></td></tr>`;
  return rows.map(r=>{
    const st=securityScopeStats(r,scope);
    return `<tr>
      <td><b>${esc(r.ip)}</b><small class="faint"> ${esc(r.country||'XX')}${r.asn?` · AS${esc(r.asn)}`:''}</small><div><small class="faint">First: ${esc(securityDateTime(r.firstSeenAt||r.firstSeen))}</small></div><div><small class="faint">Last (${esc(scope)}): ${esc(securityDateTime(st.lastSeen||r.lastSeenAt||r.lastSeen))} (${ago(st.lastSeen||r.lastSeen)})</small></div></td>
      <td>${securityLevelBadge(r.level)}<small class="faint"> score ${r.score||0}</small></td>
      <td><span class="pill ${r.botClass==='browser'?'muted':''}">${esc(r.sourceKind||r.botClass||'browser')}</span><div><small>${esc(securitySourceLabel(r))}</small></div><div><small class="faint">${esc(r.ua||'')}</small></div></td>
      <td>${st.requests}<small class="faint"> ${esc(scope)} req · ${st.events} events</small><div><small class="faint">Searches (${esc(scope)}): ${st.searches}${r.lastSearchAt?` · last ${ago(r.lastSearchAt)}`:''}</small></div><div>${securitySearchPreview(r,scope)}</div></td>
      <td>${securityPathPreview(r,scope)}<div><small class="faint">Last category: ${esc(r.lastCategory||'—')}</small></div></td>
      <td><div class="row-actions">${st.whitelisted?'<span class="badge-live">Whitelisted</span>':st.blocked?'<span class="badge-off">Blocked</span>':'<span class="pill muted">Watching</span>'}${securityActionButtons(r,scope)}</div></td>
    </tr>`;
  }).join('');
}
function securityAiWatchStrip(watch){
  const sum=(watch&&watch.summary)||{};
  return `<div class="design-panel" style="border-color:rgba(52,211,153,.35);background:linear-gradient(145deg,rgba(52,211,153,.10),rgba(16,185,129,.04))">
    <div class="panel-top"><div><h2><span class="presence on" style="display:inline-block;margin-right:8px"></span>AI Bot Watch — 24/7 LIVE</h2><p>Every non-browser automation request is collected by the server immediately: agent/source claim, IP, country, ASN, user-agent, searched text, endpoint, scope and date-time. Confirmed abuse is challenged/auto-blocked by scope; search engines keep crawling normally.</p></div><span class="badge-live">Watching</span></div>
    <div class="stats-grid">
      <div class="stat"><div class="stat-top"><span>Detected agents</span>${icon('spark')}</div><strong>${sum.detectedAgents||0}</strong><small>unique IP + agent records</small></div>
      <div class="stat"><div class="stat-top"><span>Bot requests</span>${icon('radio')}</div><strong>${sum.requests||0}</strong><small>automation traffic</small></div>
      <div class="stat"><div class="stat-top"><span>Bot searches</span>${icon('search')}</div><strong>${sum.searches||0}</strong><small>captured search queries</small></div>
      <div class="stat"><div class="stat-top"><span>Blocked agents</span>${icon('lock')}</div><strong>${sum.blockedAgents||0}</strong><small>${sum.blockedIps||0} blocked IPs</small></div>
    </div>
  </div>`;
}
function securityAiBlockedRows(bots){
  if(!bots.length)return '<tr><td colspan="8"><p class="empty-note">No AI bots blocked yet. Blocked automation will appear here separately with full evidence.</p></td></tr>';
  return bots.map(b=>{
    const scopes=(b.scopes||[]).join(', ')||'—';
    const searches=(b.recentSearches||[]).slice(0,3).map(s=>`<span class="pill muted">${esc(s.q||'')}</span>`).join(' ');
    const paths=(b.recentPaths||[]).slice(0,3).map(p=>`<div class="mono">${esc(p.path||'')}<small class="faint"> · ${esc(p.scope||'')} · ${esc(p.category||'')}</small></div>`).join('');
    const status=[b.websiteBlocked?'Website blocked':'',b.builderBlocked?'Builder blocked':'',b.websiteWhitelisted?'Website whitelisted':'',b.builderWhitelisted?'Builder whitelisted':''].filter(Boolean).join('<br>')||'Watching';
    return `<tr>
      <td><b>${esc(b.agent||b.sourceKind||'')}</b><div><small>${esc(b.sourceLabel||'')}</small></div><div><small class="faint">${esc(b.botClass||'')} · ${esc(b.sourceKind||'')}</small></div><div><small class="faint">${esc(b.ua||'')}</small></div></td>
      <td><b>${esc(b.ip)}</b><small class="faint"> ${esc(b.country||'XX')}${b.asn?` · AS${esc(b.asn)}`:''}</small><div><small class="faint">First: ${esc(securityDateTime(b.firstSeenAt||b.firstSeen))}</small></div><div><small class="faint">Last: ${esc(securityDateTime(b.lastSeenAt||b.lastSeen))} (${ago(b.lastSeen)})</small></div></td>
      <td>${securityLevelBadge(b.level)}<small class="faint"> score ${b.score||0}</small></td>
      <td>${b.searchCount||0}<small class="faint"> searches</small><div>${searches||'<span class="faint">No captured search</span>'}</div><div><small class="faint">Last search: ${b.lastSearchAt?esc(securityDateTime(b.lastSearchAtIso||b.lastSearchAt)):'—'}</small></div></td>
      <td>${paths||'<span class="faint">—</span>'}<div><small class="faint">Scopes: ${esc(scopes)}</small></div></td>
      <td>${b.requestCount||0}<small class="faint"> req · ${b.eventCount||0} events</small></td>
      <td><span class="badge-off">Blocked</span><div><small class="faint">${status}</small></div><div><small class="faint">Blocked: ${b.blockedAt?esc(securityDateTime(b.blockedAtIso||b.blockedAt)):'—'}</small></div><div><small class="faint">${esc(b.blockReason||'')}</small></div></td>
      <td><div class="row-actions">${securityActionButtonsForBot(b)}</div></td>
    </tr>`;
  }).join('');
}
function securityActionButtonsForBot(b){
  const btn=(action,scope,label)=>`<button type="button" class="button button-outline" data-security-${action}="${esc(b.ip)}" data-security-scope="${esc(scope)}">${label}</button>`;
  return (b.websiteBlocked?btn('unblock','website','Unblock website'):btn('block','website','Block website'))
    +(b.builderBlocked?btn('unblock','builder','Unblock builder'):btn('block','builder','Block builder'))
    +(b.websiteWhitelisted?btn('unwhitelist','website','Unwhitelist'):btn('whitelist','website','Whitelist website'))
    +(b.builderWhitelisted?btn('unwhitelist','builder','Unwhitelist'):btn('whitelist','builder','Whitelist builder'));
}
function securityScopeCard(title,subtitle,summary,rows,scope){
  const blockedLabel=scope==='builder'?'Builder':'Website';
  return `<div class="design-panel"><div class="panel-top"><div><h2>${esc(title)}</h2><p>${subtitle}</p></div><span class="pill">${esc(summary.trackedIps||0)} IPs</span></div>
    <div class="stats-grid">
      <div class="stat"><div class="stat-top"><span>Requests</span>${icon('radio')}</div><strong>${summary.requests||0}</strong><small>${blockedLabel} traffic</small></div>
      <div class="stat"><div class="stat-top"><span>Blocked IPs</span>${icon('lock')}</div><strong>${summary.blockedIps||0}</strong><small>${summary.blocked||0} blocked requests</small></div>
      <div class="stat"><div class="stat-top"><span>Suspicious IPs</span>${icon('eye')}</div><strong>${summary.suspiciousIps||0}</strong><small>risk score ≥ 25</small></div>
      <div class="stat"><div class="stat-top"><span>Searches</span>${icon('search')}</div><strong>${summary.searches||0}</strong><small>captured in this scope</small></div>
    </div>
    <div class="table-scroll"><table class="listener-table"><thead><tr><th>IP · COUNTRY · FIRST/LAST SEEN</th><th>RISK</th><th>SOURCE (normalised)</th><th>SEARCHES &amp; ACTIVITY</th><th>RECENT ENDPOINTS</th><th>CONTROLS</th></tr></thead><tbody>${rows}</tbody></table></div>
  </div>`;
}
function securityActionButtons(r,scope){
  const blocked=scope==='builder'?r.builderBlocked:r.websiteBlocked;
  const whitelisted=scope==='builder'?r.builderWhitelisted:r.websiteWhitelisted;
  return (blocked
    ? `<button type="button" class="button button-outline" data-security-unblock="${esc(r.ip)}" data-security-scope="${esc(scope)}">Unblock ${esc(scope)}</button>`
    : `<button type="button" class="button button-outline" data-security-block="${esc(r.ip)}" data-security-scope="${esc(scope)}">Block ${esc(scope)}</button>`)
    + (whitelisted
    ? `<button type="button" class="button button-outline" data-security-unwhitelist="${esc(r.ip)}" data-security-scope="${esc(scope)}">Unwhitelist</button>`
    : `<button type="button" class="button button-outline" data-security-whitelist="${esc(r.ip)}" data-security-scope="${esc(scope)}">Whitelist</button>`);
}
function bindSecurityActions(host){
  const bind=(sel,url,makeBody,msg)=>host.querySelectorAll(sel).forEach(btn=>btn.addEventListener('click',async()=>{
    const ip=btn.dataset.securityBlock||btn.dataset.securityUnblock||btn.dataset.securityWhitelist||btn.dataset.securityUnwhitelist||'';
    const scope=btn.dataset.securityScope||securityFilters.scope||'website';
    btn.disabled=true;
    try{await api(url,{method:'POST',body:makeBody(ip,scope)});notify(msg)}
    catch(err){notify(err.message)}finally{renderSecurity()}
  }));
  bind('[data-security-block]','/api/admin/security/block',(ip,scope)=>({ip,scope,reason:'Blocked by administrator from Security centre'}),'IP blocked for selected scope.');
  bind('[data-security-unblock]','/api/admin/security/unblock',(ip,scope)=>({ip,scope}),'IP unblocked for selected scope.');
  bind('[data-security-whitelist]','/api/admin/security/whitelist',(ip,scope)=>({ip,scope,whitelisted:true}),'IP whitelisted for selected scope.');
  bind('[data-security-unwhitelist]','/api/admin/security/whitelist',(ip,scope)=>({ip,scope,whitelisted:false}),'IP removed from scoped whitelist.');
}
async function renderSecurity(){
  const host=$('#security-content');if(!host)return;
  host.innerHTML='<p class="empty-note">Loading security events…</p>';
  let dash;
  try{dash=await api(`/api/admin/security?${securityQueryString()}`)}
  catch(e){host.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`;return}
  const s=dash.summary||{};
  const badge=$('#security-badge');
  if(badge){const n=s.blockedIps||0;badge.hidden=!n;badge.textContent=n?String(n):''}
  const cards=[
    ['Blocked IPs',s.blockedIps??0,`${s.blocked||0} blocked requests`,'lock'],
    ['Suspicious IPs',s.suspiciousIps??0,'risk score ≥ 25','eye'],
    ['AI crawler claims',s.aiClaimedEvents??0,'self-declared UA — identity unverified','spark'],
    ['Scraper tools',s.scrapers??0,'curl/python/headless detected','search'],
    ['API abuse events',s.apiAbuse??0,'admin/API probing & floods','radio'],
    ['Streaming protected',s.mediaProtected??0,'media 403s enforced','music'],
    ['Challenged (429)',s.challenged??0,'rate-limited requests','settings'],
    ['Whitelisted IPs',s.whitelistedIps??0,'trusted services allowed','check']
  ];
  // Event logs now live in the separate Website/Builder folders below;
  // the combined list was replaced so the dashboard stays clean. Historical
  // events are preserved server-side and filtered per folder by scope.
  const websiteSummary=s.website||{};
  const builderSummary=s.builder||{};
  const websiteRows=securityIpRows(dash.websiteIps||[],'website');
  const builderRows=securityIpRows(dash.builderIps||[],'builder');
  const aiWatch=dash.aiWatch||{};
  const aiBlockedRows=securityAiBlockedRows(dash.aiBlocked||(aiWatch.blocked||[]));
  host.innerHTML=`
    ${securityAiWatchStrip(aiWatch)}
    <div class="stats-grid">${cards.map(([label,value,sub,ic])=>`<div class="stat"><div class="stat-top"><span>${label}</span>${icon(ic)}</div><strong>${value}</strong><small>${sub}</small></div>`).join('')}</div>
    <div class="design-panel"><div class="panel-top"><div><h2>AI Bot Blocked — detailed</h2><p>Separate list of every automation agent currently blocked (website and/or builder scope), with who searched what, when, from which country/IP/ASN, using which claimed agent (Google / GPTBot / Claude / other AI / scraper tool), recent endpoints, threat level, blocked-at time and reason.</p></div><span class="pill">${(dash.aiBlocked||aiWatch.blocked||[]).length} blocked</span></div>
      <div class="table-scroll"><table class="listener-table"><thead><tr><th>AGENT / SOURCE</th><th>IP · COUNTRY · FIRST/LAST SEEN</th><th>RISK</th><th>WHO SEARCHED WHAT</th><th>RECENT ENDPOINTS</th><th>ACTIVITY</th><th>BLOCK STATUS</th><th>CONTROLS</th></tr></thead><tbody>${aiBlockedRows}</tbody></table></div>
    </div>
    <details class="design-panel" id="security-events-main" ${securityFolders.mainOpen?'open':''}>
      <summary class="panel-top" style="cursor:pointer;list-style:none"><div><h2>Recent Security Events</h2><p>Server-detected suspicious requests, separated by surface. Website events live only in <b>Website Logs</b>; Builder/Admin events live only in <b>Builder Logs</b>. AI-crawler labels are <b>self-declared user-agents only</b>: IP/UA alone cannot prove which service sent a request, so they are scored, not assumed malicious.</p></div><span class="pill">${dash.eventsTotal||0} total</span></summary>
      ${securityFolderPanel('website','Website Logs','Songs, FM, media streaming, public APIs, guest/search/listeners traffic and search/AI/scraper sources.')}
      ${securityFolderPanel('builder','Builder Logs','Builder pages, /api/admin/*, admin login/session flows and private-data probing.')}
    </details>
    ${securityScopeCard('Website Security — public traffic','Songs, FM, media streaming, public APIs, guest/search/listeners traffic and search/AI/scraper sources. Block/Unblock/Whitelist here affects <b>website playback and public APIs only</b> — never Builder or admin access.',websiteSummary,websiteRows,'website')}
    ${securityScopeCard('Builder Security — private admin traffic','Builder pages, /api/admin/*, admin login/session flows, unpublished/private data probing and credential abuse. Block/Unblock/Whitelist here affects <b>Builder/admin access only</b> — it never stops normal website listening.',builderSummary,builderRows,'builder')}
    <p class="fine-print">Protection is enforced in the Worker before routing: blocklisted IPs get 403, abusive automation is rate-limited then auto-blocked, and flagged clients must present a short-lived signed token (10 min) for audio. Legitimate browsers, members, admins and search bots are never impeded. FM streams are third-party URLs and are protected at the detection layer. This log records only security evidence (IP, country, ASN, user-agent, path) — no unrelated personal data.</p>`;
  bindImages(host);
  bindSecurityActions(host);
}

/* =========================================================================
   Help inbox
   ========================================================================= */
async function renderHelp(){
  const host=$('#help-content');if(!host)return;
  host.innerHTML='<p class="empty-note">Loading messages…</p>';
  let data;
  try{data=await api('/api/admin/help')}
  catch(e){host.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`;return}
  const badge=$('#help-badge');
  if(badge)badge.textContent=data.open?String(data.open):'';
  host.innerHTML=`
    <div class="help-summary"><b>${data.open}</b> open · <b>${data.tickets.length}</b> total</div>
    ${data.tickets.length?data.tickets.map(t=>`<article class="ticket ${t.status}" data-ticket="${esc(t.id)}">
      <div class="ticket-head"><div><b>${esc(t.name||'Listener')}</b>${t.email?`<small>${esc(t.email)}</small>`:''}</div><span class="ticket-status ${t.status}">${t.status}</span></div>
      <p class="ticket-q">${esc(t.question)}</p>
      <small class="ticket-meta">${new Date(t.createdAt).toLocaleString()}</small>
      <div class="ticket-actions">
        ${t.status!=='answered'?`<button type="button" class="button button-outline compact" data-ticket-status="answered" data-id="${esc(t.id)}">Mark answered</button>`:`<button type="button" class="button button-outline compact" data-ticket-status="new" data-id="${esc(t.id)}">Re-open</button>`}
        ${t.email?`<a class="button button-outline compact" href="mailto:${esc(t.email)}?subject=${encodeURIComponent('Re: your question on '+(draft.settings.brandName||'TamilAI'))}">Reply by email</a>`:''}
        <button type="button" class="button button-outline compact danger" data-ticket-delete="${esc(t.id)}">Delete</button>
      </div>
      <label class="field ticket-note"><span>Private note</span><textarea rows="2" maxlength="2000" data-ticket-note="${esc(t.id)}" placeholder="What you did about it…">${esc(t.note||'')}</textarea></label>
      <button type="button" class="button button-outline compact" data-ticket-save="${esc(t.id)}">Save note</button>
    </article>`).join(''):'<p class="empty-note">No questions yet. They appear here the moment a listener uses the Help &amp; FAQ form.</p>'}`;
}
document.addEventListener('click',async e=>{
  const refresh=e.target.closest('#listeners-refresh');if(refresh){renderListeners();return}
  const secRefresh=e.target.closest('#security-refresh');if(secRefresh){renderSecurity();return}
  const secApply=e.target.closest('[data-security-apply]');if(secApply){readSecurityFilters();await renderSecurity();notify('Security filters applied.');return}
  const applyFilter=e.target.closest('[data-listener-apply]');
  if(applyFilter){readListenerFilters();await renderListeners();writeBuilderRoute('listeners');notify('Filters applied.');return}
  const resetFilter=e.target.closest('[data-listener-reset]');
  if(resetFilter){clearListenerFilters();await renderListeners();writeBuilderRoute('listeners');notify('Filters cleared.');return}
  const hrefresh=e.target.closest('#help-refresh');if(hrefresh){renderHelp();return}
  const st=e.target.closest('[data-ticket-status]');
  if(st){
    try{await api('/api/admin/help/'+encodeURIComponent(st.dataset.id),{method:'PUT',body:{status:st.dataset.ticketStatus}});await renderHelp();notify('Message updated.')}
    catch(err){notify(err.message)}
    return;
  }
  const ts=e.target.closest('[data-ticket-save]');
  if(ts){
    const note=document.querySelector(`[data-ticket-note="${CSS.escape(ts.dataset.ticketSave)}"]`)?.value||'';
    try{await api('/api/admin/help/'+encodeURIComponent(ts.dataset.ticketSave),{method:'PUT',body:{note}});notify('Note saved.');await renderHelp()}
    catch(err){notify(err.message)}
    return;
  }
  const td=e.target.closest('[data-ticket-delete]');
  if(td){
    if(!confirm('Delete this message?'))return;
    try{await api('/api/admin/help/'+encodeURIComponent(td.dataset.ticketDelete),{method:'DELETE'});await renderHelp();notify('Message deleted.')}
    catch(err){notify(err.message)}
  }
});

/* =========================================================================
   Team & API settings (owner area): PayPal subscriptions, custom gateway,
   automation webhook and sub-accounts.
   ========================================================================= */
let payCfg=null, staffRows=[], editStaffId=null;
async function renderSettings(){
  const host=$('#settings-content');if(!host)return;
  host.innerHTML='<p class="empty-note">Loading settings…</p>';
  const parts=[];
  if(can('payments')){
    try{
      payCfg=await api('/api/admin/payments');
    }catch(e){payCfg=null;parts.push(`<p class="empty-note">${esc(e.message)}</p>`)}
    if(payCfg){
      const pp=payCfg.paypal||{},cu=payCfg.custom||{},au=payCfg.automation||{};
      parts.push(`<div class="design-panel"><div class="panel-top"><div><h2>Payments &amp; API keys</h2><p>These credentials stay on your server. The website only ever sees which provider is active.</p></div><span class="panel-icon">🔒</span></div>
        <form id="pay-form" class="form-grid">
          <label class="field">Provider
            <select id="pay-provider">
              <option value="demo" ${payCfg.provider==='demo'?'selected':''}>Demo — plans activate instantly (testing)</option>
              <option value="paypal" ${payCfg.provider==='paypal'?'selected':''}>PayPal subscriptions (live recurring billing)</option>
              <option value="custom" ${payCfg.provider==='custom'?'selected':''}>Custom gateway / verification API</option>
            </select><small>Switching to PayPal turns the website's Subscribe buttons into real PayPal subscriptions.</small>
          </label>
          <label class="field">PayPal mode
            <select id="pay-mode"><option value="sandbox" ${pp.mode!=='live'?'selected':''}>Sandbox (testing)</option><option value="live" ${pp.mode==='live'?'selected':''}>Live</option></select>
          </label>
          <label class="field full">PayPal client ID<input id="pay-client" maxlength="200" value="${esc(pp.clientId||'')}" placeholder="AeA1QIZ…"></label>
          <label class="field full">PayPal secret<input id="pay-secret" type="password" maxlength="400" placeholder="${pp.secret&&pp.secret.set?`Saved (••••${esc(pp.secret.last4)}) — leave blank to keep`:'Paste your PayPal app secret'}"><small>Stored in data/payments.json (0600). Never sent to the browser.</small></label>
          <label class="field">PayPal plan ID · ${esc(paySymbol(draft.settings))}${esc(draft.settings.plan99Price||'99')}<input id="pay-plan-99" maxlength="40" value="${esc((pp.planIds||{})['99']||'')}" placeholder="P-1234567890"></label>
          <label class="field">PayPal plan ID · ${esc(paySymbol(draft.settings))}${esc(draft.settings.plan199Price||'199')}<input id="pay-plan-199" maxlength="40" value="${esc((pp.planIds||{})['199']||'')}" placeholder="P-1234567890"></label>
          <label class="field">PayPal plan ID · ${esc(paySymbol(draft.settings))}${esc(draft.settings.plan499Price||'499')}<input id="pay-plan-499" maxlength="40" value="${esc((pp.planIds||{})['499']||'')}" placeholder="P-1234567890"></label>
          <label class="field">Return path<input id="pay-return" maxlength="120" value="${esc(pp.returnPath||'/account')}"><small>Where PayPal sends listeners after paying.</small></label>
          <label class="field full">Custom gateway verify URL<input id="pay-verify" maxlength="500" value="${esc(cu.verifyUrl||'')}" placeholder="https://your-api.example/verify"><small>Your endpoint receives <code>{reference, planId, amount, currency}</code> and answers <code>{"paid":true}</code>.</small></label>
          <label class="field full">Custom gateway API key<input id="pay-apikey" type="password" maxlength="400" placeholder="${cu.apiKey&&cu.apiKey.set?`Saved (••••${esc(cu.apiKey.last4)})`:'Optional — sent as X-Api-Key'}"></label>
          <label class="field full">Automation webhook URL<input id="pay-hook" maxlength="500" value="${esc(au.url||'')}" placeholder="https://hooks.example/tamilai"><small>Signed with an HMAC header. Fires on sign-up, subscription and help messages.</small></label>
          <label class="field full">Webhook secret<input id="pay-hooksecret" type="password" maxlength="200" placeholder="${au.secret&&au.secret.set?`Saved (••••${esc(au.secret.last4)})`:'Optional signing secret'}"></label>
          <div class="check-group full">
            <label class="check-row"><input type="checkbox" id="hook-signup" ${au.events?.signup?'checked':''}><span><b>Send new sign-ups</b></span></label>
            <label class="check-row"><input type="checkbox" id="hook-sub" ${au.events?.subscription?'checked':''}><span><b>Send subscription events</b></span></label>
            <label class="check-row"><input type="checkbox" id="hook-help" ${au.events?.help?'checked':''}><span><b>Send help messages</b></span></label>
          </div>
          <p id="pay-error" class="form-error full" role="alert" hidden></p>
          <div class="dialog-actions full inline-actions">
            <button type="button" class="button button-outline" id="pay-test-paypal">Test PayPal keys</button>
            <button type="button" class="button button-outline" id="pay-test-hook">Test webhook</button>
            <button type="submit" class="button button-primary" id="pay-save">Save API settings</button>
          </div>
        </form></div>`);
    }
  }
  if(can('staff')){
    parts.push('<div id="team-accounts"><p class="empty-note">Loading website accounts…</p></div>');
    try{const d=await api('/api/admin/staff');staffRows=d.staff||[];window.__owner=d.owner}
    catch(e){staffRows=[]}
    parts.push(`<div class="design-panel"><div class="panel-top"><div><h2>Team &amp; sub-accounts</h2><p>Give your team their own logins. Managers can edit and publish, analysts can only read the numbers and the help inbox.</p></div><button type="button" class="button button-outline compact" id="staff-add">+ Add sub-account</button></div>
      <div class="movie-row"><img class="round-thumb" src="/assets/logo.svg" alt=""><div class="movie-row-text"><b>${esc(window.__owner?.username||username)}</b><small>Owner · full access including payments and team</small></div><span class="visibility visible"><i></i>You</span><div></div></div>
      <div id="staff-list">${staffRows.length?staffRows.map(x=>`<div class="movie-row" data-staff-row="${esc(x.id)}">
        <img class="round-thumb" src="/assets/logo.svg" alt="">
        <div class="movie-row-text"><b>${esc(x.name)} <span class="pill">${esc(x.roleLabel)}</span></b><small>${esc(x.username)}${x.email?' · '+esc(x.email):''} · last sign-in ${x.lastLoginAt?ago(x.lastLoginAt):'never'}</small></div>
        <span class="visibility ${x.active?'visible':''}"><i></i>${x.active?'Active':'Blocked'}</span>
        <div class="row-actions">
          <button type="button" data-staff-edit="${esc(x.id)}" aria-label="Edit ${esc(x.name)}">${icon('edit')}</button>
          <button type="button" data-staff-toggle="${esc(x.id)}" aria-label="Block or unblock ${esc(x.name)}">${icon('eye')}</button>
          <button type="button" class="delete" data-staff-delete="${esc(x.id)}" aria-label="Delete ${esc(x.name)}">${icon('trash')}</button>
        </div></div>`).join(''):'<p class="empty-note">No sub-accounts yet — add a manager or analyst.</p>'}</div>
      <p class="fine-print">Passwords are hashed with scrypt on this server. Blocking an account signs it out everywhere instantly.</p></div>`);
  }
  if(!parts.length)parts.push('<p class="empty-note">Your account does not have access to this area.</p>');
  host.innerHTML=parts.join('');
  bindImages(host);
  renderTeamSection(true);
}
document.addEventListener('submit',async e=>{
  if(e.target.id!=='pay-form')return;
  e.preventDefault();
  const err=$('#pay-error');const btn=$('#pay-save');
  btn.disabled=true;if(err)err.hidden=true;
  const body={provider:$('#pay-provider').value,
    paypal:{mode:$('#pay-mode').value,clientId:$('#pay-client').value.trim(),secret:$('#pay-secret').value.trim(),
      planIds:{'99':$('#pay-plan-99').value.trim(),'199':$('#pay-plan-199').value.trim(),'499':$('#pay-plan-499').value.trim()},
      returnPath:$('#pay-return').value.trim()||'/account',cancelPath:$('#pay-return').value.trim()||'/account'},
    custom:{verifyUrl:$('#pay-verify').value.trim(),apiKey:$('#pay-apikey').value.trim()},
    automation:{url:$('#pay-hook').value.trim(),secret:$('#pay-hooksecret').value.trim(),
      events:{signup:$('#hook-signup').checked,subscription:$('#hook-sub').checked,help:$('#hook-help').checked}}};
  try{
    await api('/api/admin/payments',{method:'PUT',body});
    notify('API settings saved. Payment buttons update on the website immediately.');
    await renderSettings();
  }catch(ex){if(err){err.textContent=ex.message;err.hidden=false}}
  finally{btn.disabled=false}
});
document.addEventListener('click',async e=>{
  const tp=e.target.closest('#pay-test-paypal');
  if(tp){
    try{const d=await api('/api/admin/payments/test',{method:'POST',body:{target:'paypal'}});notify(d.message||'PayPal looks good.')}
    catch(ex){notify(ex.message)}
    return;
  }
  const th=e.target.closest('#pay-test-hook');
  if(th){
    try{const d=await api('/api/admin/payments/test',{method:'POST',body:{target:'automation'}});notify(d.message||'Webhook tested.')}
    catch(ex){notify(ex.message)}
    return;
  }
  if(e.target.closest('#staff-add')){openStaffDialog(null);return}
  const se=e.target.closest('[data-staff-edit]');
  if(se){openStaffDialog(se.dataset.staffEdit);return}
  const stg=e.target.closest('[data-staff-toggle]');
  if(stg){
    const row=staffRows.find(x=>x.id===stg.dataset.staffToggle);
    if(!row)return;
    try{await api('/api/admin/staff/'+encodeURIComponent(row.id),{method:'PUT',body:{active:!row.active}});await renderSettings();notify(row.active?'Account blocked.':'Account re-activated.')}
    catch(ex){notify(ex.message)}
    return;
  }
  const sd=e.target.closest('[data-staff-delete]');
  if(sd){
    if(!confirm('Delete this sub-account? They will be signed out immediately.'))return;
    try{await api('/api/admin/staff/'+encodeURIComponent(sd.dataset.staffDelete),{method:'DELETE'});await renderSettings();notify('Sub-account deleted.')}
    catch(ex){notify(ex.message)}
  }
});
function openStaffDialog(id){
  const row=id?staffRows.find(x=>x.id===id):null;
  editStaffId=row?row.id:null;
  $('#staff-dialog-title').textContent=row?'Edit sub-account':'Add a sub-account';
  $('#staff-name').value=row?row.name:'';
  $('#staff-username').value=row?row.username:'';
  $('#staff-email').value=row?(row.email||''):'';
  $('#staff-role').value=row?row.role:'manager';
  $('#staff-password').value='';
  $('#staff-password-required').hidden=!!row;
  $('#staff-password-hint').textContent=row?'Leave blank to keep the current password.':'At least 12 characters. They can change it later.';
  $('#staff-active').checked=row?row.active:true;
  $('#staff-delete').hidden=!row;
  noError($('#staff-error'));
  $('#staff-dialog').showModal();
}
document.getElementById('staff-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const err=$('#staff-error');
  const body={name:$('#staff-name').value.trim(),username:$('#staff-username').value.trim(),email:$('#staff-email').value.trim(),
    role:$('#staff-role').value,active:$('#staff-active').checked};
  const pw=$('#staff-password').value;
  if(pw||!editStaffId)body.password=pw;
  try{
    if(editStaffId)await api('/api/admin/staff/'+encodeURIComponent(editStaffId),{method:'PUT',body});
    else await api('/api/admin/staff',{method:'POST',body});
    $('#staff-dialog').close();
    await renderSettings();
    notify(editStaffId?'Sub-account updated.':'Sub-account created — share the username and password with your team.');
  }catch(ex){error(err,ex.message)}
});
document.getElementById('staff-delete')?.addEventListener('click',async()=>{
  if(!editStaffId||!confirm('Delete this sub-account?'))return;
  try{await api('/api/admin/staff/'+encodeURIComponent(editStaffId),{method:'DELETE'});$('#staff-dialog').close();await renderSettings();notify('Sub-account deleted.')}
  catch(ex){error($('#staff-error'),ex.message)}
});

/* =========================================================================
   Homepage sections (custom rows) + Help & FAQ editor
   ========================================================================= */
let sectionDraft=null, faqDraft=null;
function fillSectionPicker(selected){
  const sel=document.getElementById('item-section');
  if(!sel)return;
  const list=(draft.customSections||[]).slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  sel.innerHTML='<option value="">Automatic — Radio / Songs grid</option>'+list.map(s=>`<option value="${esc(s.id)}" ${s.id===selected?'selected':''}>${esc(s.title)}${s.visible===false?' (hidden)':''}</option>`).join('');
  if(selected!==undefined)sel.value=selected||'';
}
function renderCustomSections(){
  const host=document.getElementById('custom-sections-list');if(!host)return;
  if(!Array.isArray(draft.customSections))draft.customSections=[];
  const list=draft.customSections.slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  const hint=document.getElementById('sections-hint');
  if(hint)hint.textContent=`${list.length} custom row${list.length===1?'':'s'} · items assigned to a row leave the automatic grids`;
  host.innerHTML=list.length?list.map(sec=>{
    const count=(sec.itemIds||[]).length;
    const names=(sec.itemIds||[]).slice(0,3).map(id=>(draft.items.find(x=>x.id===id)||{}).name).filter(Boolean);
    return `<div class="movie-row" data-section-row="${esc(sec.id)}">
      <img class="round-thumb" src="${esc((draft.items.find(x=>x.id===(sec.itemIds||[])[0])||{}).coverUrl||fallback)}" alt="" loading="lazy">
      <div class="movie-row-text"><b>${esc(sec.title)}</b><small>${esc(sec.eyebrow||'No eyebrow')} · ${count} item${count===1?'':'s'}${names.length?' · '+esc(names.join(', ')):''}</small></div>
      <span class="visibility ${sec.visible!==false?'visible':''}"><i></i>${sec.visible!==false?'Visible':'Hidden'}</span>
      <div class="row-actions">
        <button type="button" data-section-edit="${esc(sec.id)}" aria-label="Edit ${esc(sec.title)}">${icon('edit')}</button>
        <button type="button" data-section-toggle="${esc(sec.id)}" aria-label="Show or hide ${esc(sec.title)}">${icon('eye')}</button>
        <button type="button" class="delete" data-section-delete="${esc(sec.id)}" aria-label="Delete ${esc(sec.title)}">${icon('trash')}</button>
      </div></div>`;
  }).join(''):'<p class="empty-note">No custom rows yet. Add one and hand-pick the stations or songs it shows.</p>';
}
function sectionPoolRender(term){
  const host=document.getElementById('section-pool');if(!host||!sectionDraft)return;
  const q=String(term||'').toLowerCase().trim();
  const chosen=sectionDraft.itemIds;
  let pool=(draft.items||[]).filter(x=>x.enabled!==false);
  if(q)pool=pool.filter(x=>`${x.name} ${x.category}`.toLowerCase().includes(q));
  else pool=pool.filter(x=>chosen.has(x.id)).concat(pool.filter(x=>!chosen.has(x.id)&&x.featured).slice(0,8)).concat(pool.filter(x=>!chosen.has(x.id)&&!x.featured).slice(0,10));
  pool=pool.slice(0,40);
  host.innerHTML=pool.map(x=>`<label class="pool-row"><input type="checkbox" data-pool-id="${esc(x.id)}" ${chosen.has(x.id)?'checked':''}><img src="${esc(x.coverUrl||fallback)}" alt="" loading="lazy"><span><b>${esc(x.name)}</b><small>${esc(x.mediaType==='song'?'Song':'Live radio')} · ${esc(x.category||'')}</small></span></label>`).join('')||'<p class="empty-note">Nothing matched that search.</p>';
  const count=document.getElementById('section-count');
  if(count)count.textContent=`${chosen.size} selected`;
}
function openSectionDialog(id){
  const sec=id?(draft.customSections||[]).find(x=>x.id===id):null;
  sectionDraft={id:sec?sec.id:null,itemIds:new Set(sec?(sec.itemIds||[]):[])};
  const set=(sel,val)=>{const el=document.querySelector(sel);if(el)el.value=val??''};
  document.getElementById('section-dialog-title').textContent=sec?'Edit section':'Add a section';
  set('#section-title',sec?sec.title:'');set('#section-eyebrow',sec?sec.eyebrow:'');
  set('#section-subtitle',sec?sec.subtitle:'');set('#section-layout',sec?(sec.layout||'grid'):'grid');
  set('#section-rank',sec?sec.rank:100);
  document.getElementById('section-visible').checked=sec?sec.visible!==false:true;
  document.getElementById('section-delete').hidden=!sec;
  set('#section-search','');
  noError(document.getElementById('section-error'));
  sectionPoolRender('');
  document.getElementById('section-dialog').showModal();
}
function sectionSlug(title){
  const base=String(title||'section').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'section';
  let slug=base,n=1;const used=new Set((draft.customSections||[]).map(x=>x.id));
  while(used.has(slug))slug=`${base}-${++n}`;
  return slug;
}
function saveSection(event){
  event.preventDefault();
  const err=document.getElementById('section-error');
  const title=document.getElementById('section-title').value.trim();
  if(!title){error(err,'Give the section a title.');return}
  if(!sectionDraft.itemIds.size){error(err,'Pick at least one station or song for this row.');return}
  if(!Array.isArray(draft.customSections))draft.customSections=[];
  const isNew=!sectionDraft.id;
  if(isNew&&draft.customSections.length>=12){error(err,'You can create up to 12 custom rows.');return}
  const row={id:sectionDraft.id||sectionSlug(title),title,
    eyebrow:document.getElementById('section-eyebrow').value.trim(),
    subtitle:document.getElementById('section-subtitle').value.trim(),
    layout:document.getElementById('section-layout').value,
    rank:Number(document.getElementById('section-rank').value||100),
    visible:document.getElementById('section-visible').checked,
    itemIds:[...sectionDraft.itemIds]};
  const i=draft.customSections.findIndex(x=>x.id===row.id);
  if(i>=0)draft.customSections[i]=row;else draft.customSections.push(row);
  // sync the reverse pointer on every item
  for(const it of draft.items){
    const inRow=row.itemIds.includes(it.id);
    if(inRow)it.sectionId=row.id;
    else if(it.sectionId===row.id)delete it.sectionId;
  }
  markDirty();renderCustomSections();fillSectionPicker();
  document.getElementById('section-dialog').close();
  notify('Section saved to draft. Publish to show it on the website.');
}
function deleteSection(){
  if(!sectionDraft||!sectionDraft.id)return;
  if(!confirm('Delete this homepage row? The items stay in your library.'))return;
  for(const it of draft.items) if(it.sectionId===sectionDraft.id) delete it.sectionId;
  draft.customSections=(draft.customSections||[]).filter(x=>x.id!==sectionDraft.id);
  markDirty();renderCustomSections();fillSectionPicker();
  document.getElementById('section-dialog').close();
}
document.getElementById('section-search')?.addEventListener('input',e=>sectionPoolRender(e.target.value));
document.getElementById('section-pool')?.addEventListener('change',e=>{
  const box=e.target.closest('[data-pool-id]');if(!box||!sectionDraft)return;
  if(box.checked)sectionDraft.itemIds.add(box.dataset.poolId);else sectionDraft.itemIds.delete(box.dataset.poolId);
  document.getElementById('section-count').textContent=`${sectionDraft.itemIds.size} selected`;
});
document.getElementById('section-form')?.addEventListener('submit',saveSection);
document.getElementById('section-delete')?.addEventListener('click',deleteSection);

/* ---------- FAQ editor ---------- */
function renderFaq(){
  const host=document.getElementById('faq-list');if(!host)return;
  if(!Array.isArray(draft.faq))draft.faq=[];
  const list=draft.faq.slice().sort((a,b)=>(a.rank??100)-(b.rank??100));
  const hint=document.getElementById('faq-hint');
  if(hint)hint.textContent=`${list.length} question${list.length===1?'':'s'} · ${list.filter(f=>f.enabled!==false).length} visible on the website`;
  host.innerHTML=list.length?list.map(f=>`<div class="movie-row" data-faq-row="${esc(f.id)}">
      <img class="round-thumb" src="/assets/logo.svg" alt="">
      <div class="movie-row-text"><b>${esc(f.q)}</b><small>${esc(String(f.a||'').slice(0,90))}${String(f.a||'').length>90?'…':''}</small></div>
      <span class="visibility ${f.enabled!==false?'visible':''}"><i></i>${f.enabled!==false?'Visible':'Hidden'}</span>
      <div class="row-actions"><button type="button" data-faq-edit="${esc(f.id)}" aria-label="Edit question">${icon('edit')}</button><button type="button" data-faq-toggle="${esc(f.id)}" aria-label="Show or hide">${icon('eye')}</button><button type="button" class="delete" data-faq-delete="${esc(f.id)}" aria-label="Delete question">${icon('trash')}</button></div>
    </div>`).join(''):'<p class="empty-note">No questions yet — add the ones your listeners ask most.</p>';
}
function openFaqDialog(id){
  const f=id?(draft.faq||[]).find(x=>x.id===id):null;
  faqDraft={id:f?f.id:null};
  document.getElementById('faq-dialog-title').textContent=f?'Edit question':'Add a question';
  document.getElementById('faq-q').value=f?f.q:'';
  document.getElementById('faq-a').value=f?f.a:'';
  document.getElementById('faq-rank').value=f?f.rank:100;
  document.getElementById('faq-enabled').checked=f?f.enabled!==false:true;
  document.getElementById('faq-delete').hidden=!f;
  noError(document.getElementById('faq-error'));
  document.getElementById('faq-dialog').showModal();
}
function saveFaq(event){
  event.preventDefault();
  const err=document.getElementById('faq-error');
  const q=document.getElementById('faq-q').value.trim(), a=document.getElementById('faq-a').value.trim();
  if(q.length<3||a.length<3){error(err,'Add both a question and an answer.');return}
  if(!Array.isArray(draft.faq))draft.faq=[];
  const row={id:faqDraft.id||sectionSlug(q).replace(/^-+|-+$/g,'').slice(0,40)||'faq-'+Date.now(),
    q,a,rank:Number(document.getElementById('faq-rank').value||100),enabled:document.getElementById('faq-enabled').checked};
  const i=draft.faq.findIndex(x=>x.id===row.id);
  if(i>=0)draft.faq[i]=row;else draft.faq.push(row);
  markDirty();renderFaq();
  document.getElementById('faq-dialog').close();
  notify('Question saved to draft. Publish to show it on the website.');
}
document.getElementById('faq-form')?.addEventListener('submit',saveFaq);
document.getElementById('faq-delete')?.addEventListener('click',()=>{
  if(!faqDraft||!faqDraft.id||!confirm('Delete this question?'))return;
  draft.faq=(draft.faq||[]).filter(f=>f.id!==faqDraft.id);
  markDirty();renderFaq();
  document.getElementById('faq-dialog').close();
});
document.addEventListener('click',e=>{
  if(e.target.closest('#section-add')){openSectionDialog(null);return}
  const se=e.target.closest('[data-section-edit]');if(se){openSectionDialog(se.dataset.sectionEdit);return}
  const st=e.target.closest('[data-section-toggle]');
  if(st){const sec=(draft.customSections||[]).find(x=>x.id===st.dataset.sectionToggle);if(sec){sec.visible=sec.visible===false;markDirty();renderCustomSections()}return}
  const sd=e.target.closest('[data-section-delete]');
  if(sd){const sec=(draft.customSections||[]).find(x=>x.id===sd.dataset.sectionDelete);
    if(sec&&confirm(`Delete “${sec.title}”?`)){for(const it of draft.items) if(it.sectionId===sec.id) delete it.sectionId;
      draft.customSections=draft.customSections.filter(x=>x.id!==sec.id);markDirty();renderCustomSections();fillSectionPicker();notify('Section deleted from the draft.')}
    return}
  if(e.target.closest('#faq-add')){openFaqDialog(null);return}
  const fe=e.target.closest('[data-faq-edit]');if(fe){openFaqDialog(fe.dataset.faqEdit);return}
  const ft=e.target.closest('[data-faq-toggle]');
  if(ft){const f=(draft.faq||[]).find(x=>x.id===ft.dataset.faqToggle);if(f){f.enabled=f.enabled===false;markDirty();renderFaq()}return}
  const fd=e.target.closest('[data-faq-delete]');
  if(fd){const f=(draft.faq||[]).find(x=>x.id===fd.dataset.faqDelete);
    if(f&&confirm('Delete this question?')){draft.faq=draft.faq.filter(x=>x.id!==f.id);markDirty();renderFaq();notify('Question deleted from the draft.')}}
});


/* =========================================================================
   v7 — Website accounts, granular permissions, studio settings and the
   realtime listener board.
   ========================================================================= */
let teamData=null, teamFeatures=[], teamEditing=null, liveTimer=null;

function teamRoleBadge(role){
  const map={superadmin:['Super admin','gold'],admin:['Admin','coral'],manager:['Manager','lilac'],member:['Member','muted']};
  const [label,tone]=map[role]||['Member','muted'];
  return `<span class="pill ${tone}">${label}</span>`;
}
function permCheckboxes(perms,role){
  return teamFeatures.map(f=>`<label class="perm-item"><input type="checkbox" data-perm="${esc(f.key)}" ${perms&&perms[f.key]?'checked':''}><span><b>${esc(f.label)}</b><small>${esc(f.hint||'')}</small></span></label>`).join('');
}
function readPerms(){
  const out={};
  document.querySelectorAll('#team-perms [data-perm]').forEach(box=>{out[box.dataset.perm]=box.checked});
  return out;
}
function syncStudioFields(){
  const allow=document.getElementById('team-studio')?.checked;
  const role=document.getElementById('team-role')?.value;
  const adminRole=role==='superadmin'||role==='admin';
  const studioBox=document.getElementById('team-studio');
  if(studioBox){
    if(!adminRole&&studioBox.checked&&!teamEditing?.studio){studioBox.checked=false}
    studioBox.disabled=!adminRole&&!teamEditing?.studio;
  }
  ['team-username','team-staffrole'].forEach(id=>{const el=document.getElementById(id);if(el)el.disabled=!document.getElementById('team-studio')?.checked});
  const state=document.getElementById('team-studio-state');
  if(state)state.textContent=document.getElementById('team-studio')?.checked?'Studio login enabled':(adminRole?'Studio available — tick to create a login':'Admins only');
  const count=document.getElementById('team-perm-count');
  if(count){const n=Object.values(readPerms()).filter(Boolean).length;count.textContent=`${n} enabled`}
}
function openTeamDialog(id){
  if(!teamData){notify('Team data is still loading.');return}
  const user=id?(teamData.users||[]).find(u=>u.id===id):null;
  teamEditing=user||null;
  document.getElementById('team-dialog-title').textContent=user?'Edit website account':'Add a website account';
  document.getElementById('team-name').value=user?user.name:'';
  document.getElementById('team-email').value=user?user.email:'';
  const pw=document.getElementById('team-password');pw.value='';
  pw.placeholder=user?'Leave blank to keep the current password':'At least 8 characters';
  document.getElementById('team-password-required').textContent=user?'':'*';
  document.getElementById('team-role').value=user?user.role:'member';
  document.getElementById('team-active').checked=user?user.active!==false:true;
  document.getElementById('team-studio').checked=!!(user&&user.studio);
  document.getElementById('team-username').value=user&&user.studio?user.studio.username:'';
  document.getElementById('team-staffrole').value=user&&user.studio?user.studio.staffRole:'manager';
  document.getElementById('team-perms').innerHTML=permCheckboxes(user?user.perms:null,user?user.role:'member');
  document.getElementById('team-delete').hidden=!user;
  noError(document.getElementById('team-error'));
  syncStudioFields();
  document.getElementById('team-dialog').showModal();
}
async function saveTeam(event){
  event.preventDefault();
  const err=document.getElementById('team-error');
  const name=document.getElementById('team-name').value.trim();
  const email=document.getElementById('team-email').value.trim();
  const password=document.getElementById('team-password').value;
  const role=document.getElementById('team-role').value;
  const active=document.getElementById('team-active').checked;
  const perms=readPerms();
  const studio=document.getElementById('team-studio').checked;
  const username=document.getElementById('team-username').value.trim();
  const staffRole=document.getElementById('team-staffrole').value;
  if(name.length<2){error(err,'Add their name.');return}
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){error(err,'Enter a valid email — it is their website login.');return}
  if(!teamEditing&&password.length<8){error(err,'Set a password of at least 8 characters.');return}
  if(studio&&!username&&!teamEditing?.studio){error(err,'Add a studio username for builder access.');return}
  if(studio)perms.builder=true;
  const body={name,email,role,active,perms,password:password||undefined};
  if(studio){
    body.studio=true;body.username=username;body.staffRole=staffRole;
    if(teamEditing?.studio&&!username)body.username=teamEditing.studio.username;
  }
  const btn=document.getElementById('team-save');if(btn)btn.disabled=true;
  try{
    if(teamEditing) await api('/api/admin/team/'+teamEditing.id,{method:'PUT',body});
    else await api('/api/admin/team',{method:'POST',body});
    document.getElementById('team-dialog').close();
    notify(teamEditing?'Website account updated.':'Website account created — they can sign in right away.');
    await renderTeamSection(true);
  }catch(e){error(err,e.message)}
  finally{if(btn)btn.disabled=false}
}
async function renderTeamSection(force){
  const host=document.getElementById('team-accounts');
  if(!host)return;
  if(!teamData||force){
    host.innerHTML='<p class="empty-note">Loading website accounts…</p>';
    try{teamData=await api('/api/admin/team');teamFeatures=teamData.features||[]}
    catch(e){host.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`;return}
  }
  const users=teamData.users||[];
  const roles=teamData.roles||[];
  const rows=users.length?users.map(u=>`<div class="team-row" data-team-row="${esc(u.id)}">
      <img class="round-thumb" src="${esc(u.avatarUrl||'/assets/logo.svg')}" alt="">
      <div class="team-row-text"><b>${esc(u.name)} ${teamRoleBadge(u.role)} ${u.online?'<span class="badge-live">Online</span>':''}</b>
        <small>${esc(u.email)} · ${esc(u.plan==='free'?'Free plan':u.plan+' plan')} · joined ${ago(u.createdAt)}</small>
        <small class="team-perm-sum">${esc(Object.entries(u.perms||{}).filter(([k,v])=>v).map(([k])=>k).join(' · ')||'no website controls')}</small>
      </div>
      <span class="visibility ${u.active!==false?'visible':''}"><i></i>${u.active!==false?'Active':'Blocked'}</span>
      <span class="pill ${u.studio?'coral':'muted'}">${u.studio?'Studio · '+esc(u.studio.staffRole):'Website only'}</span>
      <div class="row-actions">
        <button type="button" data-team-edit="${esc(u.id)}" aria-label="Edit ${esc(u.name)}">${icon('edit')}</button>
        <button type="button" data-team-toggle="${esc(u.id)}" aria-label="Block or unblock ${esc(u.name)}">${icon('eye')}</button>
        <button type="button" class="delete" data-team-delete="${esc(u.id)}" aria-label="Delete ${esc(u.name)}">${icon('trash')}</button>
      </div>
    </div>`).join(''):'<p class="empty-note">No website accounts yet. Create one to give someone their own login and controls.</p>';
  const roleCards=roles.map(r=>`<div class="role-card"><div class="role-head"><b>${esc(r.label)}</b><span class="pill ${r.key==='superadmin'?'gold':r.key==='admin'?'coral':r.key==='manager'?'lilac':'muted'}">${r.key==='superadmin'||r.key==='admin'?'Studio + website':'Website only'}</span></div>
      <p>${esc(r.hint||'')}</p>
      <div class="role-perms">${teamFeatures.filter(f=>r.perms&&r.perms[f.key]).map(f=>`<span>${esc(f.label)}</span>`).join('')||'<span>Chosen per person</span>'}</div></div>`).join('');
  host.innerHTML=`<div class="design-panel"><div class="panel-top"><div><h2>Website accounts</h2><p>These people sign in on the website. Each one sees only the controls you tick for them; the Studio link appears for admins only.</p></div><button type="button" class="button button-outline compact" id="team-add">+ Add website account</button></div>
      <div class="team-list">${rows}</div>
      <p class="fine-print">Blocking an account signs them out immediately. Deleting removes their login, their plan and any linked studio access.</p></div>
    <div class="design-panel"><div class="panel-top"><div><h2>Roles &amp; permissions</h2><p>Super admin has everything with no restriction. Admin adds the studio. Managers are website-only. Every checkbox in the editor overrides the role default.</p></div><span class="panel-icon">◉</span></div>
      <div class="role-grid">${roleCards}</div></div>`;
}
async function renderStorageDashboard(){
 const host=document.getElementById('storage-dashboard');if(!host)return;
 try{
  const d=await api('/api/admin/own-storage/dashboard');
  const counts=d.counts||{},health=d.health||{},conn=d.connection||{};
  const provider=d.provider==='own'?'Own Storage':'Cloudflare R2';
  const healthValue=health.ok?'Online':health.reachable?(health.status?String(health.status).replace(/^./,c=>c.toUpperCase()):'Degraded'):'Unreachable';
  const healthNote=health.ok?String(health.storage||'storage connected'):(health.error||'health check did not pass');
  const stat=(label,value,note)=>`<div class="stat"><div class="stat-top"><span>${esc(label)}</span></div><strong>${esc(value)}</strong><small>${esc(note||'')}</small></div>`;
  host.innerHTML=[
   stat('Active storage provider',provider,'default for new uploads'),
   stat('API connection',conn.status==='connected'?'Connected':conn.usable?'Ready':'No API key',conn.keySource==='env'?'Key supplied by the Worker environment':conn.keySource==='stored'?'Key stored encrypted':(conn.error||'Add an Own Storage API key')),
   stat('Storage health',healthValue,healthNote),
   stat('Storage API URL',d.baseUrl||'—','Own Storage base URL'),
   stat('Last successful connection',conn.lastConnectedAt?new Date(conn.lastConnectedAt).toLocaleString():'Never','when the API key last verified'),
   stat('Total uploaded files',String(counts.total??0),'recorded by this Builder'),
   stat('Songs',String(counts.songs??0),'audio uploads'),
   stat('FM audio',String(counts.fm??0),'radio uploads'),
   stat('Thumbnail',String(counts.thumbnails??0),'image uploads'),
   stat('Trash',String(counts.trash??0),'files in provider Trash'),
   stat('Used space','Unavailable','no capacity endpoint'),
   stat('Available space','Unavailable','no capacity endpoint'),
  ].join('');
 }catch(err){host.innerHTML=`<p class="form-error" role="alert">${esc(err.message)}</p>`}
}
function renderStudioSettings(){
  const host=document.getElementById('preferences-content');if(!host)return;
  host.innerHTML='<p class="empty-note">Loading settings…</p>';
  api('/api/admin/settings').then(async d=>{
    const s=d.settings||{}, f=d.features||{};
    let ownStorage;
    try{ownStorage=await api('/api/admin/own-storage/status');defaultStorageProvider=ownStorage.defaultProvider==='own'?'own':'r2'}
    catch(e){const d=e.data||{};ownStorage={status:'error',configured:Boolean(d.configured),last4:d.last4||'',verifiedAt:d.verifiedAt||null,error:e.message,defaultProvider:d.defaultProvider||defaultStorageProvider}}
    const num=(key,label,hint,min,max)=>`<label class="field">${label}<input type="number" id="pref-${key}" value="${esc(s[key]??'')}" min="${min}" max="${max}"><small>${esc(hint||'')}</small></label>`;
    const text=(key,label,hint,max=160,full)=>`<label class="field ${full?'full':''}">${label}<input id="pref-${key}" maxlength="${max}" value="${esc(s[key]??'')}"><small>${esc(hint||'')}</small></label>`;
    const toggle=(key,label,hint)=>`<label class="check-row"><input type="checkbox" id="pref-${key}" ${s[key]!==false?'checked':''}><span><b>${esc(label)}</b><small>${esc(hint||'')}</small></span></label>`;
    host.innerHTML=`
     <div class="stats-grid">
       <div class="stat"><div class="stat-top"><span>Published revision</span>${icon('upload')}</div><strong>${esc(d.site?.revision??'—')}</strong><small>live on the website</small></div>
       <div class="stat"><div class="stat-top"><span>Library items</span>${icon('music')}</div><strong>${esc(d.storage?.items??0)}</strong><small>stations and songs</small></div>
       <div class="stat"><div class="stat-top"><span>Website accounts</span>${icon('disc')}</div><strong>${esc(d.storage?.users??0)}</strong><small>listeners with a login</small></div>
       <div class="stat"><div class="stat-top"><span>Checkouts</span>${icon('settings')}</div><strong>${esc(d.storage?.orders??0)}</strong><small>${esc(d.otp?.mode==='webhook'?'OTP via webhook':'OTP demo mode')}</small></div>
     </div>
     <form id="pref-form">
     <div class="design-panel"><div class="panel-top"><div><h2>Website &amp; brand</h2><p>Names and contact details used across the site and in receipts.</p></div></div>
       <div class="form-grid">
         ${text('brandName','Site name','Brand name shown across the site and receipts',40)}
         ${text('brandTagline','Brand tagline','Small line under the brand',120)}
         ${text('contactEmail','Support email','Listeners reply to this address',160)}
         ${text('supportPhone','Support phone','Shown in receipts and help replies',40)}
       </div>
     </div>
     <div class="design-panel"><div class="panel-top"><div><h2>Access &amp; preview rules</h2><p>How much of the library a visitor hears before signing in or subscribing.</p></div></div>
       <div class="form-grid">
         <label class="field">Access mode<select id="pref-accessMode">
           <option value="paid" ${s.accessMode!=='free'?'selected':''}>Paid — preview until a plan is active</option>
           <option value="free" ${s.accessMode==='free'?'selected':''}>Free — signed-in members hear everything</option>
         </select><small>The storefront and checkout are unaffected by this switch.</small></label>
         ${num('guestPreviewSeconds','Guest preview (seconds)','How long a visitor can listen before the sign-in prompt',5,600)}
         ${num('guestSongs','Songs visible without a plan','Used when an account has no full-library permission',0,1000)}
         ${num('nagSeconds','Upgrade reminder every (seconds)','Set 0 to hide the reminder',0,3600)}
         ${num('minPasswordLength','Minimum password length','Applies to new and changed passwords',8,64)}
       </div>
     </div>
     <div class="design-panel"><div class="panel-top"><div><h2>Website features</h2><p>Switch whole features off for everyone. Per-account permissions still apply on top.</p></div></div>
       <div class="check-group form-grid">
         ${toggle('downloadsEnabled','Downloads','Download buttons and the Downloads page')}
         ${toggle('lyricsEnabled','Lyrics','Lyrics tab and lyric text')}
         ${toggle('assistantEnabled','AI assistant','Ask-AI button on the website')}
         ${toggle('helpEnabled','Help &amp; FAQ','FAQ list and the question form')}
         ${toggle('plansVisible','Plans visible','Show prices and the checkout')}
         ${toggle('celebrationsEnabled','Celebration burst','Flower burst when a subscription succeeds')}
         ${toggle('registrationsOpen','New sign-ups open','Switch off to stop new accounts')}
         ${toggle('maintenanceMode','Maintenance mode','Show a maintenance note instead of the catalogue')}
       </div>
       <div class="form-grid">${text('maintenanceText','Maintenance message','Shown to visitors while maintenance mode is on',240,true)}${text('registrationsClosedText','Sign-ups closed message','Shown when registrations are switched off',200,true)}</div>
     </div>
     <div class="design-panel"><div class="panel-top"><div><h2>Payments &amp; checkout</h2><p>Prices, currency, the UPI QR code and how the one-time code is delivered.</p></div></div>
       <div class="form-grid">
         ${text('payCurrency','Currency code','Three letters, e.g. INR or USD',3)}
         ${num('plan99Price','Starter price','Monthly price for the entry plan',0,100000)}
         ${num('plan199Price','Plus price','Monthly price for the middle plan',0,100000)}
         ${num('plan499Price','Pro price','Monthly price for the top plan',0,100000)}
         ${text('upiId','UPI ID (QR code)','The VPA shown inside the checkout QR code',120)}
         ${text('upiName','UPI payee name','Name shown in the listener UPI app',80)}
         <label class="field">One-time code delivery<select id="pref-otpMode">
           <option value="demo" ${d.otp?.mode!=='webhook'?'selected':''}>Demo — the code is shown in the checkout</option>
           <option value="webhook" ${d.otp?.mode==='webhook'?'selected':''}>Webhook — send it with your SMS/WhatsApp API</option>
         </select><small>${d.otp?.webhook?'Webhook URL is configured on the Team &amp; API tab.':'Add a webhook URL on the Team &amp; API tab first.'}</small></label>
       </div>
       <p class="fine-print">A plan is only granted after billing details, payment and a verified one-time code. Card numbers and CVV are validated in memory and never stored — only the brand, last four digits and billing PIN.</p>
     </div>
     <div class="design-panel"><div class="panel-top"><div><h2>Celebration</h2><p>What listeners see the moment a subscription succeeds.</p></div></div>
       <div class="form-grid">${text('celebrateMessage','Celebration line','Shown with the flower burst',160,true)}</div>
     </div>
     <p id="pref-error" class="form-error" role="alert" hidden></p>
     <div class="dialog-actions inline-actions settings-actions-bar">
       <button type="button" class="button button-outline" id="pref-save-draft">Save to draft</button>
       <button type="submit" class="button button-primary" id="pref-save">Save &amp; apply now</button>
     </div>
      </form>
      <div class="design-panel"><div class="panel-top"><div><h2>Storage dashboard</h2><p>Live status reported by the selected storage provider. Capacity stays unavailable until the Own Storage API exposes a genuine capacity endpoint.</p></div><span class="panel-icon">▤</span></div>
        <div class="stats-grid" id="storage-dashboard"><p class="empty-note">Loading storage status…</p></div>
      </div>
      <div class="design-panel"><div class="panel-top"><div><h2>Storage</h2><p>Choose the default for Builder image uploads and connect Own Storage independently from Cloudflare R2.</p></div><span class="panel-icon">🔒</span></div>
       <div class="form-grid">
         <label class="field">Default storage for website image uploads<select id="storage-default-provider"><option value="r2" ${ownStorage.defaultProvider!=='own'?'selected':''}>Cloudflare R2</option><option value="own" ${ownStorage.defaultProvider==='own'?'selected':''}>Own Storage</option></select><small>Song and station uploads also have a per-item storage choice. Existing media is never moved when this changes.</small></label>
         <div class="field"><span>Own Storage connection</span><p><span id="own-storage-status" class="pill ${ownStorage.status==='connected'?'coral':ownStorage.status==='error'?'danger':'muted'}">${ownStorage.status==='connected'?'Connected':ownStorage.status==='error'?'Error':'Disconnected'}</span>${ownStorage.last4?` <small>Key ending ${esc(ownStorage.last4)}</small>`:''}</p></div>
         <form id="own-storage-form" class="form-grid full">
           <label class="field full">Own Storage API key<input id="own-storage-api-key" type="password" maxlength="400" autocomplete="new-password" placeholder="${ownStorage.configured?`Saved (••••${esc(ownStorage.last4||'')}) — leave blank to test the saved key`:'Enter your API key'}"><small>Sent only to the authenticated Worker over HTTPS. The Worker verifies it and stores it encrypted; it is never returned to the browser.</small></label>
           <p id="own-storage-message" class="form-error full" role="alert" hidden></p>
           <div class="dialog-actions full inline-actions"><button type="submit" class="button button-primary" id="own-storage-connect">Save and Test Connection</button><button type="button" class="button button-outline" id="own-storage-disconnect" ${ownStorage.configured?'':'disabled'}>Disconnect</button><button type="button" class="button button-outline" id="storage-provider-save">Save default provider</button></div>
         </form>
       </div>
       <p class="fine-print">Cloudflare R2 remains available. Own Storage does not document storage-usage or active-file-list endpoints, so those totals are unavailable here. Builder items remain manageable, and provider Trash is shown in the Trash section.</p>
     </div>`;
    if(ownStorage.status==='error'){
      const msg=document.getElementById('own-storage-message');
      if(msg){msg.className='form-error full';error(msg,ownStorage.error||'Own Storage status could not be checked.')}
    }
    renderStorageDashboard();
    const collect=()=>{
      const out={accessMode:document.getElementById('pref-accessMode').value,otpMode:document.getElementById('pref-otpMode').value};
      for(const key of ['brandName','brandTagline','contactEmail','supportPhone','payCurrency','upiId','upiName','maintenanceText','registrationsClosedText','celebrateMessage']){
        const el=document.getElementById('pref-'+key);if(el)out[key]=el.value.trim();
      }
      for(const key of ['guestPreviewSeconds','guestSongs','nagSeconds','minPasswordLength','plan99Price','plan199Price','plan499Price']){
        const el=document.getElementById('pref-'+key);if(el)out[key]=Number(el.value);
      }
      for(const key of ['downloadsEnabled','lyricsEnabled','assistantEnabled','helpEnabled','plansVisible','celebrationsEnabled','registrationsOpen','maintenanceMode']){
        const el=document.getElementById('pref-'+key);if(el)out[key]=el.checked;
      }
      return out;
    };
    const save=async(mode)=>{
      const err=document.getElementById('pref-error');
      const btn=mode==='draft'?document.getElementById('pref-save-draft'):document.getElementById('pref-save');
      if(btn)btn.disabled=true;
      try{
        const r=await api('/api/admin/settings'+(mode==='draft'?'?mode=draft':''),{method:'PUT',body:collect()});
        if(draft&&mode==='live'){
          // keep the draft in step so publishing later does not undo the settings
          draft.settings={...(draft.settings||{}),...collect()};
        }
        notify(mode==='draft'?'Settings saved to the draft.':'Settings saved and applied to the live website.');
        if(err)err.hidden=true;
        await loadDraft().catch(()=>{});
        renderStudioSettings();
      }catch(e){error(err,e.message)}
      finally{if(btn)btn.disabled=false}
    };
    document.getElementById('pref-form')?.addEventListener('submit',e=>{e.preventDefault();save('live')});
    document.getElementById('pref-save-draft')?.addEventListener('click',()=>save('draft'));
    document.getElementById('own-storage-form')?.addEventListener('submit',async e=>{
      e.preventDefault();
      const input=document.getElementById('own-storage-api-key'),button=document.getElementById('own-storage-connect');
      const message=document.getElementById('own-storage-message'),status=document.getElementById('own-storage-status');
      button.disabled=true;message.hidden=true;
      try{
        const result=await api('/api/admin/own-storage/connect',{method:'POST',body:{apiKey:input.value}});
        defaultStorageProvider=result.defaultProvider==='own'?'own':'r2';
        document.getElementById('storage-default-provider').value=defaultStorageProvider;
        input.value='';input.placeholder=`Saved (••••${result.last4}) — leave blank to test the saved key`;
        status.textContent='Connected';status.className='pill coral';
        document.getElementById('own-storage-disconnect').disabled=false;
        message.hidden=false;message.className='fine-print full';message.textContent='Connection verified and key saved securely.';
        ownStorageStatusCache=null;ownStorageStatusAt=0;renderOwnStorageLibrary();
        notify('Own Storage connected.');
      }catch(err){
        status.textContent='Error';status.className='pill danger';
        message.className='form-error full';
        error(message,err.message);
      }finally{button.disabled=false}
    });
    document.getElementById('own-storage-disconnect')?.addEventListener('click',async()=>{
      if(!confirm('Disconnect Own Storage? This removes the saved encrypted key but does not delete any stored files.'))return;
      const button=document.getElementById('own-storage-disconnect'),status=document.getElementById('own-storage-status'),input=document.getElementById('own-storage-api-key');
      button.disabled=true;
      try{
        const result=await api('/api/admin/own-storage/disconnect',{method:'POST'});
        status.textContent='Disconnected';status.className='pill muted';input.placeholder='Enter your API key';input.value='';
        document.getElementById('own-storage-connect').disabled=false;
        noError(document.getElementById('own-storage-message'));
        ownStorageStatusCache={status:'disconnected',configured:false};ownStorageStatusAt=Date.now();renderOwnStorageLibrary();
        notify('Own Storage disconnected. Stored files were not changed.');
      }catch(err){notify(err.message)}
      finally{button.disabled=false}
    });
    document.getElementById('storage-provider-save')?.addEventListener('click',async e=>{
      const button=e.currentTarget,provider=document.getElementById('storage-default-provider').value;
      button.disabled=true;
      try{await api('/api/admin/own-storage/provider',{method:'POST',body:{provider}});defaultStorageProvider=provider;notify('Default upload storage saved.')}
      catch(err){notify(err.message)}
      finally{button.disabled=false}
    });
  }).catch(e=>{host.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`});
}

/* ---------- realtime listener board ---------- */
async function paintLiveBoard(){
  const host=document.getElementById('live-board');if(!host)return;
  let d;
  try{d=await api('/api/listeners/live')}catch(e){host.innerHTML=`<p class="empty-note">${esc(e.message)}</p>`;return}
  const members=d.members||[],guests=d.guests||[];
  const everyone=[...members,...guests].sort((a,b)=>b.lastSeen-a.lastSeen);
  const rows=everyone.length?everyone.map(u=>`<tr>
      <td><div class="user-cell"><span class="presence ${u.online?'on':''}"></span>${u.avatar?`<img src="${esc(u.avatar)}" alt="">`:`<span class="guest-chip">${u.kind==='member'?'M':'G'}</span>`}<div><b>${esc(u.name||'Guest')}</b><small>${esc(u.kind==='member'?(u.email||u.uid):`code ${esc(String(u.vid||'').slice(0,8))}`)}</small></div></div></td>
      <td><span class="pill ${u.kind==='member'?'':'muted'}">${u.kind==='member'?'Member':'Guest'}</span></td>
      <td>${u.contentTitle?`<b>${esc(u.contentTitle)}</b><small>${u.playing?'<span class="badge-live">Playing</span>':'paused'} · ${esc(u.mediaType==='song'?'Song':'Radio')}</small>`:'<span class="faint">Not playing</span>'}</td>
      <td>${fmtDuration(Math.round(u.listenedMs/1000))}<small class="faint"> of ${fmtDuration(Math.round(u.sessionMs/1000))}</small></td>
      <td>${u.plays}<small class="faint"> plays</small></td>
      <td>${u.searches}</td>
      <td>${u.page?`<span class="pill muted">${esc(u.page)}</span>`:'<span class="faint">—</span>'}</td>
      <td>${u.online?'<span class="badge-live">Online</span>':`<span class="badge-off">Seen ${ago(u.lastSeen)}</span>`}</td>
    </tr>`).join('')
    :'<tr><td colspan="8"><p class="empty-note">Nobody is listening right now. Open the website on your phone — once a visitor accepts the privacy notice, they appear here live.</p></td></tr>';
  const feed=(d.feed||[]).length?(d.feed||[]).slice(0,16).map(f=>`<div class="feed-row"><span class="feed-type ${esc(f.type)}">${f.type==='search'?'🔍':f.type==='play_start'?'▶':f.type==='login'?'✓':f.type==='logout'?'⏻':'•'}</span><div><b>${esc(f.name||'Someone')}</b><small>${esc(f.text||f.type)}</small></div><span class="feed-time">${f.online?'<span class="badge-live">now</span>':ago(f.at)}</span></div>`).join('')
    :'<p class="empty-note">Searches, plays and sign-ins appear here the moment they happen.</p>';
  const c=d.counts||{};
  host.innerHTML=`
    <div class="stats-grid live-stats">
      <div class="stat"><div class="stat-top"><span>Online now</span>${icon('spark')}</div><strong>${c.online||0}</strong><small>listening tabs open</small></div>
      <div class="stat"><div class="stat-top"><span>Members online</span>${icon('disc')}</div><strong>${c.membersOnline||0}</strong><small>signed-in listeners</small></div>
      <div class="stat"><div class="stat-top"><span>Guests online</span>${icon('eye')}</div><strong>${c.guestsOnline||0}</strong><small>not signed in</small></div>
      <div class="stat"><div class="stat-top"><span>Playing right now</span>${icon('music')}</div><strong>${c.playing||0}</strong><small>${c.playingSongs||0} songs · ${c.playingFm||0} FM</small></div>
      <div class="stat"><div class="stat-top"><span>Sessions today</span>${icon('settings')}</div><strong>${c.sessionsToday||0}</strong><small>started since midnight</small></div>
      <div class="stat"><div class="stat-top"><span>Updated</span>${icon('settings')}</div><strong class="live-stamp">${new Date(d.updatedAt||Date.now()).toLocaleTimeString()}</strong><small>auto-refresh every 8 s</small></div>
    </div>
    <div class="design-panel live-board-panel"><div class="panel-top"><div><h2>What everyone is doing</h2><p>Who is here, what is playing, how long they have listened and the page they are on — straight from the server.</p></div><button type="button" class="button button-outline compact" id="live-refresh">Refresh now</button></div>
      <div class="table-scroll"><table class="listener-table live-table"><thead><tr><th>LISTENER</th><th>TYPE</th><th>NOW PLAYING</th><th>LISTENED</th><th>PLAYS</th><th>SEARCHES</th><th>PAGE</th><th>STATUS</th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>
    <div class="design-panel"><div class="panel-top"><div><h2>Live activity</h2><p>Searches, plays, sign-ins and page views as they happen across the website.</p></div><span class="panel-icon">◉</span></div><div class="feed-list">${feed}</div></div>`;
  bindImages(host);
}
function startLiveBoard(){
  clearInterval(liveTimer);
  paintLiveBoard();
  liveTimer=setInterval(()=>{if(!document.hidden&&!document.getElementById('listeners-view')?.hidden)paintLiveBoard()},8000);
}


/* ---------- v7 wiring: website accounts, settings, live board ---------- */
document.getElementById('team-form')?.addEventListener('submit',saveTeam);
document.getElementById('team-delete')?.addEventListener('click',async()=>{
  if(!teamEditing||!teamEditing.id)return;
  if(!confirm(`Delete the website account “${teamEditing.name}”? This removes their login and any linked studio access.`))return;
  try{
    await api('/api/admin/team/'+teamEditing.id,{method:'DELETE'});
    document.getElementById('team-dialog').close();
    notify('Website account deleted.');
    await renderTeamSection(true);
  }catch(e){error(document.getElementById('team-error'),e.message)}
});
document.addEventListener('change',e=>{
  if(e.target.id==='team-studio'||e.target.id==='team-role'){syncStudioFields();return}
  if(e.target.closest('#team-perms')){syncStudioFields();return}
});
document.addEventListener('click',e=>{
  if(e.target.closest('#team-add')){openTeamDialog(null);return}
  const te=e.target.closest('[data-team-edit]');if(te){openTeamDialog(te.dataset.teamEdit);return}
  const tt=e.target.closest('[data-team-toggle]');
  if(tt){
    const u=(teamData?.users||[]).find(x=>x.id===tt.dataset.teamToggle);
    if(!u)return;
    api('/api/admin/team/'+u.id,{method:'PUT',body:{active:u.active===false}})
      .then(()=>{notify(u.active===false?'Account switched back on.':'Account blocked — they were signed out.');return renderTeamSection(true)})
      .catch(err=>notify(err.message));
    return;
  }
  const td=e.target.closest('[data-team-delete]');
  if(td){
    const u=(teamData?.users||[]).find(x=>x.id===td.dataset.teamDelete);
    if(u&&confirm(`Delete “${u.name}”?`)){
      api('/api/admin/team/'+u.id,{method:'DELETE'}).then(()=>{notify('Website account deleted.');return renderTeamSection(true)}).catch(err=>notify(err.message));
    }
    return;
  }
  if(e.target.closest('#live-refresh')){paintLiveBoard();return}
  if(e.target.closest('#pref-reload')){renderStudioSettings();return}
});

async function refreshBadges(){
  try{const d=await api('/api/admin/help');const b=$('#help-badge');if(b)b.textContent=d.open?String(d.open):''}catch{}
}

/* Enter inside a listener filter box applies the filters, the way every
   other search field in the Studio behaves. */
document.addEventListener('keydown',e=>{
  if(e.key!=='Enter')return;
  const target=e.target;
  if(!target||!target.closest)return;
  if(!target.closest('#listener-history'))return;
  if(target.id!=='lf-q'&&target.id!=='lf-session')return;
  e.preventDefault();
  readListenerFilters();
  renderListeners();
});

