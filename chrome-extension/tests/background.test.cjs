const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const selected={tabId:42,videoId:'selected',title:'Video'};
function fixture(){
 let request,removed,updated,port;const sent=[],playerCommands=[],timers=new Set();
 const chrome={runtime:{getURL:p=>'chrome-extension://fixture/'+p,onMessage:{addListener:f=>request=f},connectNative:()=>{
  port={onMessage:{addListener:f=>port.message=f},onDisconnect:{addListener:f=>port.closed=f},postMessage:m=>sent.push(m),disconnect:()=>port.closed()};return port;
 }},storage:{session:{set:async()=>{}}},action:{setBadgeText:async d=>chrome.badge=d.text,setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}},
 tabs:{query:async()=>[{id:42,url:'https://www.youtube.com/watch?v=selected',title:'Video - YouTube'}],sendMessage:async(id,m)=>{playerCommands.push({id,...m});return{playing:m.action==='play',videoId:m.videoId};},onRemoved:{addListener:f=>removed=f},onUpdated:{addListener:f=>updated=f},get:async id=>({id,windowId:9}),update:async(id,args)=>{chrome.activated=id;}},
 windows:{getLastFocused:async()=>({focused:true}),update:async()=>{chrome.focused=true;}}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../background.js'),'utf8'),{chrome,URL,Date,setTimeout:(f,n)=>{const t=setTimeout(f,n);timers.add(t);return t;},clearTimeout:t=>{clearTimeout(t);timers.delete(t);}});
 const call=action=>new Promise(resolve=>request({action},{url:chrome.runtime.getURL('popup.html')},resolve));
 const status=extra=>port.message({type:'status',protocolVersion:2,state:'waiting',obsConnected:true,...extra});
 return{chrome,sent,playerCommands,call,status,port:()=>port,removed:()=>removed,updated:()=>updated,cleanup:()=>{for(const t of timers)clearTimeout(t);},connect:async()=>{await call('ui');await port.message({type:'ready',protocolVersion:2});await status({});},ready:async()=>status({state:'armed',armed:true,cueValid:true,enabled:true,target:selected})};
}
test('popup connects with protocol handshake but never selects, pauses, or arms',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.call('popupOpen');
 assert.equal(f.sent[0].type,'hello');assert.equal(f.sent[0].protocolVersion,2);assert.equal(f.playerCommands.length,0);assert.equal(f.sent.length,1);
});
test('explicit cue validates video and sends cue command',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();assert.equal((await f.call('cue')).error,undefined);
 assert.equal(f.playerCommands.at(-1).action,'status');assert.equal(f.sent.at(-1).type,'cue');assert.equal(f.sent.at(-1).target.tabId,42);
});
test('desktop disable cannot be undone by extension auto-arming',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();const before=f.sent.length;
 await f.status({armed:false,target:null,enabled:false,cueValid:false});await f.call('ui');
 assert.equal(f.sent.length,before);assert.equal(f.chrome.badge,'');assert.equal((await f.call('ui')).target,null);
});
test('error overrides armed flag and clears green badge',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.status({armed:true,error:'Video unavailable',target:selected});
 assert.equal((await f.call('ui')).connection,'disarmed');assert.equal(f.chrome.badge,'!');
});
test('F7 current request requires Chrome focus and validates candidate',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();
 await f.port().message({type:'player',id:'current',action:'current',target:null});assert.equal(f.sent.at(-1).result.target.tabId,42);
 f.chrome.windows.getLastFocused=async()=>({focused:false});await f.port().message({type:'player',id:'current2',action:'current',target:null});assert.match(f.sent.at(-1).result.error,/Focus/);
});
test('unsupported tab cannot cue or replace current target',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();f.chrome.tabs.query=async()=>[{id:99,url:'https://example.com'}];
 const before=f.sent.length;assert.match((await f.call('cue')).error,/YouTube/);assert.equal(f.sent.length,before);
 const ui=await f.call('ui');assert.equal(ui.canSelect,false);assert.equal(ui.target.tabId,42);
});
test('navigation and tab closure invalidate without selecting another tab',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();
 f.updated()(42,{url:'https://www.youtube.com/watch?v=new'});assert.equal(f.sent.at(-1).type,'invalidate');
 f.removed()(42);assert.equal(f.sent.at(-1).type,'invalidate');assert.ok(!f.sent.some(m=>m.type==='cue'));
});
test('host cannot command an unrelated target',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();await f.port().message({type:'player',id:'bad',target:{tabId:99,videoId:'wrong'},action:'play'});
 assert.match(f.sent.at(-1).result.error,/changed/);assert.equal(f.playerCommands.length,0);
});
test('reconnect refreshes existing connection without cueing or changing scenes',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();await f.call('reconnect');assert.equal(f.sent.at(-1).type,'status');assert.equal(f.playerCommands.length,0);
});
test('go to video focuses the cued tab and window',async t=>{
 const f=fixture();t.after(f.cleanup);await f.connect();await f.ready();await f.call('goToVideo');assert.equal(f.chrome.activated,42);assert.equal(f.chrome.focused,true);
});
test('protocol mismatch is actionable and never ready',async t=>{
 const f=fixture();t.after(f.cleanup);await f.call('ui');await f.port().message({type:'ready',protocolVersion:1});
 const ui=await f.call('ui');assert.equal(ui.bridgeConnected,false);assert.match(ui.bridgeError,/versions do not match/);
});
