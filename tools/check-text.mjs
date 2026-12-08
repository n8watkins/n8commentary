// Checks every tracked text file: no em dash (a plain "-" instead) and no old
// product name (Traybay was called N8 Tray until 0.8.0) outside the places
// allowed to keep it. Run with `node tools/check-text.mjs`.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// The old name in any spelling (N8 Tray, n8tray, N8TRAY_, n8-tray, N8Tray),
// in a file's text or its path.
const OLD_NAME = /n8[ _-]?tray/i

// The only places the old name may remain, each with when it goes. A file
// listed with `lines` may keep it only in the parts of a line those patterns
// match. This file names what it looks for, so it is listed whole.
const UNTIL_R2 = "Commentary's first release after Traybay R2 (the contract 2 cleanup)"
const OLD_MODULES = /N8Tray\\modules/g
const OLD_HOST = /com\.n8tray\.commentary/g
const ALLOWED = [
  { path: 'tools/check-text.mjs', until: 'never' },
  { path: 'packaging.ps1', until: UNTIL_R2, lines: [OLD_MODULES, OLD_HOST] },
  { path: 'tests/CommentaryPackaging.Tests.ps1', until: UNTIL_R2, lines: [OLD_HOST] },
  { path: 'tools/probe-commentary.ps1', until: UNTIL_R2, lines: [OLD_MODULES] },
]

const EM_DASH = String.fromCharCode(0x2014)
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
const binary = /\.(png|ico|jpg|jpeg|gif|webp)$/i
const problems = []
for (const file of files) {
  const allowance = ALLOWED.find(({ path }) => path === file)
  const wholeFile = allowance && !allowance.lines
  if (!allowance && OLD_NAME.test(file)) problems.push(`${file}: the old product name in a path; it is Traybay`)
  if (binary.test(file)) continue
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue // deleted in the working tree
  }
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    if (line.includes(EM_DASH)) problems.push(`${file}:${i + 1}: em dash; use a plain "-"`)
    let rest = line
    for (const pattern of allowance?.lines ?? []) rest = rest.replace(pattern, '')
    if (!wholeFile && OLD_NAME.test(rest)) problems.push(`${file}:${i + 1}: the old product name; it is Traybay (tools/check-text.mjs lists where it may remain)`)
  })
  // A name split over two lines ("... N8" then "Tray's ..."), as a reflowed comment leaves it.
  if (!wholeFile) {
    lines.forEach((line, i) => {
      if (/\bN8\s*$/.test(line) && i + 1 < lines.length && /^\W*Tray\b/.test(lines[i + 1])) {
        problems.push(`${file}:${i + 1}: the old product name, split over two lines; it is Traybay`)
      }
    })
  }
}
if (problems.length) {
  console.error(problems.join('\n'))
  console.error(`\n${problems.length} problem(s) in tracked text files.`)
  process.exit(1)
}
console.log(`Text check: ${files.length} tracked files are clean.`)
