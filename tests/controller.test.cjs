const test=require('node:test'),assert=require('node:assert/strict');
const {CommentaryController}=require('../controller.cjs');
const target={tabId:7,videoId:'fixture'};
function fixture(){
 let playing=true,scene='watching',failure=null,playerFailure=null;
 const events=[];
 const obs={request:async type=>type==='GetSceneCollectionList'?{currentSceneCollectionName:'Test'}:type==='GetSceneList'?{scenes:[{sceneName:'watching'},{sceneName:'reacting'}]}:{currentProgramSceneName:scene},switchScene:async(next,check)=>{check();events.push('switch:'+next);if(failure){const err=failure;failure=null;throw Error(err);}scene=next;events.push('transition-ended');}};
 const c=new CommentaryController({config:{sceneCollection:'Test',watchingScene:'watching',reactingScene:'reacting'},withObs:async fn=>fn(obs),player:async action=>{events.push(action);if(playerFailure)throw Error(playerFailure);const wasPlaying=playing;if(action==='pause')playing=false;if(action==='play')playing=true;return{playing,wasPlaying};}});
 return{c,events,obs,get playing(){return playing},get scene(){return scene},setPlaying:v=>playing=v,setScene:v=>scene=v,failSwitch:m=>failure=m,failPlayer:m=>playerFailure=m,ready:async()=>{c.attach();await c.cue(target);c.setHotkey(true);events.length=0;}};
}
test('F7 confirms pause then reacts; first F8 waits for watching transition then plays',async()=>{
 const f=fixture();f.c.attach();await f.c.cue(target);
 assert.deepEqual(f.events,['status','pause','switch:reacting','transition-ended']);
 assert.equal(f.c.operation,'cued');assert.equal(f.playing,false);assert.equal(f.c.snapshot().armed,false);
 f.c.setHotkey(true);f.events.length=0;await f.c.toggle();
 assert.deepEqual(f.events,['status','switch:watching','transition-ended','play']);assert.equal(f.playing,true);
});
test('watch/react round trip preserves a manually paused watching video',async()=>{
 const f=fixture();await f.ready();await f.c.toggle();f.setPlaying(false);f.events.length=0;
 await f.c.toggle();await f.c.toggle();assert.equal(f.playing,false);assert.ok(!f.events.includes('play'));
});
test('failed reaction transition retries reaction instead of resuming playback',async()=>{
 const f=fixture();await f.ready();await f.c.toggle();f.events.length=0;f.failSwitch('transition refused');
 await f.c.toggle();assert.equal(f.c.operation,'entering-reaction');assert.equal(f.c.snapshot().armed,false);assert.equal(f.playing,false);
 await f.c.toggle();assert.equal(f.scene,'reacting');assert.ok(!f.events.includes('play'));await f.c.toggle();assert.equal(f.playing,true);
});
test('failed return to watching never plays before a successful transition',async()=>{
 const f=fixture();await f.ready();f.failSwitch('transition timeout');await f.c.toggle();
 assert.equal(f.playing,false);assert.equal(f.c.operation,'returning-watch');
 await f.c.toggle();assert.equal(f.scene,'watching');assert.equal(f.playing,true);
});
test('failed player command invalidates readiness and prevents further scene changes',async()=>{
 const f=fixture();await f.ready();f.failPlayer('YouTube tab unavailable');await f.c.toggle();
 assert.equal(f.c.snapshot().armed,false);assert.equal(f.c.cueValid,false);assert.match(f.c.error,/F7/);assert.equal(f.scene,'reacting');
});
test('health detects navigation or missing player without a keypress',async()=>{
 const f=fixture();await f.ready();f.failPlayer('Selected video changed');await f.c.health();
 assert.equal(f.c.target,null);assert.equal(f.c.snapshot().armed,false);
});
test('desktop disarm remains disabled through health and hotkey acknowledgments',async()=>{
 const f=fixture();await f.ready();f.c.disarm();await f.c.health();f.c.setHotkey(true);
 assert.equal(f.c.snapshot().armed,false);assert.equal(f.c.enabled,false);assert.equal(f.c.target,null);assert.equal(f.c.snapshot().cueWanted,true);
});
test('invalid new candidate cannot replace existing cue',async()=>{
 const f=fixture();await f.ready();f.failPlayer('Ad is playing');await assert.rejects(f.c.cue({tabId:8,videoId:'new'}),/Ad/);
 assert.equal(f.c.target.tabId,7);assert.equal(f.scene,'reacting');assert.equal(f.c.snapshot().armed,true);assert.match(f.c.notice,/Ad/);
});
test('unexpected OBS scene change invalidates cue',async()=>{
 const f=fixture();await f.ready();f.setScene('watching');await f.c.health();assert.equal(f.c.cueValid,false);
});
test('disconnect clears cue and explicit F7 is required after reconnection',async()=>{
 const f=fixture();await f.ready();f.c.detach();f.c.attach();await f.c.health();assert.equal(f.c.target,null);assert.equal(f.c.snapshot().armed,false);
});
test('disarm during transition cancels subsequent playback',async()=>{
 const f=fixture();await f.ready();let release,entered;const barrier=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 f.obs.switchScene=async(next,check)=>{entered();await barrier;check();};
 const toggling=f.c.toggle();await started;f.c.disarm();release();await toggling;
 assert.equal(f.playing,false);assert.equal(f.c.error,'');assert.equal(f.c.snapshot().armed,false);
});
test('F7 can recover disabled session and always explicitly prepares playback',async()=>{
 const f=fixture();await f.ready();f.c.disarm();f.setPlaying(false);await f.c.cue(target);f.c.setHotkey(true);await f.c.toggle();assert.equal(f.playing,true);
});
