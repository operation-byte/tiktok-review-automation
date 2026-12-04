import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function viewer(service='tiktok',touch=true){
 const nodes=new Map(),pointers=[],requests=[],timers=[],frames=[],windowEvents={},beacons=[];let document,socket;
 const canvas={width:1440,height:900,getBoundingClientRect(){return {left:0,top:0,width:360,height:225}},dispatchEvent(e){pointers.push(e)}};
 const element=id=>{
  const attrs={},events={},styles={};
  return {id,attrs,events,styles,dataset:{},value:'',clientWidth:360,clientHeight:225,
   style:{setProperty(k,v){styles[k]=v}},
   setAttribute(k,v){attrs[k]=v},getAttribute(k){return attrs[k]},
   addEventListener(k,fn,options){events[k]={fn,options}},
   querySelector(){return canvas},getBoundingClientRect(){return {left:0,top:0}},setSelectionRange(){},
   focus(){document.activeElement=this},blur(){if(document.activeElement===this){document.activeElement=null;events.blur?.fn()}},
   fire(k,event={}){events[k]?.fn({type:k,preventDefault(){},stopPropagation(){},...event})},
  };
 };
 document={activeElement:null,getElementById(id){if(!nodes.has(id))nodes.set(id,element(id));return nodes.get(id)},querySelector(){return element('heading')}};
 let session,status='waiting';
 class RFB{
  constructor(){session=this;this.events={};this.keys=[];}
  addEventListener(k,fn){this.events[k]=fn}
  sendKey(sym,_code,down){if(down)this.keys.push(sym)}
  disconnect(){}
 }
 class WebSocket{constructor(){socket=this;}close(){this.onclose?.();}}
 class PointerEvent{constructor(type,options){Object.assign(this,{type},options)}}
 const context=vm.createContext({RFBModule:RFB,document,location:{pathname:'/viewer/test',search:'?service='+service,protocol:'https:',host:'test'},URLSearchParams,matchMedia:()=>({matches:touch}),setTimeout:()=>1,clearTimeout(){},setInterval(fn){timers.push(fn);return timers.length},clearInterval(){},WebSocket,window:{addEventListener(k,f){windowEvents[k]=f;},requestAnimationFrame(f){frames.push(f);return frames.length;}},navigator:{sendBeacon(path){beacons.push(path);return true;},clipboard:{readText:async()=> '001234'}},WheelEvent:PointerEvent,MouseEvent:PointerEvent,fetch:async(path,options)=>{requests.push([path,options]);return {ok:true,json:async()=>({status})}}});
 vm.runInContext(readFileSync(new URL('./viewer.js',import.meta.url),'utf8').replace(/^import .*\n/,''),context);
 session.events.connect();
 return {nodes,session,document,pointers,requests,setStatus(value){status=value},timers,frames,windowEvents,beacons,fields(value){socket?.onmessage?.({data:JSON.stringify(value)});}};
}
const point=(clientX,clientY)=>({clientX,clientY});
function tap(screen,x=10,y=20){
 const t=point(x,y);
 screen.fire('touchstart',{touches:[t]});screen.fire('touchend',{touches:[],changedTouches:[t]});
}
for(const service of ['tiktok','bigseller'])test(`${service}: mobile tap opens the keyboard only on real fields; drag sends only scroll`,()=>{
 const {nodes,document,pointers,fields,frames}=viewer(service),screen=nodes.get('screen'),input=nodes.get('type');
 assert.equal(screen.events.touchend.options.capture,true);
 assert.equal(screen.events.touchend.options.passive,false);
 fields([[20,40,200,200,'email',0]]);
 tap(screen,220,100);assert.equal(document.activeElement,null);
 pointers.length=0;
 tap(screen);
 assert.equal(document.activeElement,input);assert.equal(input.attrs.inputmode,'email');
 assert.deepEqual(pointers.map(p=>p.type),['mousedown','mouseup']);
 input.blur();
 screen.fire('touchstart',{touches:[point(10,90)]});screen.fire('touchmove',{touches:[point(10,20)]});
 screen.fire('touchend',{touches:[],changedTouches:[point(10,20)]});
 assert.equal(document.activeElement,null);
 assert.equal(frames.length,1);frames[0]();
 assert.equal(pointers.at(-1).type,'wheel');
 assert.equal(pointers.at(-1).deltaY,70);
});
test('pinch zoom anchors at the fingers and zoomed drag pans before scrolling the remote page',()=>{
 const {nodes,pointers,document}=viewer(),screen=nodes.get('screen');
 screen.fire('touchstart',{touches:[point(150,80)]});
 screen.fire('touchstart',{touches:[point(150,80),point(210,80)]});
 screen.fire('touchmove',{touches:[point(120,80),point(240,80)]});
 screen.fire('touchend',{touches:[point(120,80)],changedTouches:[point(240,80)]});
 screen.fire('touchend',{touches:[],changedTouches:[point(120,80)]});
 assert.equal(screen.styles['--screen-size'],'200%');
 assert.equal(screen.styles['--screen-x'],'-180px');
 assert.equal(screen.styles['--screen-y'],'-80px');
 screen.fire('touchstart',{touches:[point(60,100)]});screen.fire('touchmove',{touches:[point(60,130)]});
 assert.equal(screen.styles['--screen-y'],'-50px');
 assert.equal(pointers.length,0);
 assert.equal(document.activeElement,null);
});
test('IME commits once, deletion and mobile Enter reach the remote browser',()=>{
 const {nodes,session,fields}=viewer(),input=nodes.get('type');
 fields([[20,40,200,200,'text',1]]);tap(nodes.get('screen'));
 input.fire('compositionstart');input.value+='中';input.fire('input');assert.deepEqual(session.keys,[]);
 input.fire('compositionend');input.fire('input');assert.deepEqual(session.keys,[0x01004e2d]);
 input.value=input.value.slice(1);input.fire('input');
 input.fire('keydown',{key:'Enter'});
 assert.deepEqual(session.keys,[0x01004e2d,0xff08,0xff0d]);
});
test('both services offer manual save; TikTok closes with a verification signal and displays the confirmed result',async()=>{
 const t=viewer();
 assert.equal(t.nodes.get('save').hidden,false);
 assert.equal(t.nodes.get('entry').hidden,true);
 await new Promise(resolve=>setImmediate(resolve));
 t.windowEvents.pagehide();assert.deepEqual(t.beacons,['/save/test']);
 await t.nodes.get('save').onclick();assert.ok(t.requests.some(([path])=>path==='/save/test'));
 await new Promise(resolve=>setImmediate(resolve));
 t.setStatus('saved');
 await t.timers[0]();
 assert.equal(t.nodes.get('status').textContent,'Login saved');
 assert.ok(t.requests.some(([path])=>path==='/save-status/test'));
 const b=viewer('bigseller');
 assert.equal(b.nodes.get('save').hidden,false);
 await b.nodes.get('save').onclick();
 assert.equal(b.requests[0][0],'/save/test');
});
test('desktop shortcuts permit native paste and forward clipboard text exactly once',()=>{
 const {nodes,session}=viewer('tiktok',false),screen=nodes.get('screen');
 assert.equal(nodes.get('entry').hidden,false);
 for(const modifier of ['ctrlKey','metaKey']){
  let stopped=false;
  screen.fire('keydown',{key:'v',[modifier]:true,stopPropagation(){stopped=true;}});
  assert.equal(stopped,true);
 }
 screen.fire('paste',{clipboardData:{getData:()=>'00a@!'}});
 assert.deepEqual(session.keys,[48,48,97,64,33]);
 session.events.disconnect();
 screen.fire('paste',{clipboardData:{getData:()=>'private'}});
 assert.equal(session.keys.length,5);
});

test('native and tap-to-paste send exact text; passwords do not offer Copy',async()=>{
 const {nodes,session,fields}=viewer();
 fields([[20,40,200,200,'password',1]]);
 tap(nodes.get('screen'));
 assert.equal(nodes.get('copyField').hidden,true);
 await nodes.get('pasteField').onclick();
 assert.deepEqual(session.keys,[48,48,49,50,51,52]);
 nodes.get('type').fire('paste',{clipboardData:{getData:()=>'@A'}});
 assert.deepEqual(session.keys.slice(-2),[64,65]);
});
