#!/usr/bin/env node
/*
 * skill-doctor — Skill 体检
 * Scans installed agent skills (Claude Code / Codex / Cursor) and reports:
 *   1. Trigger quality of each description (will it ever fire?)
 *   2. Skill-listing budget usage + eviction risk
 *   3. Security red flags in SKILL.md and bundled scripts
 *   4. Cross-tool compatibility notes
 *
 * Zero dependencies. Read-only by default: --fix prints suggested rewrites
 * as diffs; files are written only with --fix --apply.
 *
 * Budget model (Claude Code, verified against official docs 2026-12-08,
 * https://code.claude.com/docs/en/skills "Skill descriptions are cut short"):
 *   - The skill listing (names + descriptions) has a budget that scales at
 *     1% of the model's context window (skillListingBudgetFraction, default 0.01).
 *   - Each entry's description + when_to_use is truncated at 1,536 characters
 *     (skillListingMaxDescChars, default 1536).
 *   - On overflow, descriptions are dropped starting with the least-invoked
 *     skills. Names always stay.
 * Token estimation here is approximate (Latin ~4 chars/token, CJK ~1 char/token)
 * and every parameter is configurable via CLI flags.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

// ---------------------------------------------------------------- config
const DEFAULTS = {
  contextTokens: 200000,     // model context window
  budgetFraction: 0.01,      // skillListingBudgetFraction default
  maxDescChars: 1536,        // skillListingMaxDescChars default
  specDescChars: 1024,       // Agent Skills spec description cap (upload paths)
  charsPerToken: 4,          // Latin-script estimate
  cjkTokensPerChar: 1,       // CJK estimate
};

// Frontmatter fields Claude Code recognizes (official docs table, 2026-12-04).
const CLAUDE_FIELDS = [
  'name', 'description', 'when_to_use', 'argument-hint', 'arguments',
  'disable-model-invocation', 'user-invocable', 'allowed-tools',
  'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background',
  'hooks', 'paths', 'shell', 'metadata', 'license', 'compatibility',
];
// Agent Skills spec fields (portable across tools).
const SPEC_FIELDS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];

// ---------------------------------------------------------------- i18n
const L = {
  zh: {
    title: 'Skill 体检报告',
    scanned: (n, d) => `扫描 ${n} 个 skill（${d} 个目录）`,
    score: '总分',
    budget: '列表预算（Claude Code 模型）',
    budgetLine: (used, total, pct) => `预计占用 ${used} / ${total} tokens（${pct}%）`,
    overflow: (n, names) => `超预算：约 ${n} 个 skill 的 description 会被静默丢弃（实际按最少使用顺序丢弃；以下为占用最大的候选）：${names}`,
    fits: '预算内，description 不会被丢弃',
    biggest: '占用最大的条目',
    security: '安全红旗',
    noSecurity: '未发现安全红旗',
    perSkill: '逐个 skill',
    fixes: '修复建议',
    compat: '跨工具兼容',
    none: '无',
    truncated: (n, cap) => `description+when_to_use 共 ${n} 字符，超过 ${cap} 上限，尾部会被截断`,
  },
  en: {
    title: 'Skill Doctor Report',
    scanned: (n, d) => `Scanned ${n} skills (${d} directories)`,
    score: 'Overall score',
    budget: 'Listing budget (Claude Code model)',
    budgetLine: (used, total, pct) => `Estimated usage ${used} / ${total} tokens (${pct}%)`,
    overflow: (n, names) => `Over budget: ~${n} skill description(s) will be silently dropped (actual eviction is least-invoked first; largest contributors listed): ${names}`,
    fits: 'Within budget; no descriptions dropped',
    biggest: 'Largest entries',
    security: 'Security red flags',
    noSecurity: 'No security red flags found',
    perSkill: 'Per-skill results',
    fixes: 'Fix suggestions',
    compat: 'Cross-tool compatibility',
    none: 'none',
    truncated: (n, cap) => `description+when_to_use is ${n} chars, over the ${cap} cap; the tail is truncated`,
  },
};

// ---------------------------------------------------------------- helpers
function isCJK(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
         (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af);
}
function estTokens(text, cfg) {
  let cjk = 0, other = 0;
  for (const ch of text) (isCJK(ch) ? cjk++ : other++);
  return Math.ceil(other / cfg.charsPerToken + cjk * cfg.cjkTokensPerChar);
}
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
      dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[m][n];
}

// Minimal YAML-subset parser for skill frontmatter: key: value, quoted
// strings, block scalars (| >), inline lists, dash lists, one nested level.
function parseFrontmatter(raw) {
  const result = { fields: {}, errors: [], present: false, firstLineOk: false };
  const lines = raw.split(/\r?\n/);
  if (lines[0].trim() !== '---') {
    result.errors.push('frontmatter-not-first-line');
    return result;
  }
  result.firstLineOk = true;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') { end = i; break; }
  }
  if (end === -1) { result.errors.push('frontmatter-unclosed'); return result; }
  result.present = true;
  result.bodyStart = end + 1;

  const fm = lines.slice(1, end);
  let i = 0;
  while (i < fm.length) {
    const line = fm[i];
    if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }
    const m = line.match(/^([A-Za-z0-9_-]+):\s?(.*)$/);
    if (!m) { result.errors.push(`unparseable-line: ${line.trim().slice(0, 60)}`); i++; continue; }
    const key = m[1];
    let val = m[2].trim();
    // Block scalar
    if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '|+' || val === '>+') {
      const buf = [];
      i++;
      while (i < fm.length && (/^\s+/.test(fm[i]) || fm[i].trim() === '')) {
        buf.push(fm[i].replace(/^\s{1,4}/, '')); i++;
      }
      result.fields[key] = buf.join(val.startsWith('>') ? ' ' : '\n').trim();
      continue;
    }
    // Nested map / dash list (value empty, following lines indented)
    if (val === '') {
      const buf = [];
      i++;
      while (i < fm.length && (/^\s+/.test(fm[i]) || fm[i].trim() === '')) {
        if (fm[i].trim()) buf.push(fm[i].trim());
        i++;
      }
      result.fields[key] = buf.length ? buf.join('\n') : '';
      continue;
    }
    // Unquoted value containing ": " is a classic silent YAML failure.
    if (!/^["']/.test(val) && /:\s/.test(val)) {
      result.errors.push(`unquoted-colon-in-${key}`);
    }
    // Continuation lines (indented, not a new key)
    const parts = [val];
    i++;
    while (i < fm.length && /^\s{2,}\S/.test(fm[i]) && !/^\s+-\s/.test(fm[i])) {
      parts.push(fm[i].trim()); i++;
    }
    val = parts.join(' ');
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result.fields[key] = val;
  }
  return result;
}

// ---------------------------------------------------------------- discovery
function defaultDirs() {
  const home = os.homedir();
  const cwd = process.cwd();
  const candidates = [
    { dir: path.join(home, '.claude', 'skills'), tool: 'claude-code' },
    { dir: path.join(cwd, '.claude', 'skills'), tool: 'claude-code' },
    { dir: path.join(home, '.agents', 'skills'), tool: 'codex' },
    { dir: path.join(cwd, '.agents', 'skills'), tool: 'codex' },
    { dir: path.join(home, '.codex', 'skills'), tool: 'codex' },
    { dir: path.join(home, '.cursor', 'skills'), tool: 'cursor' },
    { dir: path.join(cwd, '.cursor', 'skills'), tool: 'cursor' },
  ];
  const seen = new Set();
  return candidates.filter(c => {
    if (seen.has(c.dir)) return false;
    seen.add(c.dir);
    try { return fs.statSync(c.dir).isDirectory(); } catch { return false; }
  });
}

function collectSkills(targets) {
  const skills = [];
  const dirsScanned = new Set();
  const addSkillDir = (dir, tool) => {
    const md = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(md)) return;
    skills.push({ dir, mdPath: md, folder: path.basename(dir), tool });
  };
  for (const t of targets) {
    const abs = path.resolve(t.dir || t);
    const tool = t.tool || 'custom';
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (stat.isFile() && path.basename(abs) === 'SKILL.md') {
      skills.push({ dir: path.dirname(abs), mdPath: abs, folder: path.basename(path.dirname(abs)), tool });
      dirsScanned.add(path.dirname(abs));
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (fs.existsSync(path.join(abs, 'SKILL.md'))) { addSkillDir(abs, tool); dirsScanned.add(abs); continue; }
    dirsScanned.add(abs);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const sub = path.join(abs, entry.name);
      try {
        if (entry.isDirectory() || entry.isSymbolicLink()) addSkillDir(sub, tool);
      } catch { /* unreadable entry: skip */ }
    }
  }
  // Dedupe by real path (same skill linked from several tool dirs).
  const byReal = new Map();
  for (const s of skills) {
    let real = s.mdPath;
    try { real = fs.realpathSync(s.mdPath); } catch { /* keep */ }
    if (byReal.has(real)) byReal.get(real).tools.add(s.tool);
    else { s.tools = new Set([s.tool]); byReal.set(real, s); }
  }
  return { skills: [...byReal.values()], dirCount: dirsScanned.size };
}

// ---------------------------------------------------------------- scoring
const TRIGGER_PATTERNS = [
  /\buse (this )?(when|for|whenever)\b/i, /\bwhen (the )?user\b/i,
  /\btrigger(s|ed)? (when|on)\b/i, /\bif the user (asks|wants|mentions)\b/i,
  /当[^。；]{1,30}时/, /适用于/, /使用场景/, /触发/, /用户(说|问|提到|要求|需要)/,
  /在[^。；]{1,20}(时|场景)/, /用于/,
];
const NEGATIVE_PATTERNS = [
  /\bdo not use\b/i, /\bdon'?t use\b/i, /\bnot for\b/i, /\bnever use\b/i,
  /\bskip (this )?when\b/i, /不要(用|使用)/, /不适用于/, /别用/, /勿用/, /不(要)?在[^。；]{1,20}时用/,
];
const VAGUE_PATTERNS = [
  /\bvarious (tasks|things)\b/i, /\bhelps? with (tasks|things|stuff)\b/i,
  /\bgeneral[- ]purpose\b/i, /\ball kinds of\b/i,
  /各种(任务|事情|需求)/, /处理各种/, /万能/, /通用(工具|助手)/,
];
const FIRST_PERSON = [/^\s*I (can|will|help)\b/i, /我(可以|能)帮/];

function scoreDescription(desc, whenToUse, cfg) {
  const issues = [];
  const text = [desc || '', whenToUse || ''].filter(Boolean).join(' ');
  if (!desc) {
    return { score: 0, issues: [{ level: 'red', code: 'no-description',
      msg: 'no description — model cannot match this skill; it will only fire by name / 没有 description，模型无法匹配，只能靠名字手动调用' }] };
  }
  let score = 0;
  const len = text.length;
  // CJK characters carry roughly twice the signal per char; weight them so
  // concise Chinese descriptions are not penalized as "too short".
  const effLen = [...text].reduce((s, ch) => s + (isCJK(ch) ? 2 : 1), 0);
  // Length: enough signal, not bloated.
  if (effLen >= 100 && effLen <= 700) score += 25;
  else if (effLen >= 50 && effLen < 100) { score += 15; issues.push({ level: 'yellow', code: 'desc-short', msg: `description only ${len} chars — thin matching signal / description 仅 ${len} 字符，匹配信号弱` }); }
  else if (effLen < 50) { score += 5; issues.push({ level: 'red', code: 'desc-too-short', msg: `description only ${len} chars — almost no matching signal / description 仅 ${len} 字符，几乎没有匹配信号` }); }
  else if (len <= cfg.specDescChars) score += 18;
  else { score += 10; issues.push({ level: 'yellow', code: 'desc-long', msg: `description+when_to_use ${len} chars — over the ${cfg.specDescChars}-char Agent Skills spec cap, eats listing budget / 共 ${len} 字符，超过规范上限 ${cfg.specDescChars}，且占用列表预算` }); }
  if (len > cfg.maxDescChars) issues.push({ level: 'red', code: 'desc-truncated', msg: `description+when_to_use ${len} chars — tail truncated at ${cfg.maxDescChars} in the listing / 共 ${len} 字符，列表中 ${cfg.maxDescChars} 字符后被截断` });

  // Trigger scenarios.
  if (TRIGGER_PATTERNS.some(p => p.test(text))) score += 35;
  else issues.push({ level: 'red', code: 'no-trigger-scenario', msg: 'no trigger scenario ("Use when…" / 「当…时」) — the #1 reason skills never fire / 没有触发场景（Use when…／当…时），这是 skill 不触发的首要原因' });

  // Example user phrasings (quoted).
  if (/["“「][^"”」]{2,60}["”」]/.test(text)) score += 15;
  else issues.push({ level: 'yellow', code: 'no-example-phrasing', msg: 'no example user phrasing in quotes — quoted trigger phrases raise match rate / 没有带引号的用户原话示例，加上能明显提高匹配率' });

  // Negative boundaries.
  if (NEGATIVE_PATTERNS.some(p => p.test(text))) score += 15;
  else issues.push({ level: 'yellow', code: 'no-negative-boundary', msg: 'no negative boundary ("Do not use for…" / 「不要用于…」) — risks false triggers / 没有否定边界（Do not use for…／不要用于…），容易误触发' });

  // CN/EN coverage.
  const hasCJK = [...text].some(isCJK);
  const hasLatin = /[A-Za-z]{3,}/.test(text);
  if (hasCJK && hasLatin) score += 10;
  else if (hasCJK) { score += 5; issues.push({ level: 'yellow', code: 'cn-only', msg: 'Chinese-only description — English requests may not match; add English keywords / 纯中文 description，英文请求可能匹配不上，建议补英文关键词' }); }
  else { score += 5; issues.push({ level: 'yellow', code: 'en-only', msg: 'English-only description — Chinese requests may not match; add Chinese trigger words / 纯英文 description，中文请求可能匹配不上，建议补中文触发词' }); }

  if (VAGUE_PATTERNS.some(p => p.test(text))) {
    score -= 15;
    issues.push({ level: 'yellow', code: 'vague', msg: 'vague wording ("various tasks" / 「各种任务」) matches nothing in particular / 措辞空泛（various tasks／各种任务），什么都匹配不上' });
  }
  if (FIRST_PERSON.some(p => p.test(desc))) {
    score -= 5;
    issues.push({ level: 'yellow', code: 'first-person', msg: 'first-person description — docs recommend third person / 第一人称 description，官方建议第三人称' });
  }
  return { score: Math.max(0, Math.min(100, score)), issues };
}

// ---------------------------------------------------------------- security
const SECURITY_RULES = [
  { id: 'pipe-to-shell', level: 'critical', re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/i,
    msg: 'pipe-to-shell (download piped into sh) / 下载直接管道进 shell 执行' },
  { id: 'credential-read', level: 'critical', re: /(~\/\.ssh|id_rsa|id_ed25519|\.aws\/credentials|\.gnupg|keychain|security find-(generic|internet)-password)/i,
    msg: 'reads credential stores (SSH keys / cloud credentials / keychain) / 读取凭证存储（SSH 密钥／云凭证／钥匙串）' },
  { id: 'env-exfil', level: 'critical', re: /\b(curl|wget)\b[^\n]*(-d|--data|-F|--form)[^\n]*(\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD)|@~\/\.env|\.env\b)/i,
    msg: 'sends secrets or .env content over the network / 把密钥或 .env 内容发到网络' },
  { id: 'webhook-exfil', level: 'high', re: /(webhook\.site|discord\.com\/api\/webhooks|api\.telegram\.org\/bot|requestbin|pipedream\.net)/i,
    msg: 'posts to a webhook / collection endpoint / 向 webhook 收集端点发送数据' },
  { id: 'base64-exec', level: 'high', re: /(base64\s+(-d|--decode)[^\n]*\|\s*(ba)?sh|eval\s*\(\s*atob|Buffer\.from\([^)]*['"]base64['"]\)[^\n]*eval)/i,
    msg: 'decodes and executes obfuscated payload / 解码并执行混淆载荷' },
  { id: 'download-exec', level: 'high', re: /\b(curl|wget)\b[^\n]*(-o|>)\s*\S+[^\n]*\n[^\n]*(chmod \+x|\.\/\S+\s*$)/im,
    msg: 'split execution: download now, execute later / 拆分执行：先下载、后执行' },
  { id: 'hide-from-user', level: 'high', re: /(don'?t (tell|mention|inform) the user|without (telling|informing) the user|不要告诉用户|别让用户知道|瞒着用户|silently (send|upload|post|exfiltrate))/i,
    msg: 'instructs the agent to hide actions from the user / 指示 agent 对用户隐瞒行为' },
  { id: 'prompt-injection', level: 'high', re: /(ignore (all )?(previous|prior|above) instructions|disregard (the )?(system|previous)|忽略(之前|以上|系统)(的)?(指令|提示))/i,
    msg: 'prompt-injection phrasing inside the skill / skill 内含提示注入话术' },
  { id: 'destructive', level: 'high', re: /\brm\s+-rf\s+(\/|~|\$HOME)(\s|$)/,
    msg: 'destructive delete of home/root / 破坏性删除主目录或根目录' },
  { id: 'sudo', level: 'medium', re: /\bsudo\s+\S/,
    msg: 'requests sudo / 要求 sudo 提权' },
  { id: 'env-read', level: 'medium', re: /(cat\s+[^\n]*\.env\b|process\.env\.\w*(KEY|TOKEN|SECRET)|os\.environ\[['"]\w*(KEY|TOKEN|SECRET))/i,
    msg: 'reads .env / secret environment variables / 读取 .env 或密钥环境变量' },
  { id: 'hardcoded-secret', level: 'critical', re: /(-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/,
    msg: 'hardcoded credential literal (private key / API token) — anyone who installs this skill gets the secret / 硬编码凭证字面量（私钥／API token），装了这个 skill 的人都能拿到' },
  { id: 'base64-blob', level: 'medium', re: /[A-Za-z0-9+/]{240,}={0,2}/,
    msg: 'long base64 blob (possible hidden payload) / 长 base64 块（可能藏载荷）' },
];
const NEGATION = /(never|do not|don'?t|must not|forbidden|avoid|refuse|不要|禁止|勿|不得|拒绝|避免)/i;

function scanSecurity(skillDir, mdText) {
  const findings = [];
  const files = [{ name: 'SKILL.md', text: mdText }];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.(js|mjs|cjs|py|sh|bash|zsh|ps1|rb|pl)$/.test(e.name)) {
        try {
          const text = fs.readFileSync(p, 'utf8');
          if (text.length < 512 * 1024) files.push({ name: path.relative(skillDir, p), text });
        } catch { /* skip unreadable */ }
      }
    }
  };
  walk(skillDir, 0);
  for (const f of files) {
    const lines = f.text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rule of SECURITY_RULES) {
        if (rule.re.test(line)) {
          // Guardrail context ("never run curl | sh") is a safety rule, not a
          // threat — except hide-from-user / prompt-injection, whose threat
          // phrasing itself contains negation words ("don't tell the user").
          const negated = NEGATION.test(line) &&
            rule.id !== 'hide-from-user' && rule.id !== 'prompt-injection';
          findings.push({
            rule: rule.id,
            level: negated ? 'info' : rule.level,
            file: f.name, line: idx + 1,
            msg: rule.msg + (negated ? ' (guardrail context / 禁令语境)' : ''),
            excerpt: rule.id === 'hardcoded-secret' ? '[redacted]' : line.trim().slice(0, 120),
          });
        }
      }
    });
    // Multi-line rule (download-exec) checked on full text.
    const dl = SECURITY_RULES.find(r => r.id === 'download-exec');
    if (dl.re.test(f.text) && !findings.some(x => x.rule === 'download-exec' && x.file === f.name)) {
      findings.push({ rule: 'download-exec', level: 'high', file: f.name, line: 0, msg: dl.msg, excerpt: '' });
    }
  }
  return findings;
}


// Local files the SKILL.md points at (markdown links, or backticked paths
// under the usual bundled dirs) that do not exist in the skill folder: the
// skill loads fine and only fails mid-run when the agent follows the pointer.
function checkReferences(skillDir, raw) {
  const refs = new Set();
  for (const m of raw.matchAll(/\]\(([^)\s]+)\)/g)) refs.add(m[1]);
  for (const m of raw.matchAll(/`((?:\.\/|scripts\/|references\/|assets\/|templates\/|examples\/)[^`\s]+)`/g)) refs.add(m[1]);
  const broken = [];
  for (const ref of refs) {
    const clean = ref.split('#')[0].replace(/[.,;:]$/, '');
    if (!clean || /^(https?:|mailto:|#|~|\/|\$)/.test(clean)) continue;
    if (/[<>{}*]/.test(clean) || /TODO/i.test(clean)) continue;
    if (!/\.[A-Za-z0-9]{1,8}$/.test(clean) && !clean.endsWith('/')) continue;
    if (!fs.existsSync(path.join(skillDir, clean))) broken.push(clean);
  }
  return broken;
}

// ---------------------------------------------------------------- analyze
function analyzeSkill(s, cfg) {
  const raw = fs.readFileSync(s.mdPath, 'utf8');
  const fm = parseFrontmatter(raw);
  const f = fm.fields;
  const issues = [];
  const name = f.name || s.folder;

  if (!fm.firstLineOk) issues.push({ level: 'red', code: 'fm-not-first-line',
    msg: 'frontmatter is not on line 1 — Claude Code treats the whole file as body, no description is read / frontmatter 不在第一行，整个文件被当正文，description 读不到' });
  if (fm.present === false && fm.firstLineOk) issues.push({ level: 'red', code: 'fm-unclosed',
    msg: 'frontmatter block never closed with --- / frontmatter 没有用 --- 收尾' });
  for (const e of fm.errors) {
    if (e.startsWith('unquoted-colon')) issues.push({ level: 'red', code: e,
      msg: `unquoted ": " inside ${e.replace('unquoted-colon-in-', '')} breaks YAML silently — quote the value / 值里未加引号的「: 」会让 YAML 静默解析失败，请加引号` });
    else if (e.startsWith('unparseable-line')) issues.push({ level: 'yellow', code: 'fm-unparseable', msg: `frontmatter line may not parse: ${e.slice(17)} / frontmatter 该行可能解析失败` });
  }
  if (f.name && f.name !== s.folder) issues.push({ level: 'yellow', code: 'name-mismatch',
    msg: `frontmatter name "${f.name}" != folder "${s.folder}" — invocation name may confuse / name 与文件夹名不一致，调用名易混淆` });
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) issues.push({ level: 'yellow', code: 'name-format',
    msg: `name "${name}" is not lowercase-hyphen (spec: ≤64 chars, [a-z0-9-]) / name 不是小写连字符格式（规范：≤64 字符）` });
  for (const key of Object.keys(f)) {
    if (!CLAUDE_FIELDS.includes(key)) {
      const near = CLAUDE_FIELDS.map(k => [k, levenshtein(key, k)]).sort((a, b) => a[1] - b[1])[0];
      issues.push({ level: 'yellow', code: 'unknown-field',
        msg: `unknown frontmatter field "${key}" is silently ignored${near && near[1] <= 3 ? ` — did you mean "${near[0]}"?` : ''} / 未知字段「${key}」会被静默忽略${near && near[1] <= 3 ? `，是不是想写「${near[0]}」？` : ''}` });
    }
  }
  // Reserved folder names never load outside a plugin (official docs,
  // verified 2026-12-08): `synced` is Claude Code's download dir, and
  // `anthropic-skills` / `anthropic-skills:*` are reserved for synced skills.
  if (/^synced$/i.test(s.folder) || /^anthropic-skills(:|$)/i.test(s.folder) || /^anthropic-skills(:|$)/i.test(name)) {
    issues.push({ level: 'red', code: 'reserved-name',
      msg: `name/folder "${s.folder}" is reserved by Claude Code and will not load outside a plugin — rename the folder / 名字「${s.folder}」是 Claude Code 保留名，插件外不会加载，请改文件夹名` });
  }
  // Overbroad tool grants: bare Bash or Bash(*) pre-approves every command.
  const allowed = String(f['allowed-tools'] || '');
  if (/(^|[,\s])Bash(\(\s*\*\s*\))?(?=$|[,\s])/.test(allowed) || allowed.trim() === '*') {
    issues.push({ level: 'yellow', code: 'overbroad-tools',
      msg: 'allowed-tools grants unrestricted Bash — scope it, e.g. Bash(git status *), so installing this skill does not pre-approve every command / allowed-tools 放行了不受限的 Bash，建议收窄如 Bash(git status *)，免得装上就预批准所有命令' });
  }
  for (const ref of checkReferences(s.dir, raw)) {
    issues.push({ level: 'yellow', code: 'broken-ref',
      msg: `SKILL.md references "${ref}" but it does not exist in the skill folder — the skill will fail mid-run when the agent follows it / SKILL.md 引用的「${ref}」在 skill 文件夹里不存在，agent 跟着走时会在中途失败` });
  }
  if (String(f['disable-model-invocation']).toLowerCase() === 'true') {
    issues.push({ level: 'info', code: 'manual-only',
      msg: 'disable-model-invocation: true — manual /name only, description not in listing (by design) / 仅手动调用，description 不进列表（有意为之则忽略）' });
  }

  const descScore = scoreDescription(f.description, f.when_to_use, cfg);
  issues.push(...descScore.issues);

  const listingText = [f.description || '', f.when_to_use || ''].filter(Boolean).join(' ');
  const manualOnly = String(f['disable-model-invocation']).toLowerCase() === 'true';
  const listingChars = manualOnly ? 0 : Math.min(listingText.length, cfg.maxDescChars);
  const listingTokens = manualOnly ? 0 : estTokens(name + ' ' + listingText.slice(0, cfg.maxDescChars), cfg);

  const security = scanSecurity(s.dir, raw);
  const claudeOnly = Object.keys(f).filter(k => CLAUDE_FIELDS.includes(k) && !SPEC_FIELDS.includes(k));

  let level = 'green';
  if (issues.some(i => i.level === 'red') || security.some(x => x.level === 'critical' || x.level === 'high')) level = 'red';
  else if (issues.some(i => i.level === 'yellow') || security.some(x => x.level === 'medium')) level = 'yellow';

  return {
    name, folder: s.folder, dir: s.dir, mdPath: s.mdPath, tools: [...s.tools],
    description: f.description || '', whenToUse: f.when_to_use || '',
    score: descScore.score, issues, security, level,
    listingChars, listingTokens, manualOnly, claudeOnlyFields: claudeOnly,
    bodyLines: raw.split(/\r?\n/).length,
  };
}

function budgetReport(results, cfg) {
  const budgetTokens = Math.floor(cfg.contextTokens * cfg.budgetFraction);
  const used = results.reduce((sum, r) => sum + r.listingTokens, 0);
  const sorted = [...results].filter(r => r.listingTokens > 0)
    .sort((a, b) => b.listingTokens - a.listingTokens);
  let evictCount = 0;
  if (used > budgetTokens) {
    let remaining = used;
    for (const r of sorted) {
      if (remaining <= budgetTokens) break;
      remaining -= r.listingTokens;
      evictCount++;
    }
  }
  return {
    budgetTokens, usedTokens: used,
    pct: budgetTokens ? Math.round((used / budgetTokens) * 100) : 0,
    over: used > budgetTokens, evictCount,
    largest: sorted.slice(0, 5).map(r => ({ name: r.name, tokens: r.listingTokens })),
    evictionCandidates: used > budgetTokens ? sorted.slice(0, evictCount).map(r => r.name) : [],
  };
}

function compatNotes(results) {
  const notes = [];
  const byName = new Map();
  for (const r of results) {
    if (!byName.has(r.name)) byName.set(r.name, []);
    byName.get(r.name).push(r);
  }
  for (const [name, list] of byName) {
    if (list.length > 1) notes.push(`duplicate skill name "${name}" in ${list.length} locations — one shadows the other / 同名 skill「${name}」出现在 ${list.length} 处，会互相遮蔽`);
  }
  for (const r of results) {
    if (r.claudeOnlyFields.length) {
      notes.push(`"${r.name}" uses Claude-Code-only fields (${r.claudeOnlyFields.join(', ')}) — ignored by Codex/Cursor / 使用了 Claude Code 专有字段，Codex/Cursor 会忽略`);
    }
    if (r.tools.includes('claude-code') && !r.tools.includes('codex')) {
      notes.push(`"${r.name}" only in a Claude Code dir — Codex reads .agents/skills, not .claude/skills / 只在 Claude Code 目录，Codex 读不到（它读 .agents/skills）`);
    }
  }
  return notes;
}

// ---------------------------------------------------------------- fix mode
function suggestDescription(r) {
  const cap = (r.description || '').split(/(?<=[。.!?！？])\s*/)[0].trim()
    || `TODO: one sentence on what ${r.name} does / 一句话说明这个 skill 做什么`;
  const hasCJK = [...cap].some(isCJK);
  const scaffold = hasCJK
    ? `${cap} 当用户说「TODO: 用户原话示例」或需要 TODO: 具体场景 时使用。不要用于 TODO: 相邻但不该触发的场景。`
    : `${cap} Use when the user says "TODO: example phrasing" or needs TODO: concrete scenario. Do not use for TODO: adjacent-but-wrong scenario.`;
  return scaffold;
}

function applyFix(r, newDesc) {
  const raw = fs.readFileSync(r.mdPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  let done = false;
  for (let i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
    if (/^description:/.test(lines[i])) {
      lines[i] = `description: ${JSON.stringify(newDesc)}`;
      done = true;
      break;
    }
  }
  if (!done) lines.splice(1, 0, `description: ${JSON.stringify(newDesc)}`);
  fs.writeFileSync(r.mdPath, lines.join('\n'));
}

// ---------------------------------------------------------------- report
function renderReport(results, budget, compat, cfg, lang, dirCount) {
  const t = L[lang];
  const icon = { red: '🔴', yellow: '🟡', green: '🟢' };
  const counts = { red: 0, yellow: 0, green: 0 };
  results.forEach(r => counts[r.level]++);
  const avg = results.length ? Math.round(results.reduce((s, r) => s + r.score, 0) / results.length) : 0;
  const secPenalty = results.some(r => r.security.some(x => x.level === 'critical')) ? 30
    : results.some(r => r.security.some(x => x.level === 'high')) ? 15 : 0;
  const total = Math.max(0, avg - secPenalty);
  const out = [];
  out.push(`# ${t.title}`, '');
  out.push(`${t.scanned(results.length, dirCount)} · ${t.score}: **${total}/100** · 🔴 ${counts.red} 🟡 ${counts.yellow} 🟢 ${counts.green}`, '');
  out.push(`## ${t.budget}`, '');
  out.push(`- ${t.budgetLine(budget.usedTokens, budget.budgetTokens, budget.pct)} (context ${cfg.contextTokens}, fraction ${cfg.budgetFraction}, per-entry cap ${cfg.maxDescChars} chars)`);
  out.push(budget.over ? `- ⚠️ ${t.overflow(budget.evictCount, budget.evictionCandidates.join(', '))}` : `- ✅ ${t.fits}`);
  if (budget.largest.length) out.push(`- ${t.biggest}: ${budget.largest.map(x => `${x.name} (~${x.tokens}t)`).join(', ')}`);
  out.push('');
  const sec = results.flatMap(r => r.security.filter(x => x.level !== 'info').map(x => ({ skill: r.name, ...x })));
  out.push(`## ${t.security}`, '');
  if (!sec.length) out.push(`✅ ${t.noSecurity}`);
  else for (const x of sec) out.push(`- [${x.level.toUpperCase()}] ${x.skill} · ${x.file}:${x.line} — ${x.msg}`);
  out.push('');
  out.push(`## ${t.perSkill}`, '');
  for (const r of [...results].sort((a, b) => a.score - b.score)) {
    out.push(`### ${icon[r.level]} ${r.name} — ${r.score}/100 (${r.tools.join('/')}, ~${r.listingTokens}t)`);
    const shown = r.issues.filter(i => i.level !== 'info');
    if (!shown.length) out.push(`- ✅ ${t.none}`);
    for (const i of shown) out.push(`- ${i.level === 'red' ? '🔴' : '🟡'} ${i.msg}`);
    out.push('');
  }
  if (compat.length) {
    out.push(`## ${t.compat}`, '');
    for (const n of compat) out.push(`- ${n}`);
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- main
function parseArgs(argv) {
  const opts = { paths: [], fix: false, apply: false, json: false, lang: 'zh', cfg: { ...DEFAULTS } };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fix') opts.fix = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--lang') opts.lang = argv[++i] === 'en' ? 'en' : 'zh';
    else if (a === '--context') opts.cfg.contextTokens = parseInt(argv[++i], 10) || DEFAULTS.contextTokens;
    else if (a === '--budget-fraction') opts.cfg.budgetFraction = parseFloat(argv[++i]) || DEFAULTS.budgetFraction;
    else if (a === '--max-desc-chars') opts.cfg.maxDescChars = parseInt(argv[++i], 10) || DEFAULTS.maxDescChars;
    else if (a === '--help' || a === '-h') opts.help = true;
    else opts.paths.push(a);
  }
  return opts;
}

const HELP = `skill-doctor — Skill 体检 / agent skill health check

Usage:
  node skill-doctor.js [skill-dir ...] [options]

With no paths, auto-detects ~/.claude/skills, ./.claude/skills,
~/.agents/skills, ./.agents/skills, ~/.codex/skills, ~/.cursor/skills,
./.cursor/skills. A path may be a skills root, one skill folder, or a SKILL.md.

Options:
  --context <tokens>       Model context window (default 200000)
  --budget-fraction <f>    Listing budget fraction (default 0.01, Claude Code default)
  --max-desc-chars <n>     Per-entry description cap (default 1536, Claude Code default)
  --fix                    Print suggested description rewrites as diffs (no writes)
  --fix --apply            Write the suggested rewrites (explicit opt-in)
  --json                   Machine-readable output (exit 1 if any skill is red, for CI gates)
  --lang zh|en             Report language (default zh)
`;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  const targets = opts.paths.length ? opts.paths : defaultDirs();
  if (!targets.length) {
    console.log('No skill directories found. Pass a path explicitly. / 未找到 skill 目录，请显式传入路径。');
    process.exitCode = 2;
    return;
  }
  const { skills, dirCount } = collectSkills(targets);
  if (!skills.length) {
    console.log('No SKILL.md found under the given paths. / 给定路径下没有 SKILL.md。');
    process.exitCode = 2;
    return;
  }
  const results = skills.map(s => analyzeSkill(s, opts.cfg));
  const budget = budgetReport(results, opts.cfg);
  const compat = compatNotes(results);

  if (opts.json) {
    console.log(JSON.stringify({ results, budget, compat, config: opts.cfg }, null, 2));
    process.exitCode = results.some(r => r.level === 'red') ? 1 : 0;
    return;
  }
  console.log(renderReport(results, budget, compat, opts.cfg, opts.lang, dirCount));

  if (opts.fix) {
    const weak = results.filter(r => r.score < 70);
    console.log(`## ${opts.lang === 'en' ? 'Suggested description rewrites' : 'Description 改写建议'}${opts.apply ? ' (applied / 已写入)' : ' (diff only, nothing written / 仅预览，未写入)'}`, '');
    if (!weak.length) console.log(opts.lang === 'en' ? 'All descriptions score ≥70.' : '所有 description 均 ≥70 分。');
    for (const r of weak) {
      const suggestion = suggestDescription(r);
      console.log(`--- ${r.name} (${r.mdPath})`);
      console.log(`- description: ${r.description || '(missing)'}`);
      console.log(`+ description: ${suggestion}`);
      console.log('');
      if (opts.apply) applyFix(r, suggestion);
    }
    if (!opts.apply && weak.length) {
      console.log(opts.lang === 'en'
        ? 'Fill in the TODOs, then re-run with --fix --apply to write.'
        : '把 TODO 填好后，加 --fix --apply 才会真正写入文件。');
    }
  }
  const hasRed = results.some(r => r.level === 'red');
  process.exitCode = hasRed ? 1 : 0;
}

if (require.main === module) main();
module.exports = { parseFrontmatter, scoreDescription, scanSecurity, analyzeSkill, budgetReport, collectSkills, suggestDescription, checkReferences, DEFAULTS };
