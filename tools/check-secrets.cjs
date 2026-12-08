"use strict";
// Narrow, offline release guard. Reports locations only, never matched values.
// This supplements (does not replace) a full history/credential scanner.
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const files = [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean))];
const patterns = [/gh[pousr]_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{40,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/];
let findings = 0;
for (const file of files) {
  const full = path.join(root, file);
  if (!fs.existsSync(full) || fs.statSync(full).size > 2000000 || !/\.(?:ps1|psm1|js|cjs|json|md|ya?ml|txt|env|pem|key)$/i.test(file)) continue;
  const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => { if (patterns.some(pattern => pattern.test(line))) { console.error("Potential credential: " + file + ":" + (i + 1)); findings++; } });
}
if (findings) process.exitCode = 1;
else console.log("Known credential-pattern guard passed (current non-ignored files).");
