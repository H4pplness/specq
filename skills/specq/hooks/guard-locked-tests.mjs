#!/usr/bin/env node
// Claude Code PreToolUse hook: blocks edits to files locked by `specq lock`.
// Layer 1 of 2 — layer 2 is the sha256 check in `specq run` / `specq verify-lock`.
// Exit 2 = block (stderr is shown to the agent). Exit 0 = allow. Fails open on any internal error.
import fs from 'node:fs';
import path from 'node:path';

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const WRITE_VERBS = /\b(sed\s+-i|perl\s+-[a-z]*i|rm|mv|cp|tee|truncate|unlink|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Move-Item|Copy-Item|Rename-Item|New-Item|writeFile\w*|git\s+(checkout|restore|rm|mv|reset)|apply_patch|patch)\b/i;
const REDIRECT = /(?:^|[^0-9&<>])>{1,2}\s*["']?([^\s"'&|;<>]+)/g;

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  try { main(JSON.parse(input)); } catch { process.exit(0); }
});

function findRoot(start) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, '.specq', 'locks.json'))) return d;
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}

function main(evt) {
  const cwd = evt.cwd || process.cwd();
  const root = findRoot(cwd) || (process.env.CLAUDE_PROJECT_DIR && findRoot(process.env.CLAUDE_PROJECT_DIR));
  if (!root) process.exit(0);
  const locks = JSON.parse(fs.readFileSync(path.join(root, '.specq', 'locks.json'), 'utf8'));
  const files = Object.keys(locks.files || {});
  const dirs = locks.dirs || [];
  if (!files.length && !dirs.length) process.exit(0);

  const ci = process.platform === 'win32';
  const norm = (s) => (ci ? s.toLowerCase() : s);
  const rel = (p) => norm(path.relative(root, path.resolve(cwd, p)).split(path.sep).join('/'));
  const lockedFiles = new Set(files.map(norm));
  const lockedDirs = dirs.map(norm);
  const isLocked = (r) => lockedFiles.has(r) || lockedDirs.some((d) => r === d || r.startsWith(d + '/'));

  const tool = evt.tool_name;
  const ti = evt.tool_input || {};

  if (FILE_TOOLS.has(tool)) {
    const fp = ti.file_path || ti.notebook_path;
    if (fp && isLocked(rel(fp))) block(rel(fp));
    process.exit(0);
  }

  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command || '');
    const cmdN = norm(cmd.replace(/\\/g, '/'));
    // redirection targets
    for (const m of cmd.matchAll(REDIRECT)) {
      const target = m[1];
      if (/^(\/dev\/null|\$null|nul|&\d)$/i.test(target)) continue;
      if (isLocked(rel(target))) block(rel(target));
    }
    // write-ish commands that mention a locked path
    if (WRITE_VERBS.test(cmd)) {
      for (const f of [...lockedFiles, ...lockedDirs]) if (cmdN.includes(f)) block(f);
    }
  }
  process.exit(0);
}

function block(what) {
  process.stderr.write(
    `specq: "${what}" is LOCKED (e2e contract). The developer must not modify locked tests, e2e/_support or playwright config.\n` +
    `If a test contradicts the spec, use the TEST_DISPUTE flow: specq log → specq unlock <id> --kind dispute --reason "…" → E2E Writer (amend).\n`
  );
  process.exit(2);
}
