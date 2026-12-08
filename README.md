# Skill Doctor · Skill 体检

**你的 skill 装了却不触发？批量装完之后有些 skill 悄悄失效？先体检，再动手。**

Skill 的失败大多是静默的：`description` 写得没有触发场景，模型永远匹配不上；
技能列表预算溢出，Claude Code 按最少使用顺序**静默丢弃 description**，不报错；
恶意 skill 和正常 skill 长得一模一样。skill-doctor 一次扫描你装的全部 skill，
把这四类问题摆到一页报告里：

1. **触发诊断** — 每个 skill 的 description 打分（0–100）：有没有触发场景
   （Use when…／当…时）、有没有带引号的用户原话、有没有否定边界
   （Do not use for…／不要用于…）、长度、中英触发词覆盖、空泛措辞。
   顺带抓静默格式失效：frontmatter 不在第一行、未加引号的「: 」弄坏 YAML、
   字段名拼错被静默忽略、name 与文件夹不一致、保留名文件夹
   （`synced`／`anthropic-skills`，插件外不加载）、正文引用了不存在的
   本地文件（`references/…`、`scripts/…`、Markdown 链接）。
2. **预算审计** — 按 Claude Code 官方模型模拟技能列表预算：默认占上下文窗口
   1%，单条 `description`+`when_to_use` 在 1,536 字符处截断，溢出时从最少
   使用的 skill 开始丢 description（[官方文档](https://code.claude.com/docs/en/skills)，
   2026-12-08 核实）。报告给出占用率、谁在吃预算、谁可能被驱逐。
3. **安全红旗** — 扫描 `SKILL.md` 和附带脚本：下载管道进 shell、读 SSH/云凭证、
   硬编码私钥/API token（报告里脱敏）、不受限的 `allowed-tools: Bash`、
   把密钥外发、webhook 收集端点、base64 解码执行、拆分下载执行、
   「不要告诉用户」类指令、提示注入话术、破坏性删除。禁令语境
   （「禁止运行…」）自动降级，不误报安全规则本身。
4. **跨工具兼容** — 同名 skill 互相遮蔽、Claude Code 专有字段在 Codex/Cursor
   被忽略、skill 放在另一个工具根本不读的目录里。

## 快速开始

零依赖，Node ≥ 18：

```bash
git clone https://github.com/zonglinc00-debug/skill-doctor.git
cd skill-doctor

# 自动探测 ~/.claude/skills、./.claude/skills、~/.agents/skills、
# ./.agents/skills、~/.codex/skills、~/.cursor/skills、./.cursor/skills
node skill-doctor.js

# 或指定目录 / 单个 skill / 单个 SKILL.md
node skill-doctor.js ~/.claude/skills ./my-skill

# 大上下文窗口、英文报告、JSON 输出
node skill-doctor.js --context 1000000 --lang en
node skill-doctor.js --json   # 有红灯 skill 时退出码为 1，可做 CI 门禁
```

报告长这样（节选自测试夹具）：

```
# Skill 体检报告
扫描 6 个 skill（1 个目录） · 总分: 26/100 · 🔴 4 🟡 1 🟢 1

## 列表预算（Claude Code 模型）
- 预计占用 585 / 2000 tokens（29%）…
- ✅ 预算内，description 不会被丢弃

## 安全红旗
- [CRITICAL] malicious-pattern · SKILL.md:10 — pipe-to-shell …
```

## 修复模式

```bash
node skill-doctor.js --fix          # 只打印 description 改写建议的 diff，不写文件
node skill-doctor.js --fix --apply  # 明确加 --apply 才写入
```

默认只读，永远不会悄悄改你的文件。改写建议里带 `TODO:` 占位（触发场景要你
自己填真实的用户原话），填好再 apply。

## 作为 Skill 安装

把 `skills/skill-doctor/` 拷进你的 skills 目录，agent 就能在你说
「skill 不触发」「体检一下我的技能」时自动跑扫描：

```bash
cp -r skills/skill-doctor ~/.claude/skills/   # Claude Code
cp -r skills/skill-doctor ~/.agents/skills/   # Codex
```

扫描器 `skill-doctor.js` 是单文件、零依赖，放在仓库根目录；只拷 skill 文件夹
时，把 `skill-doctor.js` 一并带上或记住仓库路径。

## 为什么做这个

- Vercel 的评测里，skill 在 56% 的运行中从未被调用
  （[presets.dev 转述](https://presets.dev/blog/why-your-skill-isnt-triggering)）。
- Snyk 2026-02 分析 3,984 个 skill，13.4% 含至少一个 Critical 级问题，
  76 个确认恶意载荷（[Snyk 研究](https://research.snyk.io/blog/agent-skills-threat-landscape/)）。
- Claude Code 内置 `/doctor` 和 `/skill-doctor` 能看列表成本和闲置 skill；
  本工具补的是跨工具（Claude Code / Codex / Cursor 一起扫）、description
  触发质量打分（含中英触发词）、安全红旗分级和可直接应用的修复 diff。

## 参数说明

预算参数来自 Claude Code 官方文档（2026-12-04 更新版，2026-12-08 核实）：
`skillListingBudgetFraction` 默认 0.01，`skillListingMaxDescChars` 默认 1536。
token 估算是近似值（拉丁字符约 4 字符/token，CJK 约 1 字符/token），
所有参数可调：`--context`、`--budget-fraction`、`--max-desc-chars`。
驱逐模拟列出的是占用最大的候选；实际丢弃顺序是最少使用优先。

## 仓库结构

```
skill-doctor.js              # 扫描器（单文件，零依赖）
skills/skill-doctor/SKILL.md # 给 agent 用的 skill 本体
tests/run-tests.js           # 20 项断言测试
tests/fixtures/              # 好/差/坏格式/恶意模式/纯中文/超长 6 个样本 skill
```

跑测试：`node tests/run-tests.js`

## License

MIT
