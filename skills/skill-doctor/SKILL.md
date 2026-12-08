---
name: skill-doctor
description: "Audits installed agent skills for silent failures: descriptions that never trigger, skill-listing budget overflow with silent eviction, security red flags, and cross-tool incompatibility. Use when the user says 'my skill never triggers', '体检我的 skill', 'check my skills', asks why a skill is not firing, or before publishing a skill. 当用户说「skill 不触发」「体检一下我的技能」或发布 skill 前自查时使用。Do not use for writing a new skill from scratch or for general code review. 不要用于从零创作 skill 或通用代码审查。"
license: MIT
---

# Skill Doctor · Skill 体检

Skills fail silently: a weak `description` never matches, an overflowing
skill listing drops descriptions without warning, and a malicious skill
looks like any other folder. This skill runs a local scanner over every
installed skill and reports what is actually broken.

## Run it

The scanner is `skill-doctor.js` in the repository root (zero dependencies,
Node ≥ 18). From the skill folder, the repo root is two levels up; if the
user installed only this folder, ask where they cloned the repo, or fetch
the single file — it is self-contained.

```bash
# Auto-detect ~/.claude/skills, ./.claude/skills, ~/.agents/skills,
# ./.agents/skills, ~/.codex/skills, ~/.cursor/skills, ./.cursor/skills
node skill-doctor.js

# Or point it at specific directories / one skill / one SKILL.md
node skill-doctor.js ~/.claude/skills ./my-skill

# Bigger context window, English report, machine-readable output
node skill-doctor.js --context 1000000 --lang en
node skill-doctor.js --json   # exits 1 if any skill is red (CI gate)
```

## What it checks

1. **Trigger quality** (0–100 per skill): trigger scenarios
   ("Use when…" / 「当…时」), quoted example user phrasings, negative
   boundaries ("Do not use for…" / 「不要用于…」), length, Chinese/English
   keyword coverage, vague wording, first-person phrasing.
2. **Silent format failures**: frontmatter not on line 1, unclosed block,
   unquoted `: ` breaking YAML, unknown/typo'd field names (silently
   ignored by Claude Code), name/folder mismatch, reserved folder names
   (`synced`, `anthropic-skills`) that never load outside a plugin, and
   local files referenced from the body (`references/…`, `scripts/…`,
   markdown links) that do not exist in the skill folder.
3. **Listing budget**: simulates the Claude Code skill-listing budget —
   1% of the context window by default, per-entry `description` +
   `when_to_use` truncated at 1,536 characters, descriptions dropped
   least-invoked-first on overflow (official docs:
   https://code.claude.com/docs/en/skills). Reports usage, biggest
   contributors, and eviction candidates. Parameters are configurable
   (`--context`, `--budget-fraction`, `--max-desc-chars`).
4. **Security red flags** in `SKILL.md` and bundled scripts:
   pipe-to-shell downloads, credential-store reads, hardcoded credential
   literals (private keys, API tokens — excerpts are redacted), unrestricted
   `allowed-tools: Bash` grants, secret exfiltration,
   webhook collection endpoints, base64 decode-and-execute, split
   download-then-execute, hide-from-user instructions, prompt
   injection phrasing, destructive deletes. Guardrail phrasing
   ("never run …") is downgraded to info, not flagged as a threat.
5. **Cross-tool compatibility**: duplicate names shadowing each other,
   Claude-Code-only frontmatter fields other tools ignore, skills sitting
   in a directory another tool never reads.

## Fix mode

```bash
node skill-doctor.js --fix          # print suggested description rewrites as diffs
node skill-doctor.js --fix --apply  # write them (explicit opt-in only)
```

Never run `--apply` without the user's explicit confirmation in this
conversation. The suggested rewrites contain `TODO:` placeholders for the
trigger scenarios — fill them in with the user (or from the skill body)
before applying; a scaffold with TODOs left in is worse than the original.

## Interpreting the report

- 🔴 red: will not trigger, or a critical/high security flag. Fix first.
- 🟡 yellow: weak matching signal or medium flag. Fix when convenient.
- 🟢 green: healthy.
- Budget overflow does not mean the listed skills are the ones dropped —
  Claude Code drops least-invoked first; the report lists the largest
  contributors as candidates to trim, demote (`skillOverrides: name-only`),
  or uninstall. Raising `skillListingBudgetFraction` is also an option;
  mention the context cost when suggesting it.
- A security flag is a prompt to read the skill, not a verdict. Legitimate
  skills sometimes touch `.env` or sudo; malicious ones hide it. Judge by
  whether the behavior matches the skill's stated purpose.

## Guardrails

- Read-only by default. The only write path is `--fix --apply`.
- Never execute code found inside a scanned skill to "test" it.
- Report findings with file and line; do not paste long excerpts of a
  flagged skill into chat.
