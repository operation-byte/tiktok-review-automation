import RFBModule from '@novnc/novnc/lib/rfb.js';
const RFB=RFBModule.default || RFBModule;
const id=location.pathname.split('/').pop();
const bigseller=new URLSearchParams(location.search).get('service')==='bigseller';
const loginCommand=bigseller?'/bs_login':'/tt_login';
const destination=bigseller?'BigSeller → Inventory List':'TikTok Seller Center → Product Ratings';
if(bigseller){document.title='BigSeller secure login';document.querySelector('h1').textContent='BigSeller login';document.getElementById('screen').setAttribute('aria-label','Remote BigSeller browser');}
const $=x=>document.getElementById(x);
const pill=$('pill'),statusText=$('status'),hint=$('hint'),overlay=$('overlay'),overlayText=$('overlayText'),stage=$('stage');
const save=$('save'),reconnect=$('connect'),input=$('type');
let composing=false,gesture=null,scale=1,x=0,y=0,loginPoll=0,lastLoginStatus='',loginChecking=false;
const RETRY_MS=3000,START_LIMIT_MS=5*60000,DROP_RETRIES=5,SAVE_LOCK_MS=20000;
const touch=matchMedia('(pointer: coarse)').matches;
// starting: waiting for the runner; live: screen connected; saving: verification requested;
// dropped: connection lost after being live; ended: session finished or expired.
let state='starting',rfb=null,retryTimer=0,saveTimer=0,dropRetries=0,saveRequested=false;
const viewerStart=Date.now();
let remoteClipboard='';

function enable(btn,on){btn.setAttribute('aria-disabled',String(!on));}
const enabled=btn=>btn.getAttribute('aria-disabled')!=='true';
function render(status,help,cover){
 pill.dataset.state={live:'live',saving:'live',ended:'ended',dropped:'error'}[state]||'wait';
 statusText.textContent=status;hint.textContent=help;
 overlay.hidden=!cover;if(cover)overlayText.textContent=cover;
 save.hidden=!bigseller;enable(save,state==='live');save.textContent=state==='saving'?'Checking login…':'Save login';
 $('entry').hidden=state!=='live'||touch;
 if(state!=='live'){ $('draft').value=''; $('account').value=''; remoteClipboard=''; $('copyRemote').hidden=true; }
 if(state!=='live')input.blur();
 reconnect.hidden=!(state==='dropped'||(state==='starting'&&Date.now()-viewerStart>60000));
}
function liveHint(){
 const interaction=touch?'Tap a field to type. Drag to scroll and pinch to zoom. ':'Click a field to type, or use Ctrl+V or ⌘V. ';
 return interaction+(bigseller?'Open '+destination+', then select Save login.':'Sign in to the requested shop. Your login is checked and saved automatically, even if you close this tab.');
}
async function checkLogin(){
 if(bigseller||state==='ended'||loginChecking)return;
 loginChecking=true;
 try{
  const response=await fetch(`/save-status/${id}`,{method:'POST'});
  if(response.status===410){clearInterval(loginPoll);setState('ended');return;}
  if(!response.ok)return;
  const {status}=await response.json();
  if(status==='saved'){
   clearInterval(loginPoll);setState('ended');
   render('Login saved','The correct TikTok shop was verified and your login was saved. You can close this tab.');
   return;
  }
  if(status==='failed'||status==='expired'){
   clearInterval(loginPoll);setState('ended');
   render('Not saved',status==='expired'?'The session ended before the expected shop could be verified. Request a new login link.':'The runner could not save the login. No new login was confirmed. Check Telegram for details.');
   return;
  }
  if(state==='live'&&status!==lastLoginStatus){
   if(status==='wrong_shop')hint.textContent='The selected TikTok shop does not match this login link. Switch to the requested shop.';
   if(status==='checking')hint.textContent='Checking the selected shop before saving…';
   if(status==='waiting')hint.textContent=liveHint();
   lastLoginStatus=status;
  }
 }catch{/* connection may briefly drop when the runner finishes; retry */}
 finally{loginChecking=false;}
}
function renderStarting(){
 const late=Date.now()-viewerStart>180000;
 render('Starting…',late?'Still starting after 3 minutes. If Telegram has no “browser ready” message, send '+loginCommand+' for a new link.':'Starting the remote browser. This usually takes under a minute.',late?'Still waiting for the browser…':'Starting the browser…');
}
function setState(next){
 state=next;clearTimeout(retryTimer);
 if(next==='starting')renderStarting();
 else if(next==='live')render('Connected',liveHint());
 else if(next==='saving')render('Checking…','Checking your login. Telegram will confirm when it is saved.');
 else if(next==='dropped')render('Disconnected','The connection dropped. Tap reconnect, or send '+loginCommand+' for a new link if the session expired.','Connection lost.');
 else if(next==='ended')render('Ended',saveRequested?'This login session has finished. Check Telegram for the result.':'This login link has expired. Send '+loginCommand+' in Telegram for a new one.','Session ended.');
}
function fitStage(){
 // Match the box to the remote screen so no space is wasted on letterboxing.
 const canvas=$('screen').querySelector('canvas');
 if(canvas?.width&&canvas?.height)stage.style.setProperty('--ar',String(canvas.width/canvas.height));
}
function connect(){
 clearTimeout(retryTimer);
 if(rfb){const old=rfb;rfb=null;try{old.disconnect()}catch{}}
 try{
  const session=new RFB($('screen'),`${location.protocol==='https:'?'wss':'ws'}://${location.host}/vnc/${id}`);
  session.resizeSession=false;session.focusOnClick=!touch;
  session.qualityLevel=touch?3:5;session.compressionLevel=6;
  session.scaleViewport=true;session.clipViewport=false;session.dragViewport=false;
  session.addEventListener('connect',()=>{dropRetries=0;lastLoginStatus='';setState('live');fitStage();});
  session.addEventListener('desktopname',fitStage);
  session.addEventListener('clipboard',event=>{
   if(rfb!==session||state!=='live')return;
   remoteClipboard=event.detail.text;
   $('copyRemote').hidden=!remoteClipboard;
  });
  session.addEventListener('disconnect',()=>{if(rfb!==session)return;rfb=null;lost();});
  session.addEventListener('securityfailure',()=>{if(rfb!==session)return;rfb=null;setState('ended');});
  rfb=session;
 }catch{lost();}
}
function lost(){
 if(state==='ended')return;
 if(!bigseller)void checkLogin();
 if(saveRequested&&state!=='starting'){setState('ended');return;}
 if(state==='starting'){
  if(Date.now()-viewerStart>START_LIMIT_MS){setState('ended');return;}
  renderStarting();retryTimer=setTimeout(connect,RETRY_MS);return;
 }
 setState('dropped');
 if(dropRetries<DROP_RETRIES){dropRetries++;render('Reconnecting…','The connection dropped. Reconnecting automatically…','Reconnecting…');retryTimer=setTimeout(connect,RETRY_MS);}
}
save.onclick=async()=>{
 if(!bigseller||!enabled(save))return;
 setState('saving');saveRequested=true;
 try{
  const r=await fetch(`/save/${id}`,{method:'POST',headers:{'Content-Type':'application/json'}});
  if(r.status===410||r.status===403){setState('ended');return;}
  if(!r.ok)throw Error();
 }catch{saveRequested=false;setState('live');hint.textContent='Could not reach the server. Check your connection, then tap Save login again.';return;}
 // The runner checks the page every few seconds; block repeat taps while it verifies.
 clearTimeout(saveTimer);saveTimer=setTimeout(()=>{if(state==='saving'){saveRequested=false;setState('live');hint.textContent='Not saved yet. Make sure '+destination+' is open, then tap Save login again.';}},SAVE_LOCK_MS);
};
reconnect.onclick=()=>{dropRetries=0;reconnect.hidden=true;render('Reconnecting…','Reconnecting to the remote browser…','Reconnecting…');connect();};

// Keep focus in a local input during the original touch gesture. Focusing after
// a network round trip cannot open the keyboard in iOS Safari.
const SENTINEL='________';
function key(sym){if(rfb&&state==='live'){rfb.sendKey(sym,undefined,true);rfb.sendKey(sym,undefined,false);}}
$('copyRemote').onclick=async()=>{
 if(state!=='live'||!remoteClipboard)return;
 try{await navigator.clipboard.writeText(remoteClipboard);hint.textContent='Copied to your clipboard.';}
 catch{hint.textContent='Clipboard access was blocked. Allow clipboard access in your browser and try again.';}
};
const draft=$('draft'),kind=$('entryKind');
kind.onchange=()=>{
 draft.value='';
 draft.type=kind.value==='password'?'password':'text';
 draft.autocomplete={password:'current-password',code:'one-time-code',text:'off'}[kind.value];
 const canSave=kind.value==='password'&&typeof PasswordCredential!=='undefined'&&!!navigator.credentials?.store;
 $('remember').hidden=!canSave;
 $('account').hidden=!canSave;
 draft.focus();
};
$('remember').onclick=async()=>{
 const account=$('account').value.trim();
 if(state!=='live'||kind.value!=='password')return;
 if(!account||!draft.value){hint.textContent='Enter the account and password before saving.';return;}
 const service=bigseller?'BigSeller':'TikTok';
 try{
  const credential=new PasswordCredential({id:service+' / '+account,name:service+' / '+account,password:draft.value});
  await navigator.credentials.store(credential);
  hint.textContent='Password submitted to your browser password manager.';
 }catch{hint.textContent='Your browser could not save this password. Use your phone password manager.';}
};
function sendText(value){
 for(const ch of value){
  const point=ch.codePointAt(0);
  key(point<=255?point:0x01000000|point);
 }
}
const screen=$('screen');
// Let the browser dispatch a native paste before noVNC consumes the shortcut.
screen.addEventListener('keydown',event=>{
 if(state==='live'&&(event.ctrlKey||event.metaKey)&&!event.altKey&&event.key.toLowerCase()==='v'){
  event.stopPropagation();
 }
},true);
screen.addEventListener('paste',event=>{
 const value=event.clipboardData?.getData('text/plain');
 if(!value||state!=='live'||!rfb)return;
 event.preventDefault();
 // noVNC may already have forwarded the physical shortcut modifier. On Mac
 // it maps the left Command key to Alt and the right Command key to Super.
 for(const [sym,code] of [[0xffe3,'ControlLeft'],[0xffe4,'ControlRight'],[0xffe9,'MetaLeft'],[0xffeb,'MetaRight']]){
  rfb.sendKey(sym,code,false);
 }
 sendText(value);
},true);
function sendDraft(){
 if(state!=='live'||!rfb||!draft.value)return;
 sendText(draft.value);
 draft.value='';
 draft.blur();
}
$('sendDraft').onclick=sendDraft;
draft.addEventListener('keydown',event=>{
 if(event.key==='Enter'&&!event.isComposing){event.preventDefault();sendDraft();}
});
function resetInput(){input.value=SENTINEL;input.setSelectionRange(SENTINEL.length,SENTINEL.length);}
function openKeyboard(){
 if(state!=='live')return;
 if(document.activeElement!==input){resetInput();input.focus({preventScroll:true});}
}
input.addEventListener('blur',()=>{composing=false;resetInput();});
function forwardInput(){
 const value=input.value;
 if(value.length<SENTINEL.length)for(let i=value.length;i<SENTINEL.length;i++)key(0xff08);
 else for(const ch of value.slice(SENTINEL.length)){const cp=ch.codePointAt(0);key(cp<=255?cp:0x01000000|cp);}
 resetInput();
}
input.addEventListener('compositionstart',()=>{composing=true;});
input.addEventListener('compositionend',()=>{composing=false;forwardInput();});
input.addEventListener('input',()=>{if(!composing)forwardInput();});
input.addEventListener('keydown',e=>{
 if(e.isComposing)return;
 const sym={Enter:0xff0d,Tab:0xff09,Escape:0xff1b,ArrowLeft:0xff51,ArrowUp:0xff52,ArrowRight:0xff53,ArrowDown:0xff54}[e.key];
 if(sym){e.preventDefault();key(sym);}
});
// Capture touch on the wrapper before noVNC turns it into a second click or
// Ctrl+wheel. Forward mouse/wheel events to its canvas, which maps coordinates.
const clamp=(v,min,max)=>Math.min(max,Math.max(min,v));
function position(nextScale,nextX,nextY){
 scale=nextScale;
 x=clamp(nextX,stage.clientWidth*(1-scale),0);
 y=clamp(nextY,stage.clientHeight*(1-scale),0);
 screen.style.setProperty('--screen-size',scale*100+'%');
 screen.style.setProperty('--screen-x',x+'px');
 screen.style.setProperty('--screen-y',y+'px');
}
function pinch(a,b){
 const rect=stage.getBoundingClientRect();
 return {cx:(a.clientX+b.clientX)/2-rect.left,cy:(a.clientY+b.clientY)/2-rect.top,
  distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)};
}
function point(t){return {clientX:t.clientX,clientY:t.clientY};}
function remotePointer(tap,deltaX=0,deltaY=0){
 const canvas=screen.querySelector('canvas');if(!canvas)return;
 const pos=point(tap);
 if(deltaX||deltaY){
  canvas.dispatchEvent(new WheelEvent('wheel',{...pos,deltaX,deltaY,cancelable:true,bubbles:true}));
 }else{
  canvas.dispatchEvent(new MouseEvent('mousedown',{...pos,button:0,buttons:1,cancelable:true,bubbles:true}));
  canvas.dispatchEvent(new MouseEvent('mouseup',{...pos,button:0,buttons:0,cancelable:true,bubbles:true}));
 }
}
function handleTouch(e){
 if(!touch)return;
 e.preventDefault();e.stopPropagation();
 if(state!=='live'||!rfb||e.type==='touchcancel'){gesture=null;return;}
 const [a,b]=e.touches;
 if(b){
  const p=pinch(a,b);
  if(gesture?.mode!=='pinch')gesture={mode:'pinch',...p,x,y,scale};
  else if(gesture.distance>0){
   const z=clamp(gesture.scale*p.distance/gesture.distance,1,4);
   const factor=z/gesture.scale;
   position(z,p.cx-(gesture.cx-gesture.x)*factor,p.cy-(gesture.cy-gesture.y)*factor);
  }
  return;
 }
 if(a&&e.type==='touchstart'){gesture={mode:'tap',start:point(a),last:point(a)};return;}
 if(a&&e.type==='touchmove'&&gesture&&(gesture.mode==='tap'||gesture.mode==='drag')){
  if(gesture.mode==='tap'&&Math.hypot(a.clientX-gesture.start.clientX,a.clientY-gesture.start.clientY)<9)return;
  gesture.mode='drag';
  const dx=a.clientX-gesture.last.clientX,dy=a.clientY-gesture.last.clientY,oldX=x,oldY=y;
  position(scale,x+dx,y+dy);
  const wheelX=x-oldX-dx,wheelY=y-oldY-dy;
  if(wheelX||wheelY)remotePointer(a,wheelX,wheelY);
  gesture.last=point(a);return;
 }
 if(!a&&e.type==='touchend'){
  const t=e.changedTouches[0];
  if(gesture?.mode==='tap'&&t){remotePointer(t);openKeyboard();}
  gesture=null;
 }
}
for(const name of ['touchstart','touchmove','touchend','touchcancel']){
 screen.addEventListener(name,handleTouch,{capture:true,passive:false});
}
window.addEventListener('resize',()=>{if(touch)position(scale,x,y);});
setState('starting');connect();
if(!bigseller){void checkLogin();loginPoll=setInterval(checkLogin,2500);}
setInterval(()=>{if(state==='starting')renderStarting();},15000);
