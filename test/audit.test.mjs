// The audit checks with no model: a dead path in an instruction file, and a .env file that git does not ignore.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { machine, repo, write, sh, dump, snapshot, SECRET } from './helpers.mjs';
import { openDb } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { encoded } from '../src/context.mjs';
import { auditFindings } from '../src/audit.mjs';

const run = () => { const r = scan({ ci: false }); assert.deepEqual(r.errors, []); return openDb(); };
const open = (db, where) => db.prepare(`select * from findings where closed_at is null and ${where}`).all();

test('AUDIT-1 a dead path in an instruction file gives a finding with the line number, and the finding closes when the path exists', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'docs/a.md': 'x\n', 'CLAUDE.md': '# Shop\n\nRead `docs/a.md` and `docs/gone.md`.\n\n```\ncat docs/fenced-gone.md `docs/fenced.md`\n```\nSee `./bin/tool:12`.\n' });
  write(path.join(dirs.claude, 'projects', encoded(p), 'memory', 'MEMORY.md'), '- `~/Projects/Shop/docs/old.md`\n');
  write(path.join(dirs.claude, 'CLAUDE.md'), 'Rules: `~/.claude/rules/gone.md` `./install.sh`\n');
  let db = run();
  const f = open(db, "category = 'instructions' and key like '%dead-paths%' order by key");
  assert.deepEqual(f.map((x) => [x.project, x.severity, x.title, x.evidence]), [
    [p, 'cleanup', 'Shop CLAUDE.md names 2 path(s) that are not on the disk', 'line 3: docs/gone.md\nline 8: ./bin/tool:12'],
    [p, 'cleanup', 'Shop MEMORY.md names 1 path(s) that are not on the disk', 'line 1: ~/Projects/Shop/docs/old.md'],
    ['global', 'cleanup', 'Global ~/.claude/CLAUDE.md names 1 path(s) that are not on the disk', 'line 1: ~/.claude/rules/gone.md'],
  ]);
  db.close();
  for (const f of ['docs/gone.md', 'bin/tool', 'docs/old.md']) write(path.join(p, f), 'x\n');
  write(path.join(dirs.claude, 'rules', 'gone.md'), 'x\n');
  db = run();
  assert.deepEqual(open(db, "key like '%dead-paths%'"), []);
  assert.equal(db.prepare("select count(*) n from findings where key like '%dead-paths%' and closed_at is not null").get().n, 3);
});

test('AUDIT-2 a path with a placeholder and a path below reference/ give no finding, and reference/ is not opened', () => {
  const dirs = machine();
  repo(dirs, 'reference', { 'CLAUDE.md': '`docs/none.md`\n' });
  repo(dirs, 'Shop', { 'docs/a.md': 'x\n', 'CLAUDE.md': '`docs/<id>.md` `docs/*.md` `docs/$X.md` `docs/….md` `docs/.../x.md` `reference/x.md` `~/Projects/reference/notes/x.md` `bin/control scan` `nofolder/x.md` `/runner` `/api/x`\n' });
  const db = run();
  assert.deepEqual(open(db, "key like '%dead-paths%'"), []);
  assert.ok(!dump(db).includes('reference'));
});

test('AUDIT-2b a path that git ignores, a name pattern, a credentials file and a path in a decision log give no finding; a path that git does not ignore does', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'docs/a.md': 'x\n', 'config/a.json': '{}\n', '.gitignore': 'config/local.json\ndata/\n',
    'CLAUDE.md': '`config/local.json` `config/data/` `docs/NN-short-name.md` `~/.claude/.credentials.json` `~/.git-credentials` `config/gone.json`\n',
    'docs/decisions.md': '1. The runner was in `docs/gone-runner/`.\n' });
  const db = run();
  assert.deepEqual(open(db, "key like '%dead-paths%'").map((x) => [x.project, x.title, x.evidence]), [[p, 'Shop CLAUDE.md names 1 path(s) that are not on the disk', 'line 1: config/gone.json']]);
});

test('AUDIT-3 a .env file that git does not ignore gives a blocking finding, and none after .gitignore names it; no line of it reaches the store', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop');
  write(path.join(p, '.env'), `TOKEN=${SECRET}\n`); write(path.join(p, 'api', '.env'), `KEY=${SECRET}\n`); write(path.join(p, 'café', '.env'), `KEY=${SECRET}\n`);
  // Not judged: a .env in node_modules, in a worktree folder, two folders below the root, or with another name.
  for (const f of ['node_modules/.env', '.worktrees/x/.env', 'api/deep/.env', '.env.example']) write(path.join(p, f), `${SECRET}\n`);
  let db = run();
  assert.deepEqual(open(db, "category = 'repo' and key like '%env-not-ignored%' order by key").map((x) => [x.severity, x.title]),
    [['blocking', 'Shop: git does not ignore .env'], ['blocking', 'Shop: git does not ignore api/.env'], ['blocking', 'Shop: git does not ignore café/.env']]);
  assert.ok(!dump(db).includes(SECRET), 'no line of a .env file is in the store');
  db.close();
  write(path.join(p, '.gitignore'), '.env\n');
  db = run();
  assert.deepEqual(open(db, "key like '%env-not-ignored%'"), []);
  db.close();
  // A .env that git tracks is not ignored, also when .gitignore names it.
  sh(p, 'git', 'add', '-f', '.env'); sh(p, 'git', 'commit', '-q', '-m', 'oops');
  db = run();
  assert.deepEqual(open(db, "key like '%env-not-ignored%'").map((x) => x.title), ['Shop: git does not ignore .env']);
  assert.ok(!dump(db).includes(SECRET));
  assert.ok(fs.existsSync(path.join(p, '.env')));
});

test('AUDIT-4 when git fails in a project, its open .env finding stays and the scan reports the error', () => {
  const dirs = machine();
  const p = repo(dirs, 'Shop'); write(path.join(p, '.env'), 'x\n');
  const db = run(); db.close();
  // A folder that is not a repository: git check-ignore fails there.
  const notRepo = path.join(dirs.root, 'Shop'); write(path.join(notRepo, '.env'), 'x\n');
  const db2 = openDb(); db2.prepare('update findings set key = ?, project = ? where key like ?').run(`${notRepo}|env-not-ignored:.env`, notRepo, '%env-not-ignored%');
  const errors = [];
  const f = auditFindings(db2, [notRepo], errors).filter((x) => x.key.includes('env-not-ignored'));
  assert.deepEqual([f.map((x) => [x.key, x.severity]), errors], [[[`${notRepo}|env-not-ignored:.env`, 'blocking']], ['audit: git check-ignore failed in Shop']]);
});

// The result file of the weekly audit session (docs/specs/phase-4-audit.md, section 6).
const result = (dirs, doc) => write(path.join(dirs.data, 'audit.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
const sessionOpen = (db) => open(db, "key like '%audit-session:%' order by key").map((x) => [x.project, x.severity, x.title, x.evidence]);
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
function shop() {
  const dirs = machine();
  const p = repo(dirs, 'Shop', { 'CLAUDE.md': 'a\nb\nc\n', '.claude/rules/style.md': 'x\ny\n', 'README.md': 'r\nr\nr\nr\nr\n' });
  write(path.join(dirs.claude, 'CLAUDE.md'), Array.from({ length: 40 }, (_, i) => `rule ${i + 1}`).join('\n') + '\n');
  return { dirs, p };
}

test('AUDIT-5 (criterion 1) a conflict between two known instruction files gives one finding with both files and both lines', () => {
  const { dirs, p } = shop();
  // The disk ignores letter case: a name in other letters is the same file.
  result(dirs, { at: ago(1), findings: [{ project: 'shop', kind: 'conflict', a: { file: path.join(p, 'claude.md'), line: 2 }, b: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 40 } },
    { project: 'Shop', kind: 'duplicate', a: { file: path.join(p, '.claude/rules/style.md'), line: 1 }, b: { file: path.join(p, 'CLAUDE.md'), line: 3 } },
    { project: 'global', kind: 'dead-reference', a: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 1 } },
    // The same conflict in the other order is no second finding.
    { project: 'Shop', kind: 'conflict', a: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 40 }, b: { file: path.join(p, 'CLAUDE.md'), line: 2 } }] });
  const db = run();
  assert.deepEqual(sessionOpen(db), [
    [p, 'cleanup', 'Shop CLAUDE.md has a rule that conflicts with ~/.claude/CLAUDE.md', 'CLAUDE.md line 2; ~/.claude/CLAUDE.md line 40'],
    [p, 'cleanup', 'Shop .claude/rules/style.md has a rule that is also in CLAUDE.md', '.claude/rules/style.md line 1; CLAUDE.md line 3'],
    ['global', 'cleanup', 'Global ~/.claude/CLAUDE.md has a rule that names a thing that is gone', '~/.claude/CLAUDE.md line 1'],
  ]);
  assert.equal(open(db, "key like '%audit-session:%'")[0].category, 'instructions');
  assert.deepEqual(JSON.parse(db.prepare("select value from meta where key = 'audit_session'").get().value).dropped, 0);
});

test('AUDIT-6 (criterion 2) a file that is not an instruction file, a line above the count, an unknown kind or an unknown project is dropped', () => {
  const { dirs, p } = shop();
  const A = { file: path.join(p, 'CLAUDE.md'), line: 1 }; const B = { file: path.join(dirs.claude, 'CLAUDE.md'), line: 1 };
  const bad = [
    { project: 'Shop', kind: 'conflict', a: { file: path.join(p, 'README.md'), line: 1 }, b: B }, // not an instruction file
    { project: 'Shop', kind: 'conflict', a: A, b: { file: path.join(p, 'CLAUDE.md'), line: 4 } }, // above the line count (3)
    { project: 'Shop', kind: 'conflict', a: A, b: { file: path.join(p, 'CLAUDE.md'), line: 0 } },
    { project: 'Shop', kind: 'conflict', a: A, b: { file: path.join(p, 'CLAUDE.md'), line: 1.5 } },
    { project: 'Shop', kind: 'conflict', a: A, b: { file: path.join(p, 'CLAUDE.md'), line: '2' } },
    { project: 'Shop', kind: 'conflict', a: { file: 'CLAUDE.md', line: 1 }, b: B }, // not an absolute path
    { project: 'Shop', kind: 'conflict', a: A }, // no b
    { project: 'Shop', kind: 'dead-reference', a: A, b: B }, // a dead reference has no b
    { project: 'Shop', kind: 'contradiction', a: A, b: B }, // unknown kind
    { project: 'Shop', kind: 'toString', a: A, b: B },
    { project: 'Other', kind: 'conflict', a: A, b: B }, // unknown project
    { project: 'global', kind: 'conflict', a: A, b: B }, // a file of Shop is not a global file
    null, 'x', 7,
  ];
  result(dirs, { at: ago(1), findings: bad });
  const db = run();
  assert.deepEqual(sessionOpen(db), []);
  assert.equal(JSON.parse(db.prepare("select value from meta where key = 'audit_session'").get().value).dropped, bad.length);
  db.close();
  // At most 50 places (a line or a pair of lines) for one project; the places of one pair of files are one finding.
  result(dirs, { at: ago(1), findings: Array.from({ length: 41 }, (_, i) => ({ project: 'Shop', kind: 'dead-reference', a: { file: B.file, line: i < 40 ? i + 1 : 1 } }))
    .concat([1, 2, 3].flatMap((x) => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((y) => ({ project: 'Shop', kind: 'conflict', a: { ...A, line: x }, b: { ...B, line: y } })))) });
  const db2 = run();
  assert.deepEqual(sessionOpen(db2).map((x) => x[3].split('\n').length), [10, 40]);
  assert.equal(JSON.parse(db2.prepare("select value from meta where key = 'audit_session'").get().value).dropped, 20);
});

test('AUDIT-12 the lines of one pair of files are one finding whose key has no line number; a pair in one file has its own title', () => {
  const { dirs, p } = shop();
  write(path.join(p, 'CLAUDE.md'), Array.from({ length: 20 }, (_, i) => `rule ${i + 1}`).join('\n') + '\n');
  const P = path.join(p, 'CLAUDE.md'); const G = path.join(dirs.claude, 'CLAUDE.md');
  const dup = (pairs) => pairs.map(([x, y]) => ({ project: 'Shop', kind: 'duplicate', a: { file: P, line: x }, b: { file: G, line: y } }));
  const self = (x, y) => ({ project: 'Shop', kind: 'duplicate', a: { file: P, line: x }, b: { file: P, line: y } });
  // Three duplicate lines over one pair of files; one pair again in the other order; two pairs in one file.
  result(dirs, { at: ago(1), findings: [...dup([[6, 3], [2, 9], [12, 30]]), { project: 'Shop', kind: 'duplicate', a: { file: G, line: 9 }, b: { file: P, line: 2 } }, self(14, 4), self(5, 15)] });
  let db = run();
  const rows = () => open(db, "key like '%audit-session:%' order by key").map((x) => ({ id: x.id, key: x.key, title: x.title, evidence: x.evidence }));
  const first = rows();
  assert.deepEqual(first.map(({ key, title, evidence }) => [key, title, evidence]), [
    [`${p}|audit-session:duplicate:CLAUDE.md:CLAUDE.md`, 'Shop CLAUDE.md has a rule that is two times in CLAUDE.md', 'CLAUDE.md lines 4 and 14\nCLAUDE.md lines 5 and 15'],
    [`${p}|audit-session:duplicate:CLAUDE.md:~/.claude/CLAUDE.md`, 'Shop CLAUDE.md has a rule that is also in ~/.claude/CLAUDE.md',
      'CLAUDE.md line 2; ~/.claude/CLAUDE.md line 9\nCLAUDE.md line 6; ~/.claude/CLAUDE.md line 3\nCLAUDE.md line 12; ~/.claude/CLAUDE.md line 30'],
  ]);
  assert.ok(first.every((f) => !/\d/.test(f.key.split('audit-session:')[1])), 'the key has no line number');
  db.close();
  // The same input with moved line numbers keeps the same findings, with the new lines in their evidence.
  result(dirs, { at: ago(0), findings: [...dup([[7, 4], [3, 10], [13, 31]]), self(15, 5), self(6, 16)] });
  db = run();
  const second = rows();
  assert.deepEqual(second.map((f) => f.id), first.map((f) => f.id));
  assert.equal(second[1].evidence, 'CLAUDE.md line 3; ~/.claude/CLAUDE.md line 10\nCLAUDE.md line 7; ~/.claude/CLAUDE.md line 4\nCLAUDE.md line 13; ~/.claude/CLAUDE.md line 31');
  assert.equal(db.prepare("select count(*) n from findings where key like '%audit-session:%' and closed_at is not null").get().n, 0);
});

test('AUDIT-7 (criterion 3) the secret in each field and in an unknown field is not in the store and not in the state of the page', async () => {
  const { dirs, p } = shop();
  const S = SECRET;
  const good = () => ({ project: 'Shop', kind: 'conflict', a: { file: path.join(p, 'CLAUDE.md'), line: 1 }, b: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 2 } });
  const planted = [
    { ...good(), project: S }, { ...good(), kind: S }, { ...good(), a: { file: S, line: 1 } }, { ...good(), a: { file: `/${S}`, line: 1 } },
    { ...good(), b: { ...good().b, line: S } }, { ...good(), a: { ...good().a, rule: S } }, { ...good(), text: S, summary: S, fix: S }, S,
    { ...good(), a: { line: 3, file: `${p}/${S}/../CLAUDE.md` } }, // a known file after resolve: kept, with the name of the scan
  ];
  result(dirs, { at: ago(1), findings: planted, note: S, [S]: S });
  const db = run();
  assert.deepEqual(sessionOpen(db).map((x) => x[3].split('\n').length), [2]); // one pair of files, two pairs of lines
  const { buildState } = await import('../src/view.mjs'); const { thresholds } = await import('../src/paths.mjs');
  assert.ok(!dump(db).includes(S), 'the store holds no field of the result file as text');
  assert.ok(!JSON.stringify(buildState(db, thresholds())).includes(S), 'the page holds no field of the result file as text');
  db.close();
  result(dirs, { at: `${ago(1)} ${S}`, findings: [good()] });
  const db2 = run();
  assert.ok(!dump(db2).includes(S));
});

test('AUDIT-8 (criterion 4) a next result file with no findings closes the open audit findings', () => {
  const { dirs, p } = shop();
  result(dirs, { at: ago(2), findings: [{ project: 'Shop', kind: 'dead-reference', a: { file: path.join(p, 'CLAUDE.md'), line: 3 } }] });
  let db = run();
  assert.equal(sessionOpen(db).length, 1); db.close();
  result(dirs, { at: ago(0), findings: [] });
  db = run();
  assert.deepEqual(sessionOpen(db), []);
  assert.equal(db.prepare("select count(*) n from findings where key like '%audit-session:%' and closed_at is not null").get().n, 1);
});

test('AUDIT-9 (criterion 5) a result file that is 10 days old gives "The audit did not run"; a new file closes it; no file gives no finding', () => {
  const { dirs } = shop();
  let db = run();
  assert.deepEqual(sessionOpen(db), []); db.close();
  result(dirs, { at: ago(10), findings: [] });
  db = run();
  assert.deepEqual(sessionOpen(db).map((x) => [x[0], x[1], x[2]]), [['global', 'cleanup', 'The audit did not run']]); db.close();
  result(dirs, { at: ago(8), findings: [] });
  db = run();
  assert.deepEqual(sessionOpen(db), []);
});

test('AUDIT-10 (criterion 6) a file that is not JSON or is above 1 MB gives no error of the scan and no finding of a rule; open findings stay', () => {
  const { dirs, p } = shop();
  const finding = (q) => ({ project: 'Shop', kind: 'dead-reference', a: { file: path.join(q, 'CLAUDE.md'), line: 3 } }); const one = finding(p);
  for (const bad of [() => '{not json', (q) => JSON.stringify({ at: ago(1), findings: [finding(q)], pad: 'x'.repeat(1 << 20) }), () => 'null', () => '[]',
    (q) => JSON.stringify({ at: 5, findings: [finding(q)] }), () => JSON.stringify({ at: ago(1), findings: 'x' })]) {
    const { dirs: d, p: q } = shop(); result(d, bad(q));
    const db = run(); // run() asserts that the scan has no error
    assert.deepEqual(sessionOpen(db), [], bad(q).slice(0, 20)); db.close();
  }
  // A finding that is open stays open while the file cannot be read.
  process.env.CONTROL_PROJECTS_DIR = dirs.projects; process.env.CONTROL_CLAUDE_DIR = dirs.claude; process.env.CONTROL_DATA_DIR = dirs.data;
  result(dirs, { at: ago(1), findings: [one] });
  let db = run(); assert.equal(sessionOpen(db).length, 1); db.close();
  result(dirs, '{not json');
  db = run(); assert.equal(sessionOpen(db).length, 1);
});

test('AUDIT-11 (criterion 7) the scan makes no model call and no network call for the audit, and changes neither the result file nor a project', () => {
  const { dirs, p } = shop();
  result(dirs, { at: ago(1), findings: [{ project: 'Shop', kind: 'dead-reference', a: { file: path.join(p, 'CLAUDE.md'), line: 1 } }] });
  const before = [snapshot(dirs.projects), snapshot(dirs.claude), fs.readFileSync(path.join(dirs.data, 'audit.json'), 'utf8'), fs.statSync(path.join(dirs.data, 'audit.json')).mtimeMs];
  const db = run();
  assert.equal(sessionOpen(db).length, 1);
  assert.deepEqual([snapshot(dirs.projects), snapshot(dirs.claude), fs.readFileSync(path.join(dirs.data, 'audit.json'), 'utf8'), fs.statSync(path.join(dirs.data, 'audit.json')).mtimeMs], before);
  // The code of the audit has no network module and starts no program but git.
  const src = fs.readFileSync(new URL('../src/audit.mjs', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['./context.mjs', './db.mjs', './git.mjs', './paths.mjs', 'node:child_process', 'node:fs', 'node:path']);
  assert.ok(!/fetch\(|https?:|claude -p|'claude'/.test(src));
  assert.deepEqual([...src.matchAll(/spawnSync\('([^']+)'/g)].map((m) => m[1]), ['git']);
});
