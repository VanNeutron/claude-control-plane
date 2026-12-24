// The files of Hermes and the growth of each instruction file (docs/specs/hermes-source.md, sections 6 and 11).
// Each file here is made for the test with invented text. No test reads a real folder of Hermes.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { machine, repo, write, snapshot, dump, SECRET } from './helpers.mjs';
import { openDb, insert } from '../src/db.mjs';
import { scan } from '../src/scan.mjs';
import { buildState } from '../src/view.mjs';
import { thresholds } from '../src/paths.mjs';
import { hermesLimits } from '../src/context.mjs';
import { instructionFiles } from '../src/audit.mjs';
import { plan, runAudit } from '../src/audit-run.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const lines = (n) => 'line\n'.repeat(n);
const turn = (on) => fs.writeFileSync(process.env.CONTROL_LOCAL_CONFIG, JSON.stringify({ neverOpen: ['reference'], hermes: on }));
const run = () => { const r = scan({ ci: false }); assert.deepEqual(r.errors, []); return openDb(); };
const open = (db, like) => plain(db.prepare('select project, severity, title, evidence from findings where closed_at is null and key like ? order by key').all(like));
const sizes = (db, project) => plain(db.prepare('select path, kind, lines, chars, char_limit from context_files where project = ? order by path').all(project));
// A machine with the switch on: `files` are paths below the folder of Hermes.
function setup(files = {}) {
  const dirs = machine(); turn(true); const root = process.env.CONTROL_HERMES_DIR; fs.mkdirSync(root, { recursive: true });
  for (const [f, text] of Object.entries(files)) write(path.join(root, f), text);
  return { dirs, root };
}
// Text of exactly n characters, with the secret in it.
const memory = (n) => SECRET + 'x'.repeat(n - SECRET.length);

test('HFILE-1 memory at 97% gives a finding with the numbers and none of its text; at 80% it gives none; the finding closes', () => {
  const { root } = setup({ 'memories/MEMORY.md': memory(2134), 'memories/USER.md': memory(1100) });
  let db = run();
  assert.deepEqual(open(db, '%hermes-memory:%'), [{ project: 'global', severity: 'cleanup', title: 'Hermes memory is 97% full: 2134 of 2200 characters', evidence: '~/.hermes/memories/MEMORY.md has 2134 characters; the limit of Hermes is 2200.' }]);
  assert.deepEqual(sizes(db, 'global'), [{ path: '~/.hermes/memories/MEMORY.md', kind: 'hermes_memory', lines: 1, chars: 2134, char_limit: 2200 }, { path: '~/.hermes/memories/USER.md', kind: 'hermes_user', lines: 1, chars: 1100, char_limit: 1375 }]);
  assert.ok(!dump(db).includes(SECRET)); assert.ok(!JSON.stringify(buildState(db, thresholds())).includes(SECRET)); db.close();
  // The limit is 90%, and the user profile has its own number. 1238 of 1375 is 90.04%, 1979 of 2200 is 89.95%.
  write(path.join(root, 'memories/MEMORY.md'), memory(1979)); write(path.join(root, 'memories/USER.md'), memory(1238));
  db = run(); assert.deepEqual(open(db, '%hermes-memory:%').map((f) => f.title), ['Hermes user profile is 90% full: 1238 of 1375 characters']); db.close();
  write(path.join(root, 'memories/MEMORY.md'), memory(1760)); write(path.join(root, 'memories/USER.md'), memory(1100));
  db = run(); assert.deepEqual(open(db, '%hermes-memory:%'), []); db.close();
});

test('HFILE-2 the characters are the ones that Hermes counts: entries with no space around them, each one time, and a sign of two units is one', () => {
  setup({ 'memories/MEMORY.md': '\ufeff one \r\n§\r\none\n§\n\n§\ntwo 🦓\n' });
  const db = run(); assert.equal(sizes(db, 'global')[0].chars, 'one\n§\ntwo Z'.length); db.close();
});

test('HFILE-3 the limits come from the config of each profile, and else from the defaults 2200 and 1375', () => {
  const none = [2200, 1375];
  for (const [text, want] of [
    ['', none], ['model: x\n', none], ['memory:\n  memory_enabled: true\n', none],
    ['memory:\n  memory_char_limit: 4000\n  user_char_limit: 2500\n', [4000, 2500]],
    ['a: 1\n"memory":   # note\n\n  # memory_char_limit: 1\n    memory_char_limit: 4_000   # note\n    user_char_limit: "2500"\nb: 2\n', [4000, 2500]],
    ['memory: { memory_char_limit: 4000, user_char_limit: 2500 }\n', [4000, 2500]],
    ['memory:\r\n  user_char_limit: 2500\r\n', [2200, 2500]],
    // Not the key of the section "memory": another section, a deeper level, the text of a prompt.
    ['other:\n  memory_char_limit: 1\nmemory:\n  nested:\n    memory_char_limit: 2\n  user_char_limit: 2500\n', [2200, 2500]],
    ['prompt: |\n  memory:\n    memory_char_limit: 3\n', none],
    ['memory:\n  memory_char_limit: many\n  user_char_limit: -4\n', none], ['memory: 5\n', none], ['\u0000{{{', none],
  ]) { const { root } = setup({ 'config.yaml': text }); assert.deepEqual(hermesLimits(root), want, text); }
  // In a scan: one profile sets its limit, the other does not. Nothing else of the config reaches the store.
  setup({ 'memories/MEMORY.md': memory(2134), 'config.yaml': `api_key: ${SECRET}\nmemory:\n  memory_char_limit: 9000\n  note: ${SECRET}\n`, 'profiles/builder/memories/MEMORY.md': memory(2134) });
  const db = run(); assert.deepEqual(open(db, '%hermes-memory:%').map((f) => f.title), ['Hermes memory of the profile builder is 97% full: 2134 of 2200 characters']);
  assert.deepEqual(sizes(db, 'global').map((f) => f.char_limit), [9000, 2200]); assert.ok(!dump(db).includes(SECRET)); db.close();
});

// The history of one file, as earlier scans wrote it: [days ago, lines].
const history = (project, file, rows) => { const db = openDb(); for (const [d, n] of rows) insert(db, 'context_history', { day: day(d), project, path: file, lines: n, bytes: 1 }); db.close(); };

test('HFILE-4 a decision log that grows from 286 to 320 lines in 7 days gives one finding; 10 lines, less than 7 days, and 25 lines or 10% exactly give none', () => {
  const cases = [
    ['34 lines more', 320, [[7, 286], [3, 300]], 1], ['10 lines more', 296, [[7, 286]], 0], ['six days of history', 320, [[6, 286], [1, 290]], 0], ['no history', 320, [], 0],
    ['25 lines exactly', 125, [[7, 100]], 0], ['26 lines', 126, [[7, 100]], 1], ['10% exactly', 330, [[7, 300]], 0], ['more than 25 lines, less than 10%', 1030, [[7, 1000]], 0],
    ['it became shorter', 100, [[7, 286]], 0], ['the Mac was off on day 7', 320, [[9, 286]], 1], ['the last look is a month old', 320, [[30, 100]], 0],
  ];
  for (const [what, now, rows, want] of cases) {
    const dirs = machine(); const p = repo(dirs, 'Shop', { 'docs/decisions.md': lines(now) }); history(p, 'docs/decisions.md', rows);
    const db = run(); const f = open(db, '%growth:%'); assert.equal(f.length, want, what);
    if (what === '34 lines more') assert.deepEqual(f, [{ project: p, severity: 'cleanup', title: `Shop docs/decisions.md grew by 34 lines since ${day(7)}`, evidence: `286 lines on ${day(7)}, 320 lines now (12% more). The limit is 25 lines and 10% in 7 days.` }]);
    assert.deepEqual(sizes(db, p).map((r) => r.path), ['docs/decisions.md'], 'the disk does not see the case of a letter: one file is one row'); db.close();
  }
});

test('HFILE-5 the growth rule reads each instruction file, of Claude Code with the switch off, and of Hermes with it on; the page has the same number', () => {
  const dirs = machine(); const p = repo(dirs, 'Shop', { 'CLAUDE.md': lines(130), 'AGENTS.md': lines(130), 'docs/HANDOVER.md': lines(130) }); const root = process.env.CONTROL_HERMES_DIR;
  write(path.join(dirs.claude, 'rules', 'a.md'), lines(130)); write(path.join(root, 'SOUL.md'), lines(130)); write(path.join(root, 'memories', 'MEMORY.md'), lines(130));
  for (const f of ['CLAUDE.md', 'AGENTS.md', 'docs/HANDOVER.md']) history(p, f, [[7, 100]]);
  for (const f of ['~/.claude/rules/', '~/.hermes/SOUL.md', '~/.hermes/memories/MEMORY.md']) history('global', f, [[7, 100]]);
  const grown = (db) => open(db, '%growth:%').map((f) => f.title.replace(/ grew.*/, '')).sort();
  let db = run(); assert.deepEqual(grown(db), ['Global ~/.claude/rules/', 'Shop CLAUDE.md']); db.close();
  turn(true); db = run(); assert.deepEqual(grown(db), ['Global ~/.claude/rules/', 'Global ~/.hermes/SOUL.md', 'Shop AGENTS.md', 'Shop CLAUDE.md', 'Shop docs/HANDOVER.md'], 'the memory has its own limit');
  const st = buildState(db, thresholds()); assert.deepEqual(st.projects[0].contextFiles.map((f) => [f.path, f.weekGrowth]), [['AGENTS.md', 30], ['CLAUDE.md', 30], ['docs/HANDOVER.md', 30]]);
  const m = st.globalFiles.find((f) => f.kind === 'hermes_memory'); assert.deepEqual([m.limit, m.charLimit, m.chars, m.over], [null, 2200, 649, false]); db.close();
});

test('HFILE-6 the skills that the user or Hermes wrote count; a bundled one, one of the hub, an archived one and a file inside a skill do not', () => {
  const skill = (name) => `---\nname: ${name}\n---\ntext\n`;
  const { dirs, root } = setup({ 'skills/.bundled_manifest': 'pdf:abc\nshown-name:def\nold-form\n', 'skills/.hub/lock.json': JSON.stringify({ installed: { hubbed: { install_path: 'tools/other-folder' } } }), 'skills/.curator_suppressed': '# note\npruned\n',
    'skills/office/pdf/SKILL.md': skill('pdf'), 'skills/folder/SKILL.md': skill('"shown-name"'), 'skills/old-form/SKILL.md': skill('old-form'), 'skills/pruned/SKILL.md': skill('pruned'), 'skills/hubbed/SKILL.md': skill('hubbed'), 'skills/tools/other-folder/SKILL.md': skill('x'),
    'skills/.archive/gone/SKILL.md': skill('gone'), 'skills/tools/mine/SKILL.md': skill('mine'), 'skills/tools/mine/references/SKILL.md': skill('part'), 'skills/tools/mine/references/a.md': 'x\n', 'skills/bare/SKILL.md': 'no header\n' });
  const outside = path.join(dirs.root, 'outside'); write(path.join(outside, 'software-factory', 'SKILL.md'), skill('software-factory')); fs.symlinkSync(outside, path.join(outside, 'loop'));
  repo(dirs, 'reference', { 'x/SKILL.md': skill('closed') });
  write(path.join(root, 'config.yaml'), `skills:\n  external_dirs:\n    - "${outside}"  # shared\n    - ${path.join(dirs.projects, 'reference')}\n    - ${path.join(dirs.root, 'nothing')}\n`);
  write(path.join(root, 'profiles', 'builder', 'config.yaml'), `skills:\n  external_dirs: [${outside}, ../../skills]\n`); // the same folders: no second row
  const db = run(); assert.deepEqual(sizes(db, 'global').filter((f) => f.kind === 'skill').map((f) => f.path), [path.join(outside, 'software-factory', 'SKILL.md'), '~/.hermes/skills/bare/SKILL.md', '~/.hermes/skills/tools/mine/SKILL.md'].sort()); db.close();
});

test('HFILE-7 with the switch off no file of Hermes is opened, and its rows and their history go', () => {
  const { dirs, root } = setup({ 'SOUL.md': lines(3), 'memories/MEMORY.md': 'x\n', 'config.yaml': 'memory:\n', 'skills/mine/SKILL.md': 'x\n' }); const p = repo(dirs, 'Shop', { 'AGENTS.md': 'x\n', 'CLAUDE.md': 'x\n' });
  let db = run(); assert.equal(sizes(db, 'global').length, 3); assert.deepEqual(sizes(db, p).map((f) => f.path), ['AGENTS.md', 'CLAUDE.md']); db.close();
  const touched = []; const spies = ['openSync', 'readFileSync', 'readdirSync', 'existsSync', 'statSync'].map((n) => { const real = fs[n]; return mock.method(fs, n, function spy(f, ...a) { if (String(f).startsWith(root)) touched.push(`${n} ${f}`); return real.call(this, f, ...a); }); });
  try { turn(false); db = run(); } finally { for (const s of spies) s.mock.restore(); }
  assert.deepEqual(touched, []); assert.deepEqual([sizes(db, 'global'), sizes(db, p).map((f) => f.path)], [[], ['CLAUDE.md']]);
  assert.deepEqual(plain(db.prepare('select path from context_history').all()), [{ path: 'CLAUDE.md' }]); db.close();
});

test('HFILE-8 a broken folder is no error, and the scan writes nothing to Hermes', () => {
  const { dirs, root } = setup({ 'config.yaml': 'memory: [', 'skills/.hub/lock.json': '{half', 'skills/a/SKILL.md': '' }); fs.mkdirSync(path.join(root, 'SOUL.md')); fs.mkdirSync(path.join(root, 'memories', 'MEMORY.md'), { recursive: true });
  fs.symlinkSync(path.join(root, 'nothing'), path.join(root, 'AGENTS.md')); const p = repo(dirs, 'Shop', { 'CLAUDE.md': 'x\n' }); fs.symlinkSync('CLAUDE.md', path.join(p, 'AGENTS.md'));
  // An AGENTS.md that is a pipe, or that leads into a folder of "neverOpen", is not opened: not to count it and not for a dead path.
  repo(dirs, 'reference', { 'x.md': `\`~/.hermes/${SECRET}\`\n` }); const linked = repo(dirs, 'Linked'); fs.symlinkSync(path.join(dirs.projects, 'reference', 'x.md'), path.join(linked, 'AGENTS.md')); execFileSync('/usr/bin/mkfifo', [path.join(repo(dirs, 'Pipe'), 'AGENTS.md')]);
  const before = snapshot(root); const db = run(); assert.ok(!dump(db).includes(SECRET)); assert.deepEqual(sizes(db, linked), []); assert.deepEqual(sizes(db, 'global'), []); assert.deepEqual(snapshot(root), before);
  assert.deepEqual(sizes(db, p).map((f) => f.path), ['CLAUDE.md'], 'a link to CLAUDE.md is the same file'); db.close();
});

// A machine where each road leads to the memory: an import in CLAUDE.md, links, and a memory folder that is itself a link.
function roads() {
  const { dirs, root } = setup({ 'SOUL.md': 'soul\n', 'AGENTS.md': 'agents\n', 'memories/MEMORY.md': `${SECRET} \`~/.hermes/${SECRET}\`\n`, 'memories/USER.md': `${SECRET}\n`, 'config.yaml': `key: ${SECRET}\n`, 'notes.md': `${SECRET}\n`,
    'skills/software-factory/SKILL.md': 'factory\n', 'skills/software-factory/references/more.md': `${SECRET}\n`, 'skills/mine/SKILL.md': `${SECRET}\n` });
  const moved = path.join(dirs.root, 'moved'); write(path.join(moved, 'USER.md'), `${SECRET} \`~/.hermes/${SECRET}\`\n`); fs.mkdirSync(path.join(root, 'profiles', 'builder'), { recursive: true }); fs.symlinkSync(moved, path.join(root, 'profiles', 'builder', 'memories'));
  fs.symlinkSync(path.join(root, 'memories', 'MEMORY.md'), path.join(root, 'profiles', 'builder', 'SOUL.md'));
  const p = repo(dirs, 'Shop', { 'CLAUDE.md': `one\n@${root}/memories/MEMORY.md\n@${moved}/USER.md\n`, 'docs/HANDOVER.md': `${SECRET}\n` }); fs.symlinkSync(path.join(root, 'memories', 'USER.md'), path.join(p, 'AGENTS.md'));
  const other = repo(dirs, 'Other', { 'AGENTS.md': 'other agents\n' });
  write(path.join(dirs.claude, 'CLAUDE.md'), `global\n@${root}/memories/USER.md\n`);
  return { dirs, root, p, other };
}

test('HFILE-9 the audit gets AGENTS.md, SOUL.md and the factory skill, and never the memory or the user profile, on no road', async () => {
  const { dirs, root, p, other } = roads(); const real = (...f) => fs.realpathSync(path.join(...f));
  const globals = [real(dirs.claude, 'CLAUDE.md'), real(root, 'SOUL.md'), real(root, 'AGENTS.md'), real(root, 'skills/software-factory/SKILL.md')].sort();
  assert.deepEqual(plan('global').files.sort(), globals);
  assert.deepEqual(plan(p).files.sort(), [...globals, real(p, 'CLAUDE.md')].sort()); assert.deepEqual(plan(other).own, [real(other, 'AGENTS.md')]);
  for (const t of ['global', p, other]) for (const f of instructionFiles(t)) assert.ok(!fs.readFileSync(f, 'utf8').includes(SECRET), `${t}: ${f}`);
  // What the command really gets: the prompt and each file in the folder of the copies. The fake command keeps a copy of both.
  const fake = path.join(dirs.root, 'fake'); fs.mkdirSync(fake);
  write(path.join(fake, 'claude'), `#!/bin/sh\ncat > "${fake}/prompt"\nprev=""\nfor a in "$@"; do [ "$prev" = --add-dir ] && cp -R "$a" "${fake}/got"; prev="$a"; done\ncat "${fake}/out"\n`);
  write(path.join(fake, 'out'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"findings": []}', usage: {} }));
  fs.chmodSync(path.join(fake, 'claude'), 0o755); process.env.CONTROL_CLAUDE_BIN = path.join(fake, 'claude');
  for (const t of ['global', p]) {
    fs.rmSync(path.join(fake, 'got'), { recursive: true, force: true }); const db = openDb(); assert.equal((await runAudit(db, t)).result, 'ok'); db.close();
    const got = fs.readdirSync(path.join(fake, 'got'), { recursive: true }).map(String).filter((f) => f.endsWith('.md')); assert.deepEqual(got.map((f) => path.basename(f)).sort(), ['AGENTS.md', 'CLAUDE.md', 'SKILL.md', 'SOUL.md']);
    for (const f of got) assert.ok(!fs.readFileSync(path.join(fake, 'got', f), 'utf8').includes(SECRET), f);
    const prompt = fs.readFileSync(path.join(fake, 'prompt'), 'utf8'); assert.ok(!prompt.includes(SECRET)); const list = prompt.split('\n').filter((l) => l.startsWith('- /'));
    assert.ok(!list.some((l) => /MEMORY\.md|USER\.md|config\.yaml/.test(l)), list.join('\n')); assert.ok(prompt.includes(`\`${path.join(root, 'memories')}\``), 'the prompt forbids the folder');
  }
  // The checks with no model read the same list: no path from the memory reaches the store.
  const db = run(); assert.ok(!dump(db).includes(SECRET)); db.close();
  // With the switch off, the audit gets no file of Hermes, and an import still does not lead to the memory.
  turn(false); assert.deepEqual(plan('global').files, [real(dirs.claude, 'CLAUDE.md')]); assert.deepEqual(plan(p).files.sort(), [real(dirs.claude, 'CLAUDE.md'), real(p, 'CLAUDE.md')].sort()); assert.equal(plan(other), null);
});

test('HFILE-10 a dead path and a finding of the audit in SOUL.md are named by their file below ~/.hermes', () => {
  const { dirs, root } = setup({ 'SOUL.md': 'a\nsee `~/.hermes/gone.md` and `~/.hermes/SOUL.md`\n' }); write(path.join(dirs.claude, 'CLAUDE.md'), 'rule\n');
  write(path.join(dirs.data, 'audit.json'), JSON.stringify({ at: new Date().toISOString(), findings: [{ project: 'global', kind: 'conflict', a: { file: path.join(root, 'SOUL.md'), line: 1 }, b: { file: path.join(dirs.claude, 'CLAUDE.md'), line: 1 } }] }));
  const db = run(); assert.deepEqual(open(db, '%dead-paths:%').map((f) => [f.title, f.evidence]), [['Global ~/.hermes/SOUL.md names 1 path(s) that are not on the disk', 'line 2: ~/.hermes/gone.md']]);
  assert.deepEqual(open(db, '%audit-session:%').map((f) => f.title), ['Global ~/.hermes/SOUL.md has a rule that conflicts with ~/.claude/CLAUDE.md']); db.close();
});

test('HFILE-11 a store of an older version gets the two new columns and keeps its rows', () => {
  const { dirs } = setup({ 'memories/MEMORY.md': 'x\n' }); const file = path.join(dirs.data, 'control.db');
  const old = new DatabaseSync(file); old.exec("create table context_files (project text, path text, kind text, lines int, bytes int, primary key (project, path)); insert into context_files values ('global', '~/.claude/CLAUDE.md', 'claude_md', 5, 9)"); old.close();
  let db = openDb(); assert.deepEqual(sizes(db, 'global'), [{ path: '~/.claude/CLAUDE.md', kind: 'claude_md', lines: 5, chars: null, char_limit: null }]); db.close();
  db = run(); assert.deepEqual(sizes(db, 'global').map((f) => [f.path, f.chars, f.char_limit]), [['~/.hermes/memories/MEMORY.md', 1, 2200]]); db.close();
});

test('HFILE-12 HANDOFF.md is a handover file as HANDOVER.md is: at the root and in docs/, in any letter case, one row for each file and one for a link; the growth rule reads it', () => {
  const { dirs } = setup(); const rows = (db, p) => sizes(db, p).map((f) => [f.path, f.kind, f.lines]);
  const both = repo(dirs, 'Both', { 'HANDOFF.md': lines(130), 'HANDOVER.md': lines(4), 'docs/HANDOFF.md': lines(5), 'docs/HANDOVER.md': lines(6), 'HANDOFF-old.md': 'x\n', 'my-handoff.md': 'x\n', 'other/HANDOFF.md': 'x\n' });
  const cased = repo(dirs, 'Cased', { 'Handoff.md': lines(2), 'docs/handoff.MD': lines(3) });
  // A link in each direction, and one from the root into docs/: one row, with the name HANDOVER.md, as before HANDOFF.md counted.
  const there = repo(dirs, 'There', { 'HANDOVER.md': lines(7) }); fs.symlinkSync('HANDOVER.md', path.join(there, 'HANDOFF.md'));
  const back = repo(dirs, 'Back', { 'HANDOFF.md': lines(8) }); fs.symlinkSync('HANDOFF.md', path.join(back, 'HANDOVER.md'));
  const deep = repo(dirs, 'Deep', { 'docs/HANDOVER.md': lines(9) }); fs.symlinkSync('docs/HANDOVER.md', path.join(deep, 'HANDOFF.md'));
  history(both, 'HANDOFF.md', [[7, 100]]);
  let db = run();
  assert.deepEqual(rows(db, both), [['HANDOFF.md', 'handover', 130], ['HANDOVER.md', 'handover', 4], ['docs/HANDOFF.md', 'handover', 5], ['docs/HANDOVER.md', 'handover', 6]]);
  assert.deepEqual(rows(db, cased), [['Handoff.md', 'handover', 2], ['docs/handoff.MD', 'handover', 3]]);
  assert.deepEqual([there, back, deep].map((p) => rows(db, p)), [[['HANDOVER.md', 'handover', 7]], [['HANDOVER.md', 'handover', 8]], [['docs/HANDOVER.md', 'handover', 9]]]);
  assert.deepEqual(open(db, '%growth:%').map((f) => f.title), [`Both HANDOFF.md grew by 30 lines since ${day(7)}`]); db.close();
  turn(false); db = run(); assert.deepEqual([both, cased, there, back, deep].map((p) => rows(db, p)), [[], [], [], [], []]); db.close();
});
