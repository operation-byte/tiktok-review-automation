import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseCommand, parseCallback, authorised, authorisedCallback, validSession, validFieldMap, Control} from './worker.mjs';
test('commands are namespaced and arguments allowlisted',()=>{
 assert.equal(parseCommand('/status'),null);
 assert.deepEqual(parseCommand('/tt_login snackersbox'),{action:'login',shop:'snackersbox'});
 assert.deepEqual(parseCommand('/tt_login konomi_living'),{action:'login',shop:'konomi_living'});
 assert.equal(parseCommand('/tt_login all').error,true);
 assert.equal(parseCommand('/tt_run evil/repo').error,true);
 assert.equal(parseCommand('/tt_run all extra').error,true);
});
test('private owner chat only',()=>{
 const m={from:{id:42},chat:{id:42,type:'private'}};
 assert(authorised(m,'42'));assert(!authorised({...m,chat:{id:42,type:'group'}},'42'));
 assert(!authorised({...m,from:{id:43}},'42'));
});
test('expired and finished sessions reject access',()=>{
 assert(validSession({expires:200,status:'ready'},100));
 assert(!validSession({expires:99,status:'ready'},100));
 assert(!validSession({expires:200,status:'complete'},100));
});
test('duplicate Telegram update cannot dispatch twice',async()=>{
 const data=new Map();const storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};
 const c=new Control({storage},{OWNER_ID:'42'});let count=0;
 c.command=async()=>{count++}; c.say=async()=>{};
 const update={update_id:123,message:{from:{id:42},chat:{id:42,type:'private'},text:'/tt_run'}};
 await c.update(update);await c.update(update);assert.equal(count,1);
});

test('concurrent duplicate deliveries dispatch once',async()=>{
 const data=new Map();const storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};
 const c=new Control({storage},{OWNER_ID:'42'});let count=0;c.command=async()=>{count++};c.say=async()=>{};
 const u={update_id:456,message:{from:{id:42},chat:{id:42,type:'private'},text:'/tt_run'}};
 await Promise.all([c.update(u),c.update(u)]);assert.equal(count,1);
});

test('unknown users cannot reach GitHub or Telegram',async()=>{
 const c=new Control({storage:{}},{OWNER_ID:'42'});
 c.command=()=>assert.fail('unauthorised command');c.say=()=>assert.fail('unauthorised message');
 await c.update({update_id:1,message:{from:{id:99},chat:{id:99,type:'private'},text:'/tt_run'}});
});

import worker from './worker.mjs';
test('webhook rejects missing secret before any forwarding',async()=>{
 const r=await worker.fetch(new Request('https://test/telegram',{method:'POST',body:'{}'}),{WEBHOOK_SECRET:'secret'});
 assert.equal(r.status,403);
});
test('cross-origin session authentication is rejected',async()=>{
 const r=await worker.fetch(new Request('https://test/auth/12345678-1234-1234-1234-123456789abc',{method:'POST',headers:{Origin:'https://evil.example'},body:'{}'}),{CONTROL:{idFromName:x=>x,get:()=>({fetch:()=>assert.fail('cross-origin reached session')})}});
 assert.equal(r.status,403);
});

test('session token must match and becomes an HttpOnly cookie',async()=>{
 const key='private-test-key';const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)))).map(x=>x.toString(16).padStart(2,'0')).join('');
 const c=new Control({storage:{get:async()=>({expires:Date.now()+10000,status:'ready',keyHash:digest})}},{});
 let r=await c.fetch(new Request('https://internal/auth',{method:'POST',body:JSON.stringify({key:'wrong'})}));assert.equal(r.status,403);
 r=await c.fetch(new Request('https://internal/auth',{method:'POST',body:JSON.stringify({key})}));
 assert.equal(r.status,200);assert.match(r.headers.get('Set-Cookie'),/HttpOnly; Secure; SameSite=Strict/);
 r=await c.fetch(new Request('https://internal/vnc'));assert.equal(r.status,403);
});

test('bare /tt_login chooses a shop, and parseCallback accepts only known login buttons',()=>{
 assert.deepEqual(parseCommand('/tt_login'),{action:'login',shop:''});
 assert.deepEqual(parseCallback('tt_login:snackersbox'),{action:'login',shop:'snackersbox'});
 assert.equal(parseCallback('tt_login:evil'),null);
 assert.equal(parseCallback('tt_run:all'),null);
 assert.equal(parseCallback(undefined),null);
});
test('bare /tt_login replies with one button per shop and never dispatches',async()=>{
 const c=new Control({storage:{get:async()=>undefined,put:async()=>{}}},{OWNER_ID:'42'});
 let sent;c.say=async(text,extra)=>{sent={text,extra}};c.gh=()=>assert.fail('gh called for shop picker');
 await c.command(parseCommand('/tt_login'),1);
 const rows=sent.extra.reply_markup.inline_keyboard;
 assert.equal(rows.length,3);
 assert.deepEqual(rows.map(r=>r[0].callback_data),['tt_login:welive_main','tt_login:snackersbox','tt_login:konomi_living']);
});
test('owner callback query dispatches login once even if delivered twice',async()=>{
 const data=new Map();const storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};
 const c=new Control({storage},{OWNER_ID:'42'});const calls=[];
 c.command=async(cmd)=>{calls.push(cmd)};c.say=async()=>{};c.tg=async()=>{};
 const u={update_id:789,callback_query:{id:'cb1',from:{id:42},message:{message_id:5,chat:{id:42,type:'private'}},data:'tt_login:snackersbox'}};
 await Promise.all([c.update(u),c.update(u)]);
 assert.deepEqual(calls,[{action:'login',shop:'snackersbox'}]);
});
test('callback query from another user is ignored',async()=>{
 const c=new Control({storage:{get:async()=>undefined,put:async()=>{}}},{OWNER_ID:'42'});
 c.command=()=>assert.fail('unauthorised callback command');c.say=()=>assert.fail('unauthorised callback message');c.tg=()=>assert.fail('unauthorised callback telegram call');
 assert(!authorisedCallback({from:{id:99},message:{chat:{id:99,type:'private'}}},'42'));
 await c.update({update_id:2,callback_query:{id:'cb2',from:{id:99},message:{message_id:6,chat:{id:99,type:'private'}},data:'tt_login:welive_main'}});
});
// Coexistence with the stock bot: only /tt_* commands and tt_login:* buttons stay here.
const routeTelegram=async(update,owner='42')=>{
 const seen={legacy:null,control:null};const waits=[];
 const env={WEBHOOK_SECRET:'secret',OWNER_ID:owner,WEBHOOK_AUDIT:{put:async()=>{}},
  LEGACY_BOT:{fetch:async req=>{seen.legacy=await req.text();return new Response('ok')}},
  CONTROL:{idFromName:x=>x,get:()=>({fetch:async(_u,init)=>{seen.control=init.body;return new Response('ok')}})}};
 const body=JSON.stringify(update);
 const r=await worker.fetch(new Request('https://test/telegram',{method:'POST',body,headers:{'X-Telegram-Bot-Api-Secret-Token':'secret'}}),env,{waitUntil:p=>waits.push(p)});
 await Promise.all(waits);assert.equal(r.status,200);return {...seen,body};
};
const owner={from:{id:42},chat:{id:42,type:'private'}};
test('stock bot commands and messages forward untouched to the original bot',async()=>{
 for(const text of ['/stock','/start','/tt','hello','/help']){
  const s=await routeTelegram({update_id:1,message:{...owner,text}});
  assert.equal(s.legacy,s.body);assert.equal(s.control,null);
 }
});
test('stock bot buttons forward untouched',async()=>{
 const s=await routeTelegram({update_id:2,callback_query:{id:'c',from:{id:42},message:{message_id:7,chat:{id:42,type:'private'}},data:'stock:1'}});
 assert.equal(s.legacy,s.body);assert.equal(s.control,null);
});
test('TikTok commands and login buttons stay with the TikTok control',async()=>{
 for(const update of [{update_id:3,message:{...owner,text:'/tt_login'}},{update_id:4,callback_query:{id:'c',from:{id:42},message:{message_id:7,chat:{id:42,type:'private'}},data:'tt_login:konomi_living'}}]){
  const s=await routeTelegram(update);assert.equal(s.control,s.body);assert.equal(s.legacy,null);
 }
});
test('TikTok commands from other users reach neither bot',async()=>{
 const s=await routeTelegram({update_id:5,message:{from:{id:9},chat:{id:9,type:'private'},text:'/tt_run'}});
 assert.equal(s.control,null);assert.equal(s.legacy,null);
});
test('relay sockets pass VNC bytes as ArrayBuffers, not Blobs',()=>{
 const original=globalThis.WebSocketPair;
 globalThis.WebSocketPair=function(){const mk=()=>({accept(){if(this.binaryType!=='arraybuffer')throw Error('accepted before binaryType set')},addEventListener(){},send(){}});return [mk(),mk()];};
 try{const c=new Control({storage:{}},{});try{c.socket('agent')}catch(e){if(!(e instanceof RangeError))throw e;}assert.equal(c.agent.binaryType,'arraybuffer');}
 finally{globalThis.WebSocketPair=original;}
});

test('only the authenticated viewer can read login status, including after the runner ends',async()=>{
 const key='fake-viewer-cookie';
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)))).map(x=>x.toString(16).padStart(2,'0')).join('');
 const data=new Map([['session',{expires:Date.now()+60000,status:'ready',keyHash:digest}],['viewerOpened',true]]);
 const control=new Control({storage:{get:async k=>data.get(k),put:async(k,v)=>data.set(k,v),delete:async k=>data.delete(k)}},{});
 const env={CONTROL_TOKEN:'runner-secret',CONTROL:{idFromName:x=>x,get:()=>({fetch:(...args)=>control.fetch(typeof args[0]==='string'?new Request(...args):args[0])})}};
 const id='12345678-1234-1234-1234-123456789abc';
 const viewerStatus=(cookie,origin='https://test')=>worker.fetch(new Request('https://test/save-status/'+id,{method:'POST',headers:{Origin:origin,Cookie:cookie}}),env);
 const runner=(op,options={})=>worker.fetch(new Request('https://test/api/session/'+id+'/'+op,{...options,headers:{Authorization:'Bearer runner-secret',...options.headers}}),env);
 const result=(status)=>runner('login-result',{method:'POST',body:JSON.stringify({status})});
 const poll=await runner('poll');
 assert.equal((await poll.json()).opened,true);
 assert.equal((await result('wrong_shop')).status,200);
 assert.equal((await viewerStatus('tt_session='+key)).status,200);
 assert.equal((await viewerStatus('tt_session='+key,'https://evil.example')).status,403);
 assert.equal((await viewerStatus('tt_session=other')).status,403);
 assert.equal((await result('saved')).status,200);
 assert.equal((await result('failed')).status,200);
 await runner('finish',{method:'POST'});
 assert.deepEqual(await (await viewerStatus('tt_session='+key)).json(),{status:'saved'});
});

test('field metadata contains only bounded rectangles and keyboard enums',()=>{
 assert(validFieldMap([[10,20,50,60,'email',1]]));
 assert(!validFieldMap([[10,20,50,60,'email',1,'secret']]));
 assert(!validFieldMap([[10,20,3000,60,'email',1]]));
 assert(!validFieldMap([[10,20,50,60,'secret',1]]));
 assert(!validFieldMap(Array(33).fill([10,20,50,60,'email',1])));
});
