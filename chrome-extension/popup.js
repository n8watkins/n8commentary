const $ = id => document.getElementById(id);
let model, busy = false, refreshing = false, actionError = '';
$('version').textContent = 'v' + chrome.runtime.getManifest().version;
function render() {
  if (!model) return;
  const { target, playback, playbackError, bridgeError, service = {}, bridgeConnected } = model;
  const ready = service.armed && !bridgeError && !playbackError;
  const problem = actionError || bridgeError || playbackError || service.notice || '';
  const label = bridgeError || playbackError ? 'Needs attention' : service.busy ? 'Working…' : ready ? (service.operation === 'cued' ? 'Video cued' : service.operation === 'watching' ? 'Watching' : 'Reacting') : bridgeConnected ? 'Ready to cue' : 'Disconnected';
  const help = !service.running ? 'Start N8 Commentary from your tray.' : !service.obsConnected ? 'Waiting for OBS.' : ready ? service.nextAction : 'Focus a YouTube video, then press F7.';
  $('state-dot').className = 'dot ' + (problem ? 'error' : ready ? 'armed' : service.busy ? 'connecting' : 'disarmed');
  $('connection-title').textContent = label;
  $('connection-title').title = service.message || help;
  $('connection-help').textContent = help; $('connection-help').hidden = false;
  $('obs-status').textContent = service.obsConnected ? 'OBS connected' : 'OBS offline';
  $('scene-status').textContent = service.obsConnected ? service.scene || 'Checking…' : 'Unavailable';
  $('scene-status').title = service.scene || '';
  const title = target?.title || 'Press F7 to cue a YouTube video.';
  $('video-title').textContent = title; $('video-title').title = title;
  $('playback').textContent = !target ? 'Not cued' : !playback ? 'Unavailable' : playback.playing ? 'Playing' : 'Paused';
  $('select').disabled = busy || service.busy || !model.canSelect || !service.running || !service.obsConnected;
  $('select').textContent = 'Cue video · F7';
  $('select').title = model.canSelect ? 'Pause this video, switch OBS to reacting, and cue it for F8' : 'Open a YouTube video to cue it';
  $('play-toggle').disabled = busy || service.busy || !playback;
  $('play-label').textContent = playback?.playing ? 'Pause video' : 'Play video';
  $('play-icon').innerHTML = playback?.playing ? '<path d="M4 3h3v10H4zM9 3h3v10H9z"/>' : '<path d="M5 3 L13 8 L5 13 Z"/>';
  $('arm-toggle').textContent = 'Disable F8';
  $('arm-toggle').disabled = busy || !service.enabled;
  $('reconnect').disabled = busy;
  $('go-video').disabled = busy || !target;
  $('scene-toggle').disabled = busy || service.busy || !service.cueValid || !service.hotkeyReady || !service.obsConnected;
  $('error').hidden = !problem; $('error').textContent = problem;
  $('announcement').textContent = [label, help, problem].filter(Boolean).join('. ');
}
async function refresh() {
  if (refreshing) return; refreshing = true;
  try { const result = await chrome.runtime.sendMessage({action:'ui'}); if (result.error) throw Error(result.error); model=result;render(); }
  catch(error){$('error').hidden=false;$('error').textContent=error.message;}
  finally{refreshing=false;}
}
async function send(action) {
  if (busy) return;busy=true;actionError='';render();
  try{const result=await chrome.runtime.sendMessage({action});if(result.error)actionError=result.error;}
  catch(error){actionError=error.message;}
  finally{busy=false;await refresh();render();}
}
document.querySelectorAll('[data-action]').forEach(button=>button.addEventListener('click',()=>send(button.dataset.action)));
$('arm-toggle').addEventListener('click',()=>send('disarm'));
$('play-toggle').addEventListener('click',()=>send(model?.playback?.playing?'pause':'play'));
chrome.storage.onChanged.addListener(()=>{if(!busy)void refresh();});
void send('popupOpen');
setInterval(()=>{if(!busy)void refresh();},1000);
