# Skill Doctor

**Installed a skill that never triggers? Bulk-installed a collection and some
skills quietly stopped firing? Run a checkup before you start guessing.**

Skill failures are mostly silent: a `description` with no trigger scenario
never matches; when the skill-listing budget overflows, Claude Code drops
descriptions least-invoked-first without a warning; a malicious skill looks
like any other folder. skill-doctor scans every installed skill and puts
four classes of problems on one page:

1. **Trigger diagnosis** — scores each description 0–100: trigger scenarios
   ("Use when…"), quoted example user phrasings, negative boundaries
   ("Do not use for…"), length, Chinese/English keyword coverage, vague
   wording. Also catches silent format failures: frontmatter not on line 1,
   unquoted `: ` breaking YAML, typo'd field names silently ignored,
   name/folder mismatch, reserved folder names (`synced`,
   `anthropic-skills`) that never load outside a plugin, and local files
   referenced from the body that do not exist in the skill folder.
2. **Budget audit** — simulates the Claude Code listing budget: 1% of the
   context window by default, per-entry `description` + `when_to_use`
   truncated at 1,536 characters, descriptions dropped least-invoked-first
   on overflow ([official docs](https://code.claude.com/docs/en/skills),
   verified 2026-12-08). Reports usage, biggest contributors, and
   eviction candidates.
3. **Security red flags** — scans `SKILL.md` and bundled scripts:
   pipe-to-shell downloads, credential-store reads, hardcoded credential
   literals (private keys, API tokens — excerpts redacted), unrestricted
   `allowed-tools: Bash` grants, secret exfiltration,
   webhook collection endpoints, base64 decode-and-execute, split
   download-then-execute, "don't tell the user" instructions, prompt
   injection phrasing, destructive deletes. Guardrail phrasing
   ("never run …") is downgraded, so safety rules don't flag themselves.
4. **Cross-tool compatibility** — duplicate names shadowing each other,
   Claude-Code-only fields other tools ignore, skills in directories
   another tool never reads.

## Quick start

Zero dependencies, Node ≥ 18:

```bash
git clone https://github.com/zonglinc00-debug/skill-doctor.git
cd skill-doctor

# Auto-detects ~/.claude/skills, ./.claude/skills, ~/.agents/skills,
# ./.agents/skills, ~/.codex/skills, ~/.cursor/skills, ./.cursor/skills
node skill-doctor.js

# Or point at specific directories / one skill / one SKILL.md
node skill-doctor.js ~/.claude/skills ./my-skill

node skill-doctor.js --context 1000000 --lang en
node skill-doctor.js --json   # exits 1 if any skill is red (CI gate)
```

## Fix mode

```bash
node skill-doctor.js --fix          # print suggested rewrites as diffs, write nothing
node skill-doctor.js --fix --apply  # write them (explicit opt-in only)
```

Read-only by default; your files are never modified silently. Suggestions
contain `TODO:` placeholders for trigger scenarios — fill in real user
phrasings before applying.

## Install as a skill

Copy `skills/skill-doctor/` into your skills directory and your agent will
run the checkup when you say "my skill never triggers" or "check my skills":

```bash
cp -r skills/skill-doctor ~/.claude/skills/   # Claude Code
cp -r skills/skill-doctor ~/.agents/skills/   # Codex
```

The scanner `skill-doctor.js` is a single zero-dependency file in the repo
root; bring it along or remember the repo path.

## Why this exists

- In Vercel's evaluation, skills were never invoked in 56% of runs
  ([via presets.dev](https://presets.dev/blog/why-your-skill-isnt-triggering)).
- Snyk's February 2026 analysis of 3,984 skills found 13.4% with at least
  one critical issue and 76 confirmed malicious payloads
  ([Snyk research](https://research.snyk.io/blog/agent-skills-threat-landscape/)).
- Claude Code's built-in `/doctor` and `/skill-doctor` cover listing cost
  and unused skills. This tool adds cross-tool scanning (Claude Code /
  Codex / Cursor together), description trigger-quality scoring including
  Chinese/English coverage, graded security flags, and apply-ready fix diffs.

## Parameters

Budget defaults come from the official Claude Code docs (updated
2026-12-04, verified 2026-12-08): `skillListingBudgetFraction` 0.01,
`skillListingMaxDescChars` 1536. Token estimation is approximate
(Latin ~4 chars/token, CJK ~1 char/token); everything is configurable via
`--context`, `--budget-fraction`, `--max-desc-chars`. Eviction simulation
lists the largest contributors as candidates; actual eviction is
least-invoked-first.

## Layout

```
skill-doctor.js              # scanner (single file, zero deps)
skills/skill-doctor/SKILL.md # the agent skill itself
tests/run-tests.js           # 20 assertion checks
tests/fixtures/              # good/vague/broken/malicious/CN-only/oversized samples
```

Run tests: `node tests/run-tests.js`

## License

MIT
