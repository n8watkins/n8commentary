const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function fixture(){
 const html=fs.readFileSync(path.join(__dirname,'../popup.html'),'utf8');
 const elements=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],{handlers:{},addEventListener(n,f){this.handlers[n]=f;}}]));
 const buttons=[...html.matchAll(/<button\b[^>]*id="([^"]+)"[^>]*data-action="([^"]+)"[^>]*>/g)].map(m=>{elements[m[1]].dataset={action:m[2]};return elements[m[1]];});
 const calls=[],model={target:{title:'Long title '.repeat(100)},playback:{playing:false},canSelect:true,bridgeConnected:true,service:{running:true,obsConnected:true,armed:true,cueValid:true,enabled:true,hotkeyReady:true,operation:'cued',scene:'reacting',nextAction:'F8 to watch'}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../popup.js'),'utf8'),{document:{getElementById:id=>{assert.ok(elements[id],'Missing '+id);return elements[id];},querySelectorAll:()=>buttons},chrome:{runtime:{getManifest:()=>({version:'0.5.0'}),sendMessage:async req=>{calls.push(req);return req.action==='ui'?model:{};}},storage:{onChanged:{addListener(){}}}},setInterval(){}});
 return{elements,calls,model};
}
const settle=()=>new Promise(r=>setImmediate(r));
test('cue state, version and full title tooltip are displayed',async()=>{
 const f=fixture();await settle();assert.equal(f.elements['connection-title'].textContent,'Video cued');assert.equal(f.elements['connection-help'].textContent,'F8 to watch');assert.equal(f.elements.version.textContent,'v0.5.0');assert.equal(f.elements['video-title'].title,f.model.target.title);
});
test('all popup actions dispatch real commands',async()=>{
 const f=fixture();await settle();for(const [id,action] of [['select','cue'],['reconnect','reconnect'],['go-video','goToVideo'],['scene-toggle','toggle'],['arm-toggle','disarm'],['play-toggle','play']]){await f.elements[id].handlers.click();assert.ok(f.calls.some(c=>c.action===action),action);}
 f.model.playback.playing=true;await f.elements['play-toggle'].handlers.click();assert.ok(f.calls.some(c=>c.action==='pause'));
});
test('cue unavailable off YouTube and readiness error cannot show green',async()=>{
 const f=fixture();await settle();f.model.canSelect=false;f.model.bridgeError='Video changed';await f.elements.reconnect.handlers.click();assert.equal(f.elements.select.disabled,true);assert.equal(f.elements['connection-title'].textContent,'Needs attention');assert.equal(f.elements['state-dot'].className,'dot error');
});
