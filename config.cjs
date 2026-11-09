"use strict";
// Commentary's settings (config\settings.example.json overlaid with the local
// config\settings.json) and the controller's pipe name.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

const root = __dirname;
const controllerRoot = process.env.N8_COMMENTARY_CONTROLLER_ROOT || root;
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
const KEY = /^((Ctrl|Alt|Shift|Win)\+)*[A-Za-z0-9]+$/;

function loadConfig() {
  const defaults = readJson(path.join(root, "config/settings.example.json"));
  const local = path.join(root, "config/settings.json");
  const config = { cueKey: "F7", toggleKey: "F8", cueKeyOnlyInChrome: true, ...defaults, ...(fs.existsSync(local) ? readJson(local) : {}) };
  for (const key of ["sceneCollection", "watchingScene", "reactingScene", "obsExecutable"]) {
    if (typeof config[key] !== "string" || !config[key].trim()) throw new Error("Set " + key + " in Commentary settings.");
  }
  if (config.watchingScene === config.reactingScene) throw new Error("Watching and reacting scenes must be different.");
  for (const key of ["cueKey", "toggleKey"]) {
    if (typeof config[key] !== "string" || !KEY.test(config[key])) throw new Error("Set " + key + " in Commentary settings to a key such as F7 or Ctrl+Alt+F7.");
  }
  if (config.cueKey.toLowerCase() === config.toggleKey.toLowerCase()) throw new Error("cueKey and toggleKey must be different.");
  if (!Number.isInteger(config.obsStartupTimeoutSeconds) || config.obsStartupTimeoutSeconds < 1 || config.obsStartupTimeoutSeconds > 120) {
    throw new Error("obsStartupTimeoutSeconds must be an integer from 1 to 120.");
  }
  return config;
}

// One pipe name per user and folder, so two checkouts never meet.
function getPipeName() {
  const identity = os.homedir().toLowerCase() + "|" + path.resolve(controllerRoot).toLowerCase();
  return "n8commentary-controller-" + createHash("sha256").update(identity).digest("hex").slice(0, 24);
}

module.exports = { loadConfig, getPipeName, root, controllerRoot };
