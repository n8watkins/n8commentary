"use strict";
// Read-only OBS setup evidence. This never starts recording or changes scenes.
const { loadConfig } = require("./config.cjs");
const { withObs } = require("./obs.cjs");
(async () => {
  const config = loadConfig();
  const report = await withObs(async obs => {
    const collection = (await obs.request("GetSceneCollectionList")).currentSceneCollectionName;
    const scene = (await obs.request("GetCurrentProgramScene")).currentProgramSceneName;
    const inputs = (await obs.request("GetInputList")).inputs;
    const capture = [];
    for (const name of [config.watchingScene, config.reactingScene]) {
      const { sceneItems } = await obs.request("GetSceneItemList", { sceneName: name });
      capture.push({ scene: name, sources: sceneItems.map(item => ({
        name: item.sourceName, enabled: item.sceneItemEnabled, group: item.isGroup,
        kind: inputs.find(input => input.inputName === item.sourceName)?.inputKind || item.sourceType
      })) });
    }
    return { connected: true, collectionMatches: collection === config.sceneCollection, currentScene: scene,
      recording: (await obs.request("GetRecordStatus")).outputActive,
      streaming: (await obs.request("GetStreamStatus")).outputActive, capture,
      captureVerified: false, requiredCheck: "Confirm in OBS preview/test recording that watching shows the cued Chrome video and reacting shows the intended layout/audio. Connection checks cannot verify pixels or sound." };
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
})().catch(error => { process.stderr.write("Setup check failed: " + error.message + "\n"); process.exitCode = 1; });
