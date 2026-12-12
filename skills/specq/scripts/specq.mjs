#!/usr/bin/env node
// specq CLI — queue, spec lint, e2e traceability, test locking, evidence gates, resume, lease.
// Zero dependencies. Node >= 18. Run from the target project root (or any subdir).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TRANSITIONS = {
  draft: ['queued'],
  queued: ['writing_e2e', 'blocked'],
  writing_e2e: ['locked', 'blocked', 'queued'],
  locked: ['dev', 'writing_e2e', 'blocked'],
  dev: ['qa', 'writing_e2e', 'blocked'],
  qa: ['done', 'dev', 'writing_e2e', 'blocked'],
  blocked: ['queued', 'writing_e2e', 'dev'],
  done: ['dev'],
};
const ACTIVE = ['writing_e2e', 'locked', 'dev', 'qa'];
// Manual checkpoints the orchestrator records (others are recorded automatically by set/run/lock/unlock).
const STEPS = {
  writer_dispatched: 'writing_e2e',
  writer_reported: 'writing_e2e',
  qa_dispatched: 'qa',
  qa_reported: 'qa',
};

const DEFAULT_CONFIG = {
  e2e_dir: 'e2e',
  support_dir: 'e2e/_support',
  locked_extra: ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'],
  fp_exclude: ['.specq', 'test-results', 'playwright-report', 'blob-report', 'playwright/.auth', 'e2e/.auth', 'node_modules'],
  test_cmd: 'npx playwright test',
  start_cmd: 'npm run dev',
  base_url: 'http://localhost:3000',
  api_base_url: 'http://localhost:3000/api',
  ratio_tolerance: 0.1,
  max_qa_rounds: 3,
  max_disputes: 2,
  lease_ttl_min: 30,
  auto_commit: false,
};

// ---------- helpers ----------
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const ago = (iso) => {
  if (!iso) return '?';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const posix = (p) => p.split(path.sep).join('/');
const short = (s) => (s ? String(s).slice(0, 8) : '?');
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const stripAnsi = (s) => String(s || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
function readJSON(p, fb) {
  if (!fs.existsSync(p)) return fb;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { die(`CORRUPT ${p}: ${e.message}. Restore it from git or fix by hand.`); }
}
function writeJSON(p, v) {
  // atomic: write temp file then rename, so an interrupted write never leaves half a JSON file
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function findRoot(start = process.cwd()) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, '.specq', 'config.json'))) return d;
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}

let ROOT, CFG;
function load() {
  ROOT = findRoot();
  if (!ROOT) die('No .specq/ found. Run: specq init');
  CFG = { ...DEFAULT_CONFIG, ...readJSON(path.join(ROOT, '.specq', 'config.json'), {}) };
}
const P = {
  queue: () => path.join(ROOT, '.specq', 'queue.json'),
  locks: () => path.join(ROOT, '.specq', 'locks.json'),
  lease: () => path.join(ROOT, '.specq', 'lease.json'),
  task: (id) => path.join(ROOT, '.specq', 'tasks', id),
  spec: (id) => path.join(ROOT, '.specq', 'tasks', id, 'spec.md'),
  brainstorm: (id) => path.join(ROOT, '.specq', 'tasks', id, 'brainstorm.md'),
  log: (id) => path.join(ROOT, '.specq', 'tasks', id, 'log.md'),
  report: (id, n) => path.join(ROOT, '.specq', 'tasks', id, `qa-report.r${n}.md`),
  e2e: (id) => path.join(ROOT, CFG.e2e_dir, id),
};
const rel = (p) => posix(path.relative(process.cwd(), p)) || '.';
const getQueue = () => readJSON(P.queue(), { tasks: [] });
const saveQueue = (q) => writeJSON(P.queue(), q);
function getTask(q, id) {
  const t = q.tasks.find((x) => x.id === id);
  if (!t) die(`Unknown task ${id}. specq list`);
  return t;
}
function log(id, text) {
  fs.mkdirSync(P.task(id), { recursive: true });
  fs.appendFileSync(P.log(id), `- ${now()} ${text}\n`);
}
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); } else out.push(p);
  }
  return out;
}
function args(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      flags[k] = v;
    } else pos.push(a);
  }
  return { pos, flags };
}
function reportVerdict(id, n) {
  const p = P.report(id, n);
  if (!n || !fs.existsSync(p)) return null;
  const m = (fs.readFileSync(p, 'utf8').split('\n')[0] || '').match(/VERDICT:\s*(PASS|FAIL)/i);
  return m ? m[1].toUpperCase() : 'INVALID';
}

// ---------- git / code fingerprint ----------
function git(argv) {
  const r = spawnSync('git', argv, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\s+$/, '') : null;
}
// Fingerprint of the code under test = HEAD + every uncommitted change (content), minus fp_exclude.
function treeState() {
  if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') return { git: false, head: null, fp: null, dirty: [] };
  const top = git(['rev-parse', '--show-toplevel']);
  const head = git(['rev-parse', 'HEAD']) || 'NO_COMMITS';
  const excludes = CFG.fp_exclude.map((x) => `:(exclude)${x}`);
  const st = git(['status', '--porcelain=v1', '-uall', '--', '.', ...excludes]) || '';
  const h = crypto.createHash('sha256').update(head + '\n' + st);
  const dirty = [];
  for (const line of st.split('\n').filter(Boolean)) {
    let f = line.slice(3);
    if (f.includes(' -> ')) f = f.split(' -> ')[1];
    f = f.replace(/^"|"$/g, '');
    dirty.push(f);
    const abs = path.join(top, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) h.update(f + '\0').update(fs.readFileSync(abs));
  }
  return { git: true, head, fp: h.digest('hex').slice(0, 16), dirty };
}
// Is there a green `run all` for exactly the current code?
function allGreenFresh(t, ts = treeState()) {
  const r = t.last_run_all;
  if (!r) return { ok: false, why: 'no `specq run all` recorded for this task' };
  if (r.result !== 'green') return { ok: false, why: `last run all was ${r.result} (${ago(r.at)})` };
  if (ts.git) { if (r.fp !== ts.fp) return { ok: false, why: `code changed since last green run all (${ago(r.at)})` }; }
  else if (t.dev_entered && Date.parse(r.at) < Date.parse(t.dev_entered)) return { ok: false, why: 'green run is older than the dev phase' };
  return { ok: true };
}

// ---------- lease (one session works the queue at a time) ----------
const ownerId = () => process.env.SPECQ_OWNER || process.env.CLAUDE_CODE_SESSION_ID || 'unknown';
function leaseInfo() {
  const l = readJSON(P.lease(), null);
  if (!l) return { state: 'free' };
  const age = (Date.now() - Date.parse(l.heartbeat)) / 60000;
  if (l.owner === ownerId()) return { state: 'mine', l, age };
  if (age > CFG.lease_ttl_min) return { state: 'expired', l, age };
  return { state: 'held', l, age };
}
const leaseHeldMsg = (info) =>
  `LEASE_HELD by session ${short(info.l.owner)} · last activity ${Math.round(info.age)}m ago (ttl ${CFG.lease_ttl_min}m). ` +
  'Another session may be working this queue. Ask the user; if none is running: specq claim --force';
function acquire(force = false) {
  const info = leaseInfo();
  if (info.state === 'held' && !force) die(leaseHeldMsg(info), 4);
  writeJSON(P.lease(), { owner: ownerId(), acquired: info.state === 'mine' ? info.l.acquired : now(), heartbeat: now() });
  if (info.state === 'expired' || (info.state === 'held' && force)) return `took over lease from ${short(info.l.owner)} (its in-flight work may be partial)`;
  return info.state === 'mine' ? 'yours' : 'acquired';
}
function touchLease() {
  const info = leaseInfo();
  if (info.state === 'mine') writeJSON(P.lease(), { ...info.l, heartbeat: now() });
}

// ---------- spec parsing ----------
function parseSpec(id) {
  const file = P.spec(id);
  if (!fs.existsSync(file)) die(`Missing ${rel(file)}`);
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const fm = {};
  const m = raw.match(/^---\n([\s\S]*?)\n---/);
  if (m) for (const line of m[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.*?)\s*(#.*)?$/);
    if (kv) fm[kv[1]] = kv[2];
  }
  const body = (m ? raw.slice(m[0].length) : raw).replace(/<!--[\s\S]*?-->/g, '');
  const reqs = [...body.matchAll(/^\s*-\s+\*\*(REQ-\d{3,})\*\*\s*(?:\([^)]*\))?\s*:\s*(.+)$/gm)]
    .map((x) => ({ id: x[1], text: x[2] }));
  const acs = [];
  const acRe = /^###\s+(AC-\d{3,})\b(.*)$/gm;
  let a;
  while ((a = acRe.exec(body))) {
    const header = a[2];
    const rest = body.slice(acRe.lastIndex);
    const end = rest.search(/^#{2,3}\s/m);
    const block = end === -1 ? rest : rest.slice(0, end);
    acs.push({
      id: a[1],
      removed: /~~removed~~/i.test(header),
      types: [...header.matchAll(/@(api|ui)\b/g)].map((x) => x[1]),
      reqs: [...header.matchAll(/@(REQ-\d{3,})/g)].map((x) => x[1]),
      steps: (block.match(/^\s*(Given|When|Then|And|But)\b/gm) || []).length,
      hasGWT: /^\s*Given\b/m.test(block) && /^\s*When\b/m.test(block) && /^\s*Then\b/m.test(block),
    });
  }
  const section = (re) => {
    const s = body.search(re);
    if (s === -1) return null;
    const after = body.slice(s).split('\n').slice(1).join('\n');
    const e = after.search(/^##\s/m);
    return e === -1 ? after : after.slice(0, e);
  };
  return { fm, body, reqs, acs, section };
}

function ratioOk(api, ui) {
  const total = api + ui;
  if (!total) return false;
  return Math.abs(api / total - 0.5) <= CFG.ratio_tolerance + 1e-9 || Math.abs(api - ui) <= 1;
}

function lintSpec(id) {
  const s = parseSpec(id), errors = [], warns = [];
  if (s.fm.id !== id) errors.push(`frontmatter id "${s.fm.id || ''}" != folder "${id}"`);
  if (!s.fm.title) errors.push('frontmatter title missing');
  if (!s.reqs.length) errors.push('no requirements (- **REQ-001**: ... SHALL ...)');
  const reqIds = new Set();
  for (const r of s.reqs) {
    if (reqIds.has(r.id)) errors.push(`${r.id} duplicated`);
    reqIds.add(r.id);
    if (!/\bSHALL\b/.test(r.text)) errors.push(`${r.id} not EARS (missing SHALL)`);
  }
  const live = s.acs.filter((x) => !x.removed);
  if (!live.length) errors.push('no acceptance criteria (### AC-001 @api @REQ-001 — title)');
  const acIds = new Set();
  for (const ac of s.acs) {
    if (acIds.has(ac.id)) errors.push(`${ac.id} duplicated`);
    acIds.add(ac.id);
    if (ac.removed) continue;
    if (ac.types.length !== 1) errors.push(`${ac.id} needs exactly one of @api/@ui`);
    if (!ac.reqs.length) errors.push(`${ac.id} references no @REQ-xxx`);
    for (const r of ac.reqs) if (!reqIds.has(r)) errors.push(`${ac.id} references unknown ${r}`);
    if (!ac.hasGWT) errors.push(`${ac.id} missing Given/When/Then`);
    else if (ac.steps > 7) warns.push(`${ac.id} has ${ac.steps} steps (aim 3-5; split?)`);
  }
  for (const r of reqIds) {
    const cov = live.filter((x) => x.reqs.includes(r));
    if (!cov.length) errors.push(`${r} has no AC`);
    else if (new Set(cov.flatMap((x) => x.types)).size === 1) warns.push(`${r} covered only by @${cov[0].types[0]} (consider both)`);
  }
  const api = live.filter((x) => x.types[0] === 'api').length;
  const ui = live.filter((x) => x.types[0] === 'ui').length;
  if (live.length && !ratioOk(api, ui)) errors.push(`AC ratio api ${api} / ui ${ui} outside 50/50 ±${CFG.ratio_tolerance * 100}%`);
  const tableRows = (sec) => (sec || '').split('\n').filter((l) => /^\|/.test(l) && !/^\|\s*-/.test(l)).length - 1;
  if (api && tableRows(s.section(/^##\s+\d*\.?\s*API contract/im)) < 1) warns.push('@api ACs exist but API contract table is empty');
  if (ui && tableRows(s.section(/^##\s+\d*\.?\s*UI contract/im)) < 1) warns.push('@ui ACs exist but UI contract table is empty');
  const oq = s.section(/^##\s+\d*\.?\s*Open questions/im);
  if (oq && oq.split('\n').some((l) => /^\s*-\s*\S/.test(l) && !/^\s*-\s*none\b/i.test(l))) errors.push('open questions not empty');
  if (live.length > 14) warns.push(`${live.length} ACs — consider splitting the spec`);
  return { errors, warns, api, ui, reqs: s.reqs.length, acs: live.length, status: s.fm.status, depends: s.fm.depends_on };
}

// ---------- test scanning ----------
function scanTests(id) {
  const s = parseSpec(id);
  const specAcs = new Map(s.acs.filter((x) => !x.removed).map((x) => [x.id, x.types[0]]));
  const files = walk(P.e2e(id)).filter((f) => /\.(ts|js|mjs|cjs|tsx|jsx)$/.test(f));
  const errors = [], warns = [], tests = [];
  if (!files.length) errors.push(`no test files under ${CFG.e2e_dir}/${id}/`);
  const testRe = /\btest(?:\.(only|skip|fixme|fail))?\s*\(\s*(['"`])\s*\[(AC-\d{3,})\]([\s\S]*?)\2\s*,\s*\{[^}]*?\btag\s*:\s*\[([^\]]*)\]/g;
  const untracedRe = /\btest(?:\.(?:only|skip|fixme|fail))?\s*\(\s*(['"`])(?!\s*\[AC-\d)/g;
  const forbidden = [
    [/\b(test|describe)\.(only|skip|fixme)\s*\(/, 'test/describe .only/.skip/.fixme'],
    [/\.waitForTimeout\s*\(/, 'waitForTimeout'],
    [/expect\s*\(\s*true\s*\)/, 'expect(true)'],
    [/expect\s*\(\s*await\s+[^)]*\.(isVisible|isHidden|isEnabled|isChecked)\s*\(\s*\)\s*\)/, 'non-retrying expect(await x.isVisible())'],
    [/\bif\s*\([^)]*\)\s*\{?\s*(await\s+)?expect\b/, 'conditional assertion'],
  ];
  for (const f of files) {
    const r = posix(path.relative(ROOT, f));
    const src = fs.readFileSync(f, 'utf8');
    for (const [re, name] of forbidden) if (re.test(src)) errors.push(`${r}: forbidden ${name}`);
    if (/\bsetTimeout\s*\(/.test(src)) warns.push(`${r}: setTimeout (sleep?)`);
    if (/page\.locator\(\s*['"`](\/\/|xpath=)/.test(src)) warns.push(`${r}: XPath locator`);
    for (const m of src.matchAll(untracedRe)) {
      const line = src.slice(0, m.index).split('\n').length;
      errors.push(`${r}:${line} test without [AC-xxx] title prefix or tag`);
    }
    const all = [...src.matchAll(/\btest(?:\.\w+)?\s*\(\s*(['"`])\s*\[(AC-\d{3,})\]/g)].length;
    let tagged = 0, m;
    testRe.lastIndex = 0;
    while ((m = testRe.exec(src))) {
      tagged++;
      const tags = [...m[5].matchAll(/['"`](@[\w-]+)['"`]/g)].map((x) => x[1]);
      const types = tags.filter((t) => t === '@api' || t === '@ui').map((t) => t.slice(1));
      const line = src.slice(0, m.index).split('\n').length;
      tests.push({ ac: m[3], file: r, line, types });
      if (types.length !== 1) errors.push(`${r}:${line} [${m[3]}] needs exactly one of @api/@ui tag`);
      if (!specAcs.has(m[3])) errors.push(`${r}:${line} [${m[3]}] not in spec`);
      else if (types[0] && specAcs.get(m[3]) !== types[0]) errors.push(`${r}:${line} [${m[3]}] tagged @${types[0]} but spec says @${specAcs.get(m[3])}`);
      if (types[0] && !r.includes(`/${types[0]}/`)) warns.push(`${r}:${line} @${types[0]} test outside /${types[0]}/ folder`);
    }
    if (all > tagged) errors.push(`${r}: ${all - tagged} [AC] test(s) missing { tag: [...] } as 2nd arg`);
  }
  const covered = new Set(tests.map((t) => t.ac));
  for (const ac of specAcs.keys()) if (!covered.has(ac)) errors.push(`${ac} has no test`);
  const api = tests.filter((t) => t.types[0] === 'api').length;
  const ui = tests.filter((t) => t.types[0] === 'ui').length;
  if (tests.length && !ratioOk(api, ui)) errors.push(`test ratio api ${api} / ui ${ui} outside 50/50 ±${CFG.ratio_tolerance * 100}%`);
  return { errors, warns, api, ui, covered: [...specAcs.keys()].filter((a) => covered.has(a)).length, total: specAcs.size, files };
}

// ---------- locking ----------
function lockTargets(id) {
  const out = new Set(walk(P.e2e(id)));
  for (const f of walk(path.join(ROOT, CFG.support_dir))) out.add(f);
  for (const x of CFG.locked_extra) { const p = path.join(ROOT, x); if (fs.existsSync(p)) out.add(p); }
  return [...out].sort();
}
// Combined hash of everything that would be locked — used to tie the red run to the exact files being locked.
function e2eHash(id) {
  const h = crypto.createHash('sha256');
  for (const f of lockTargets(id)) h.update(posix(path.relative(ROOT, f)) + '\0').update(fs.readFileSync(f));
  return h.digest('hex').slice(0, 16);
}
function lockedDirs(locks) {
  const dirs = new Set([posix(CFG.support_dir)]);
  for (const t of new Set(Object.values(locks.files).map((v) => v.task))) if (t !== '_shared') dirs.add(posix(path.join(CFG.e2e_dir, t)));
  return [...dirs];
}
const taskLocked = (id) => Object.values(readJSON(P.locks(), { files: {} }).files).some((v) => v.task === id);
function verifyLocks() {
  const locks = readJSON(P.locks(), { files: {} });
  const bad = [];
  for (const [r, v] of Object.entries(locks.files)) {
    const abs = path.join(ROOT, r);
    if (!fs.existsSync(abs)) bad.push(`deleted  ${r}`);
    else if (sha256(abs) !== v.sha256) bad.push(`modified ${r}`);
  }
  for (const d of locks.dirs || []) {
    for (const f of walk(path.join(ROOT, d))) {
      const r = posix(path.relative(ROOT, f));
      if (!locks.files[r]) bad.push(`added    ${r}`);
    }
  }
  return bad;
}

// ---------- test run report parsing ----------
function collectFailures(report) {
  const out = [];
  const visit = (suite, file) => {
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        if (t.status === 'unexpected' || t.status === 'flaky') {
          const r = (t.results || []).find((x) => x.status !== 'passed') || {};
          const err = stripAnsi(r.error?.message || r.errors?.[0]?.message || '').split('\n').map((l) => l.trim()).filter(Boolean);
          out.push({ status: t.status, title: spec.title, where: `${spec.file || file}:${spec.line}`, msg: err.slice(0, 3).join(' | ').slice(0, 320) });
        }
      }
    }
    for (const s of suite.suites || []) visit(s, s.file || file);
  };
  for (const s of report.suites || []) visit(s, s.file);
  return out;
}
function collectPassed(report) {
  const out = [];
  const visit = (suite) => {
    for (const spec of suite.specs || []) for (const t of spec.tests || []) if (t.status === 'expected') out.push(spec.title);
    for (const s of suite.suites || []) visit(s);
  };
  for (const s of report.suites || []) visit(s);
  return out;
}

// ---------- resume helpers ----------
async function appUp(url) {
  try { await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'manual' }); return true; } catch { return false; }
}
function nextAction(t, ctx) {
  const id = t.id;
  switch (t.status) {
    case 'queued':
      return `specq set ${id} writing_e2e → specq step ${id} writer_dispatched → dispatch E2E Writer MODE=write`;
    case 'writing_e2e': {
      const mode = t.mode || 'write';
      if (t.step === 'red_ok' && t.red && t.red.hash === e2eHash(id)) return `specq lock ${id}`;
      if (t.step === 'writer_reported' || t.step === 'red_ok')
        return `verify writer output: specq check ${id} → specq run ${id} --expect-red${mode === 'write' ? '' : ' (or --grep changed ACs)'} → specq lock ${id}`;
      if (t.step === 'writer_dispatched')
        return `writer was interrupted (${ctx.e2eFiles} file(s) in ${CFG.e2e_dir}/${id}/). Dispatch a NEW E2E Writer MODE=${mode}, telling it partial files exist: review them, keep what is correct, complete the rest`;
      return `specq step ${id} writer_dispatched → dispatch E2E Writer MODE=${mode}${t.mode && t.mode !== 'write' ? ' (DISPUTE/GAP text: see UNLOCK line in log.md)' : ''}`;
    }
    case 'locked':
      return `specq set ${id} dev`;
    case 'dev': {
      if (ctx.fresh.ok) return `specq set ${id} qa`;
      const lr = t.last_run;
      if (lr && lr.result === 'green' && (!ctx.ts.git || lr.fp === ctx.ts.fp)) return 'specq run all';
      return `continue implementing (read spec + failing tests in last log), then specq run ${id}`;
    }
    case 'qa': {
      const start = ctx.up ? '' : `start app (${CFG.start_cmd}) → `;
      if (!t.qa_fp) return `${start}specq step ${id} qa_dispatched → dispatch NEW QA Verifier round ${t.round}`;
      if (ctx.ts.git && ctx.ts.fp !== t.qa_fp)
        return `code changed after QA dispatch → specq run all → specq step ${id} qa_dispatched → dispatch NEW QA Verifier round ${t.round}`;
      if (!ctx.verdict) return `QA round ${t.round} was interrupted (no report) → ${start}specq step ${id} qa_dispatched → dispatch NEW QA Verifier round ${t.round}`;
      if (ctx.verdict === 'PASS') return `specq set ${id} done`;
      if (ctx.verdict === 'FAIL') return `QA FAIL → read ${rel(P.report(id, t.round))} → specq set ${id} dev --note "QA round ${t.round}: <F-ids>"`;
      return `report ${rel(P.report(id, t.round))} has no valid "VERDICT:" first line → dispatch NEW QA Verifier round ${t.round}`;
    }
    default:
      return '-';
  }
}

// ---------- commands ----------
const cmds = {
  init() {
    const root = findRoot() || process.cwd();
    const dir = path.join(root, '.specq');
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    const cfgPath = path.join(dir, 'config.json');
    if (!fs.existsSync(cfgPath)) writeJSON(cfgPath, DEFAULT_CONFIG);
    if (!fs.existsSync(path.join(dir, 'queue.json'))) writeJSON(path.join(dir, 'queue.json'), { tasks: [] });
    const gi = path.join(dir, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, 'runs/\ntasks/*/runs/\ntasks/*/qa/\nlease.json\n*.tmp-*\n');
    ROOT = root; CFG = DEFAULT_CONFIG;
    const gitOk = git(['rev-parse', '--is-inside-work-tree']) === 'true';
    console.log(`specq ready: ${rel(cfgPath)} — fill test_cmd, start_cmd, base_url, api_base_url`);
    if (!gitOk) console.log('WARN not a git repo — evidence gates fall back to timestamps. Recommend: git init && first commit');
  },

  claim(a) {
    load();
    console.log(`LEASE ${acquire(!!a.flags.force)} · owner ${short(ownerId())}`);
  },

  release() {
    load();
    if (leaseInfo().state === 'mine') { fs.rmSync(P.lease()); console.log('LEASE released'); }
    else console.log('LEASE not yours — nothing released');
  },

  new(a) {
    load(); acquire();
    const [id, ...titleParts] = a.pos;
    if (!id || !/^T\d{3,}-[a-z0-9-]+$/.test(id)) die('usage: specq new T001-short-slug "Title"');
    if (fs.existsSync(P.spec(id))) die(`${id} already exists`);
    const title = titleParts.join(' ') || id;
    const fill = (f) => fs.readFileSync(path.join(SKILL_DIR, 'templates', f), 'utf8').replaceAll('{{ID}}', id).replaceAll('{{TITLE}}', title);
    fs.mkdirSync(P.task(id), { recursive: true });
    fs.writeFileSync(P.spec(id), fill('spec.template.md'));
    fs.writeFileSync(P.brainstorm(id), fill('brainstorm.template.md'));
    const q = getQueue();
    if (!q.tasks.find((t) => t.id === id)) q.tasks.push({ id, title, status: 'draft', step: 'brainstorm', qa_rounds: 0, disputes: 0, created: now(), updated: now() });
    saveQueue(q);
    log(id, 'created (draft)');
    console.log(`${rel(P.spec(id))}\n${rel(P.brainstorm(id))}`);
  },

  lint(a) {
    load();
    const id = a.pos[0] || die('usage: specq lint <id>');
    const r = lintSpec(id);
    r.errors.forEach((e) => console.log(`ERR  ${e}`));
    r.warns.forEach((w) => console.log(`WARN ${w}`));
    console.log(`${r.errors.length ? 'LINT_FAIL' : 'LINT_OK'} ${id}: REQ ${r.reqs} · AC ${r.acs} (api ${r.api} / ui ${r.ui}) · status ${r.status}`);
    process.exit(r.errors.length ? 1 : 0);
  },

  add(a) {
    load(); acquire();
    const id = a.pos[0] || die('usage: specq add <id>');
    const r = lintSpec(id);
    if (r.errors.length) die(`LINT_FAIL — run specq lint ${id}`);
    if (r.status !== 'approved') die('spec status must be "approved" (user approval) before enqueue');
    const q = getQueue();
    let t = q.tasks.find((x) => x.id === id);
    if (!t) { t = { id, title: parseSpec(id).fm.title, status: 'draft', qa_rounds: 0, disputes: 0, created: now() }; q.tasks.push(t); }
    if (!['draft', 'blocked'].includes(t.status)) die(`${id} is ${t.status}, not draft/blocked`);
    t.status = 'queued'; t.step = null; t.updated = now();
    saveQueue(q);
    log(id, 'enqueued');
    console.log(`QUEUED ${id} (position ${q.tasks.filter((x) => x.status === 'queued').length})`);
  },

  next() {
    load();
    const info = leaseInfo();
    if (info.state === 'held') die(leaseHeldMsg(info), 4);
    const q = getQueue();
    const done = new Set(q.tasks.filter((t) => t.status === 'done').map((t) => t.id));
    const depsOk = (t) => {
      if (!fs.existsSync(P.spec(t.id))) return true;
      const d = (parseSpec(t.id).fm.depends_on || '').replace(/[[\]\s]/g, '');
      return !d || d.split(',').filter(Boolean).every((x) => done.has(x));
    };
    const pick = q.tasks.find((t) => ACTIVE.includes(t.status)) || q.tasks.find((t) => t.status === 'queued' && depsOk(t));
    if (pick) { acquire(); return console.log(`${pick.id} ${pick.status}${pick.step ? ` (step ${pick.step})` : ''}`); }
    const list = (s) => q.tasks.filter((t) => t.status === s).map((t) => t.id);
    const waiting = list('queued'), blocked = list('blocked'), drafts = list('draft');
    if (info.state === 'mine') fs.rmSync(P.lease());
    console.log(`QUEUE_EMPTY${waiting.length ? ` · waiting on deps: ${waiting.join(',')}` : ''}${blocked.length ? ` · blocked: ${blocked.join(',')}` : ''}${drafts.length ? ` · drafts (brainstorm unfinished): ${drafts.join(',')}` : ''}`);
  },

  set(a) {
    load(); acquire();
    const [id, status] = a.pos;
    if (!id || !status) die('usage: specq set <id> <status> [--note "..."]');
    const q = getQueue();
    const t = getTask(q, id);
    const from = t.status;
    if (!(TRANSITIONS[from] || []).includes(status)) die(`illegal transition ${from} → ${status} (allowed: ${(TRANSITIONS[from] || []).join(', ')})`);
    if (status === 'locked') die('use: specq lock <id>');
    const extra = [];

    if (status === 'writing_e2e') {
      if (from !== 'queued' && taskLocked(id)) die(`${id} tests are still locked → specq unlock ${id} --kind dispute|gap|spec-change --reason "..." first`);
      if (from === 'queued') {
        const ts = treeState();
        t.mode = 'write';
        t.base = ts.head;
        t.start_dirty = ts.dirty.length;
        if (ts.dirty.length) extra.push(`WARN working tree has ${ts.dirty.length} uncommitted file(s) at task start — QA diff from BASE will include them. Commit them first if unrelated.`);
      }
      // One task is active at a time, so the writer may touch shared helpers/config; `lock` re-hashes them.
      const locks = readJSON(P.locks(), { files: {} });
      for (const [r, v] of Object.entries(locks.files)) if (v.task === '_shared') delete locks.files[r];
      locks.dirs = (locks.dirs || []).filter((d) => d !== posix(CFG.support_dir));
      writeJSON(P.locks(), locks);
      t.step = 'entered';
    }
    if (status === 'dev') {
      if (from === 'qa') {
        t.qa_rounds = (t.qa_rounds || 0) + 1;
        if (t.qa_rounds >= CFG.max_qa_rounds) { saveQueue(q); die(`CAP_REACHED: ${t.qa_rounds} failed QA rounds (max ${CFG.max_qa_rounds}) → specq set ${id} blocked --note "..."`); }
      }
      if (!t.base) t.base = treeState().head;
      t.dev_entered = now();
      t.step = 'implementing';
    }
    if (status === 'qa') {
      const fresh = allGreenFresh(t);
      if (!fresh.ok) die(`STALE_EVIDENCE: ${fresh.why} → specq run all`);
      t.round = (t.qa_rounds || 0) + 1;
      t.qa_fp = null;
      t.step = 'entered';
      extra.push(`ROUND ${t.round} · BASE ${t.base || 'n/a'} · report ${rel(P.report(id, t.round))}`);
    }
    if (status === 'done') {
      const v = reportVerdict(id, t.round);
      if (v !== 'PASS') die(`QA round ${t.round} report is ${v || 'missing'} (${rel(P.report(id, t.round))}) — need first line "VERDICT: PASS"`);
      const ts = treeState();
      if (ts.git && t.qa_fp && ts.fp !== t.qa_fp) die(`STALE_QA: code changed after QA round ${t.round} was dispatched → specq run all → specq step ${id} qa_dispatched → new QA`);
      if (!t.qa_fp) die(`no QA dispatch recorded → specq step ${id} qa_dispatched before running QA`);
      t.step = 'done'; t.mode = null;
    }
    if (status === 'blocked') t.step = 'blocked';
    if (status === 'queued') t.step = null;

    t.status = status; t.updated = now();
    saveQueue(q);
    log(id, `${from} → ${status}${a.flags.note ? ` — ${a.flags.note}` : ''}`);
    console.log(`${id} ${from} → ${status}`);
    extra.forEach((x) => console.log(x));
  },

  step(a) {
    load(); acquire();
    const [id, step] = a.pos;
    if (!id || !STEPS[step]) die(`usage: specq step <id> ${Object.keys(STEPS).join('|')} [--note ".."]`);
    const q = getQueue();
    const t = getTask(q, id);
    if (t.status !== STEPS[step]) die(`${step} only valid in status ${STEPS[step]} (task is ${t.status})`);
    const extra = [];
    if (step === 'qa_dispatched') {
      const ts = treeState();
      const fresh = allGreenFresh(t, ts);
      if (!fresh.ok) die(`STALE_EVIDENCE: ${fresh.why} → specq run all`);
      t.qa_fp = ts.fp || 'nogit';
      t.qa_dispatched_at = now();
      const old = P.report(id, t.round);
      if (fs.existsSync(old)) { fs.renameSync(old, `${old}.interrupted-${Date.now()}`); extra.push('previous partial report for this round moved aside'); }
      extra.push(`ROUND ${t.round} · BASE ${t.base || 'n/a'} · report ${rel(P.report(id, t.round))} · scratch .specq/tasks/${id}/qa/r${t.round}/`);
    }
    if (step === 'qa_reported' && !fs.existsSync(P.report(id, t.round))) die(`no report at ${rel(P.report(id, t.round))}`);
    if (step === 'writer_dispatched') { t.writer_dispatched_at = now(); extra.push(`MODE ${t.mode || 'write'} · existing files in ${CFG.e2e_dir}/${id}/: ${walk(P.e2e(id)).length}`); }
    t.step = step; t.updated = now();
    saveQueue(q);
    log(id, `step ${step}${a.flags.note ? ` — ${a.flags.note}` : ''}`);
    console.log(`${id} step ${step}`);
    extra.forEach((x) => console.log(x));
  },

  log(a) {
    load(); touchLease();
    const [id, ...rest] = a.pos;
    if (!id || !rest.length) die('usage: specq log <id> "text"');
    getTask(getQueue(), id);
    log(id, rest.join(' '));
    console.log('logged');
  },

  list() {
    load();
    const q = getQueue();
    if (!q.tasks.length) return console.log('(empty)');
    for (const t of q.tasks) console.log(`${t.id.padEnd(28)} ${t.status.padEnd(12)} ${(t.step || '-').padEnd(18)} qa:${t.qa_rounds || 0} disp:${t.disputes || 0}  ${t.title || ''}`);
  },

  async resume() {
    load();
    const info = leaseInfo();
    if (info.state === 'held') console.log(leaseHeldMsg(info));
    else console.log(`LEASE ${acquire()} · owner ${short(ownerId())}`);
    const q = getQueue();
    const ts = treeState();
    const t = q.tasks.find((x) => ACTIVE.includes(x.status));
    if (!ts.git) console.log('WARN not a git repo — evidence gates use timestamps only');
    if (t) {
      const fresh = allGreenFresh(t, ts);
      const verdict = t.status === 'qa' ? reportVerdict(t.id, t.round) : null;
      const up = ['dev', 'qa'].includes(t.status) ? await appUp(CFG.base_url) : null;
      const ctx = { ts, fresh, verdict, up, e2eFiles: walk(P.e2e(t.id)).length };
      console.log(`ACTIVE ${t.id} · ${t.status} · step ${t.step || '-'}${t.status === 'writing_e2e' ? ` · mode ${t.mode || 'write'}` : ''} · qa failed ${t.qa_rounds || 0}/${CFG.max_qa_rounds} · disputes ${t.disputes || 0}/${CFG.max_disputes}`);
      if (ts.git) console.log(`  base ${short(t.base)} · head ${short(ts.head)} · uncommitted ${ts.dirty.length}${ts.dirty.length ? `: ${ts.dirty.slice(0, 5).join(', ')}${ts.dirty.length > 5 ? ', …' : ''}` : ''}`);
      console.log(`  e2e files ${ctx.e2eFiles} · locked ${taskLocked(t.id) ? 'yes' : 'no'}`);
      const lr = t.last_run;
      if (lr) console.log(`  last run task: ${lr.result.toUpperCase()} ${ago(lr.at)}${ts.git && lr.fp !== ts.fp ? ' (code changed since)' : ''} · log ${lr.log}`);
      const la = t.last_run_all;
      if (la) console.log(`  last run all: ${la.result.toUpperCase()} ${ago(la.at)}${fresh.ok ? ' · fresh' : la.result === 'green' ? ' · STALE' : ''} · log ${la.log}`);
      if (t.status === 'qa') console.log(`  qa round ${t.round} · dispatched ${t.qa_fp ? ago(t.qa_dispatched_at) : 'no'} · report ${verdict || 'missing'}`);
      if (up !== null) console.log(`  app ${CFG.base_url} ${up ? 'UP' : 'DOWN'}`);
      console.log(`NEXT ${nextAction(t, ctx)}`);
    } else {
      const done = new Set(q.tasks.filter((x) => x.status === 'done').map((x) => x.id));
      const nxt = q.tasks.find((x) => x.status === 'queued' && (() => {
        const d = (parseSpec(x.id).fm.depends_on || '').replace(/[[\]\s]/g, '');
        return !d || d.split(',').filter(Boolean).every((y) => done.has(y));
      })());
      console.log(nxt ? `NO ACTIVE TASK · NEXT ${nextAction(nxt, {})}` : 'NO ACTIVE TASK · queue has nothing runnable');
    }
    for (const d of q.tasks.filter((x) => x.status === 'draft')) {
      const bs = fs.existsSync(P.brainstorm(d.id)) ? fs.statSync(P.brainstorm(d.id)).mtime.toISOString() : null;
      const lint = fs.existsSync(P.spec(d.id)) ? lintSpec(d.id) : null;
      const action = lint && !lint.errors.length && lint.status === 'approved' ? `specq add ${d.id}`
        : `resume brainstorm: read ${rel(P.brainstorm(d.id))} (Pending section); never re-ask answered questions`;
      console.log(`DRAFT ${d.id} · brainstorm ${bs ? ago(bs) : 'missing'} · lint ${lint ? (lint.errors.length ? `${lint.errors.length} err` : 'ok') : '-'} · ${lint?.status || '-'} → ${action}`);
    }
    const count = (s) => q.tasks.filter((x) => x.status === s).length;
    console.log(`QUEUE queued ${count('queued')} · done ${count('done')} · blocked ${count('blocked')} · draft ${count('draft')}`);
    process.exit(info.state === 'held' ? 4 : 0);
  },

  check(a) {
    load();
    const id = a.pos[0] || die('usage: specq check <id>');
    const r = scanTests(id);
    r.errors.forEach((e) => console.log(`ERR  ${e}`));
    r.warns.forEach((w) => console.log(`WARN ${w}`));
    console.log(`${r.errors.length ? 'CHECK_FAIL' : 'CHECK_OK'} ${id}: api ${r.api} / ui ${r.ui} · AC covered ${r.covered}/${r.total} · files ${r.files.length}`);
    process.exit(r.errors.length ? 1 : 0);
  },

  lock(a) {
    load(); acquire();
    const id = a.pos[0] || die('usage: specq lock <id>');
    const q = getQueue();
    const t = getTask(q, id);
    if (t.status !== 'writing_e2e') die(`${id} is ${t.status}; lock only from writing_e2e`);
    const r = scanTests(id);
    if (r.errors.length) die(`CHECK_FAIL — run specq check ${id}`);
    if ((t.mode || 'write') === 'write' && !(t.red && t.red.hash === e2eHash(id)))
      die(`RED_REQUIRED: no full red run for the current test files → specq run ${id} --expect-red`);
    const bad = verifyLocks().filter((b) => !b.includes(`/${id}/`) && !b.includes(posix(CFG.support_dir)) && !/playwright\.config/.test(b));
    if (bad.length) die(`other locked files changed:\n${bad.join('\n')}`);
    const locks = readJSON(P.locks(), { files: {} });
    for (const [k, v] of Object.entries(locks.files)) if (v.task === id || v.task === '_shared') delete locks.files[k];
    const taskDir = posix(path.join(CFG.e2e_dir, id));
    for (const f of lockTargets(id)) {
      const k = posix(path.relative(ROOT, f));
      locks.files[k] = { sha256: sha256(f), task: k.startsWith(taskDir + '/') ? id : '_shared', at: now() };
    }
    locks.dirs = lockedDirs(locks);
    writeJSON(P.locks(), locks);
    const mode = t.mode || 'write';
    t.status = 'locked'; t.step = 'locked'; t.mode = null; t.red = null; t.updated = now();
    saveQueue(q);
    const n = Object.values(locks.files).filter((v) => v.task === id).length;
    log(id, `LOCKED (${mode}) ${n} task files (+shared) · api ${r.api} / ui ${r.ui}`);
    console.log(`LOCKED ${id}: ${n} files · api ${r.api} / ui ${r.ui}`);
  },

  unlock(a) {
    load(); acquire();
    const id = a.pos[0];
    const kind = a.flags.kind, reason = a.flags.reason;
    if (!id || !['dispute', 'gap', 'spec-change'].includes(kind) || typeof reason !== 'string') die('usage: specq unlock <id> --kind dispute|gap|spec-change --reason "..."');
    const q = getQueue();
    const t = getTask(q, id);
    if (kind === 'dispute') {
      if ((t.disputes || 0) >= CFG.max_disputes) die(`DISPUTE_CAP: ${t.disputes} disputes (max ${CFG.max_disputes}) → block task and ask user`);
      t.disputes = (t.disputes || 0) + 1;
    }
    const locks = readJSON(P.locks(), { files: {} });
    for (const [k, v] of Object.entries(locks.files)) if (v.task === id || v.task === '_shared') delete locks.files[k];
    locks.dirs = lockedDirs(locks).filter((d) => d !== posix(path.join(CFG.e2e_dir, id)) && d !== posix(CFG.support_dir));
    writeJSON(P.locks(), locks);
    t.mode = kind; t.step = 'unlocked'; t.red = null; t.updated = now();
    saveQueue(q);
    log(id, `UNLOCK (${kind}): ${reason}`);
    console.log(`UNLOCKED ${id} (${kind}). Next: specq set ${id} writing_e2e → specq step ${id} writer_dispatched → E2E Writer MODE=${kind} → specq lock ${id}`);
  },

  'verify-lock'() {
    load();
    const bad = verifyLocks();
    if (bad.length) { console.log(`LOCK_VIOLATION\n${bad.join('\n')}`); process.exit(1); }
    console.log('LOCK_OK');
  },

  run(a) {
    load(); touchLease();
    const target = a.pos[0] || die('usage: specq run <id|all> [--expect-red] [--grep "AC-001"]');
    const expectRed = !!a.flags['expect-red'];
    if (target !== 'all') getTask(getQueue(), target);
    const bad = verifyLocks();
    if (bad.length) { console.log(`LOCK_VIOLATION — locked files changed, restore them (git checkout) before running:\n${bad.join('\n')}`); process.exit(3); }
    const runsDir = target === 'all' ? path.join(ROOT, '.specq', 'runs') : path.join(P.task(target), 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const stamp = now().replace(/[:]/g, '');
    const logFile = path.join(runsDir, `${stamp}.log`);
    const jsonFile = path.join(runsDir, `${stamp}.json`);
    const pathArg = target === 'all' ? '' : ` ${posix(path.join(CFG.e2e_dir, target))}/`;
    const grepVal = typeof a.flags.grep === 'string' ? a.flags.grep.replace(/"/g, '') : null;
    const grep = grepVal ? ` --grep "${grepVal}"` : '';
    const cmd = `${CFG.test_cmd}${pathArg}${grep} --reporter=line,json`;
    const ts = treeState(); // fingerprint of the code being tested, taken before the run
    const redHash = expectRed && target !== 'all' ? e2eHash(target) : null;
    const fd = fs.openSync(logFile, 'w');
    const t0 = Date.now();
    const res = spawnSync(cmd, { cwd: ROOT, shell: true, stdio: ['ignore', fd, fd], env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile, FORCE_COLOR: '0', CI: process.env.CI || '1' } });
    fs.closeSync(fd);
    const relLog = rel(logFile);

    const record = (result) => {
      const q = getQueue(); // re-read: the run may have taken a while
      const entry = { result, fp: ts.fp, head: ts.head, at: now(), log: relLog, grep: grepVal };
      if (target === 'all') {
        const active = q.tasks.find((x) => ACTIVE.includes(x.status));
        if (active && !grepVal) active.last_run_all = entry;
      } else {
        const t = getTask(q, target);
        t.last_run = entry;
        if (result === 'red_ok' && !grepVal && t.status === 'writing_e2e') { t.red = { hash: redHash, at: entry.at }; t.step = 'red_ok'; }
      }
      saveQueue(q);
    };

    if (!fs.existsSync(jsonFile)) {
      const tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-40).join('\n');
      record('error');
      console.log(`RUN_ERROR (exit ${res.status}) no JSON report — config/compile problem. Tail:\n${stripAnsi(tail)}\nlog: ${relLog}`);
      process.exit(2);
    }
    const rep = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    const st = rep.stats || {};
    const passed = st.expected || 0, failed = st.unexpected || 0, flaky = st.flaky || 0, skipped = st.skipped || 0;
    const secs = ((st.duration || Date.now() - t0) / 1000).toFixed(1);
    const topErrors = (rep.errors || []).map((e) => stripAnsi(e.message || '').split('\n')[0]).filter(Boolean);
    console.log(`RUN ${target}${grep ? ' (grep)' : ''}: passed ${passed} | failed ${failed} | flaky ${flaky} | skipped ${skipped} | ${secs}s`);
    topErrors.slice(0, 5).forEach((e) => console.log(`ERROR ${e.slice(0, 300)}`));
    const fails = collectFailures(rep);
    const show = expectRed ? fails : fails.slice(0, 15);
    show.forEach((f) => console.log(`${f.status === 'flaky' ? 'FLAKY' : 'FAIL'} ${f.title} (${f.where}) — ${f.msg}`));
    if (!expectRed && fails.length > 15) console.log(`… ${fails.length - 15} more in log`);
    console.log(`log: ${relLog}`);
    if (expectRed) {
      collectPassed(rep).forEach((t) => console.log(`PASSED_BEFORE_DEV ${t}`));
      const ok = passed === 0 && failed > 0 && !topErrors.length && skipped === 0;
      record(ok ? 'red_ok' : 'red_not_ok');
      console.log(ok ? 'RED_OK — verify each failure reason above is "feature missing"' : 'RED_NOT_OK');
      process.exit(ok ? 0 : 1);
    }
    const green = failed === 0 && flaky === 0 && skipped === 0 && !topErrors.length && passed > 0;
    record(green ? 'green' : 'not_green');
    console.log(green ? 'GREEN' : 'NOT_GREEN');
    process.exit(green ? 0 : 1);
  },

  help() {
    console.log(`specq <cmd>
  init                              create .specq/ (config, queue)
  resume                            state summary + NEXT action (run at every start / after compaction)
  claim [--force] | release         queue lease (one session at a time)
  new <id> "<title>"                scaffold spec.md + brainstorm.md (draft)
  lint <id>                         validate spec (EARS, Gherkin, 50/50, contracts)
  add <id>                          enqueue (requires lint ok + status: approved)
  next                              "<id> <status>" to work on, or QUEUE_EMPTY (releases lease)
  list                              all tasks
  set <id> <status> [--note ".."]   transition (writing_e2e|dev|qa|done|blocked|queued)
  step <id> <checkpoint>            ${Object.keys(STEPS).join(' | ')}
  log <id> "<text>"                 append to task log (rulings, disputes)
  check <id>                        e2e traceability + ratio + forbidden patterns
  lock <id>                         hash e2e/<id>, e2e/_support, playwright.config → locked
  unlock <id> --kind dispute|gap|spec-change --reason ".."
  verify-lock                       detect modified/added/deleted locked files
  run <id|all> [--expect-red] [--grep "AC-001"]   compact test run, full log to file`);
  },
};

const [cmd, ...rest] = process.argv.slice(2);
await (cmds[cmd] || cmds.help)(args(rest));
