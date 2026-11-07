async function controlPlayer({ action, videoId }) {
  if (location.pathname !== "/watch" || new URLSearchParams(location.search).get("v") !== videoId) {
    throw new Error("The selected tab changed videos. Select the new video to control it.");
  }

  const player = document.querySelector("#movie_player");
  const video = player?.querySelector("video.html5-main-video");
  if (!video || video.readyState === HTMLMediaElement.HAVE_NOTHING) {
    throw new Error("The YouTube video is still loading.");
  }
  if (player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting")) {
    throw new Error("Wait for the ad to finish.");
  }

  const wasPlaying = !video.paused && !video.ended;
  if (action === "pause") {
    video.pause();
  } else if (action === "play") {
    if (video.ended) {
      throw new Error("The selected video has ended.");
    }
    await video.play();
  }

  return { videoId, wasPlaying, playing: !video.paused && !video.ended };
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab) {
    return false;
  }
  controlPlayer(request).then(respond, (error) => respond({ error: error.message }));
  return true;
});
