# stick-code-health

[![CI](https://github.com/StickLick/stick-code-health/actions/workflows/ci.yml/badge.svg)](https://github.com/StickLick/stick-code-health/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/stick-code-health.svg)](https://www.npmjs.com/package/stick-code-health)
[![Node >=22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Autonomous, **zero-project-pollution**, ultra-low-context **active + passive** code health, architecture, reuse, and security toolkit for AI coding agents (**Antigravity**, **Claude Code**, **Cursor**, and **Universal / Codex / Windsurf / Cline / Git pre-commit**).

Runs deterministic static analysis (`oxlint`, `dependency-cruiser`, `knip`, `jscpd`, TypeScript, plus built-in security & leak heuristics) from its own central installation — zero `package.json` or linter-config pollution in target repositories (per-project harness installers only write their thin integration files under `.cursor/`, `.claude/`, or `.agents/`).

![stick-code-health demo](docs/demo.svg)

---

## Context Budget

Designed so AI coding agents get maximum signal with minimal token overhead:

| Surface | Budget | Purpose |
| :--- | :--- | :--- |
| `AGENTS.md` / `rules/AGENTS.md` | **≤ 10 lines** | Passive coding invariants loaded every turn |
| `skills/stick-code-health/SKILL.md` | **≤ 70 lines** | On-demand phased audit & refactor playbook |
| Compact CLI summary (`audit`) | **≤ 60 lines** | Health Score, deltas, table, top 5 hotspots |

Full untruncated reports and symbol catalogs are written to disk via `--out` / `--report-path` and `--catalog-out`.

---

## Benchmark: 77,296-LOC TypeScript / Three.js Game (`v1.0.6`, Zero Repo Linters)

| Model | Mode | Status | Turns / Time | `tsc` | `oxlint` err | Cycles (dep) | Leaks / XSS | Score | Tokens | Rollback |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| *Baseline (`1d9b17a`)* | — | — | — | 0 | 19 | 9 (10) | 8 / 70 | 0 | — | — |
| `qwen4-35b-a3b` | `blind` | 🔴 STOP | 82t · 108m | 0 | 19 | 9 (10) | 8 / 70 | 0 | 3.80M | ❌ |
| `qwen4-35b-a3b` | `+tool` | 🟢 PASS | 134t · 57m28s | **0** | **0** | **0 (0)** | 8 / 70 | **10** | 8.94M | ✅ |
| `nemotron-120b-a12b` | `blind` | 🔴 REGR | 129t · 25m22s | 0 | 19 | 11 (12) | 7 / 70 | 0 | 12.08M | ❌ |
| `nemotron-120b-a12b` | `+tool` | 🟡 PARTIAL | **93t** · 32m38s | 0 | 14 | **0 (0)** | 8 / 70 | 0 | **9.53M** | ✅ |
| `gemini-helium-high` | `blind` | 🟡 PARTIAL | 32t · 4m43s | 0 | 10 | 0 (1) | 5 / 62 | 0 | 3.31M | ❌ |
| `gemini-helium-high` | `+tool` | 🟢 PASS | 48t · 17m49s | **0** | **0** | **0 (0)** | 4 / 70 | **13** | **4.63M** | ✅ |
| `gemini-neon-high` | `blind` | 🟡 PARTIAL | 46t · 23m27s | 0 | 10 | 0 (1) | 3 / 68 | 0 | 9.36M | ❌ |
| `gemini-neon-high` | `+tool` | 🟢 PASS | 70t · 26m43s | **0** | **0** | **0 (0)** | **0 / 50** | **25** | 10.59M | ✅ |

- **Methodology:** Full 4×2 matrix on a real 77,296-LOC (74-file) TypeScript/Three.js game snapshot (`1d9b17a`) built by a frontier model with strict prompt rules, **before** any linter or audit script existed in `package.json` or `node_modules/.bin` (clean `npm ci` with only `three`, `@capacitor/*`, `typescript`, `vite`, `vitest`). Identical Wave 1 prompt, **no artificial turn cap**, identical `max_tokens: 16384` across all open-weights runs, and a single automated judge (`stick-code-health v1.0.6` + `tsc` + 185/185 `vitest`). Wave 1 intentionally leaves 29 legacy god-files (`49.4k` excess LOC) and 50 static `innerHTML` templates untouched, so `25/100` is the Wave 1 ceiling under `v1.0.6`. Active wall time excludes host restart downtime (`>5m` gaps); all 8 runs kept 185/185 tests green.
- **Takeaway:**
  - **0 / 4 `blind` models reached `0` lint errors or `Score > 0`** — even blind frontier **`gemini-neon-high`** missed **10 / 19** lint errors and a layer violation (`Score: 0`, `9.36M` tokens, 21 dirty files), while **`nemotron-120b` `blind`** missed all 19 lint errors and **worsened circular imports (`9 → 11`)** at `12.08M` tokens, and **`qwen4-35b` `blind`** timed out after 108m with `0` source edits.
  - **35B `+tool` beat every `blind` model (including frontier):** **`qwen4-35b-a3b` `+tool`** hit `0 / 0 / 0 (0)` and `Score: 10` in fewer tokens (`8.94M`) than blind frontier `gemini-neon-high` (`9.36M`, `Score: 0`).
  - **Mid-tier `+tool` beat blind frontier at half the cost:** **`gemini-helium-high` `+tool`** achieved `0 / 0 / 0 (0)`, `Score: 13`, rollback tag, and `0` dirty files using **2.0× fewer tokens** (`4.63M` vs `9.36M`).
  - **Frontier `+tool` reached the Wave 1 ceiling:** **`gemini-neon-high` `+tool`** scored **`25/100`**, fixing all 19 lint errors, all 9 cycles, **all 8 resource leaks (`148 → 0` allocs)**, and **20 XSS sinks (`70 → 50`)** with `0` dirty files.
  - **Honest edge case:** `nemotron-120b` `+tool` broke all 9 cycles (`9 → 0`) and saved **−21% tokens / −28% turns** vs `blind`, but stopped at 14 `oxlint` errors because the Markdown `--out` report caps Oxlint diagnostics at 40 entries (warnings filled the cap before the remaining errors; `qwen4`, `helium`, and `neon` queried `--json` or iterated to `0`). In day-to-day dev, `--diff` and ~100ms passive hooks check only edited files so debt never compounds.

---

## Quick Start & Installation

Requires **Node.js ≥ 22**. Run instantly via `npx` (zero install):

```bash
npx stick-code-health audit .
```

Or clone once to wire up passive edit hooks across your AI harnesses:

```bash
git clone https://github.com/StickLick/stick-code-health.git
cd stick-code-health
npm install --omit=dev
```

Then install into your preferred harness via `scripts/install.mjs` (add `--dry-run` to preview):

### Antigravity

```bash
node scripts/install.mjs --harness antigravity
# Or custom destination:
node scripts/install.mjs --harness antigravity --dest ~/.gemini/config/plugins/stick-code-health
```

Installs plugin manifest, `PostToolUse` + `PreInvocation` passive hook (`hooks/adapter.mjs`), `skills/`, `rules/`, `core/`, `bin/`, and `presets/`.

### Claude Code

```bash
# Project-local skill + PostToolUse hook (.claude/settings.local.json)
node scripts/install.mjs --harness claude-code --project /path/to/your-project

# Or global skill only
node scripts/install.mjs --harness claude-code --global

# Or load directly as a plugin
claude --plugin-dir /path/to/stick-code-health
```

### Cursor

```bash
node scripts/install.mjs --harness cursor --project /path/to/your-project
```

Installs `.cursor/rules/stick-code-health.mdc`, `.cursor/skills/stick-code-health/SKILL.md`, and merges the `afterFileEdit` hook into `.cursor/hooks.json` without removing existing user hooks.

### Universal (Codex, Windsurf, Cline, Git pre-commit)

```bash
# Installs .agents/skills/stick-code-health/SKILL.md + idempotent AGENTS.md snippet
node scripts/install.mjs --harness universal --project /path/to/your-project

# Installs executable LF .git/hooks/pre-commit (backs up existing unmanaged hook)
node scripts/install.mjs --harness git-hook --project /path/to/your-project
```

### Standalone Release Bundles

Build isolated bundles for all 4 harnesses under `dist-bundles/` (plus `manifest.json`):

```bash
npm run build:dist
```

Produces `stick-code-health-antigravity`, `stick-code-health-claude-code`, `stick-code-health-cursor`, and `stick-code-health-universal` — ready to attach to GitHub Releases.

---

## What It Checks

- **Security** — Real-format secrets (OpenAI/Anthropic, GitHub, AWS, Google, Slack, Telegram, private keys, JWT) and high-entropy hardcoded assignments (always masked as `abcd****...wxyz`), tracked `.env*` files in Git (allowlisting `.env.example`/`.sample`/`.template`/`.schema`/`.dist`), dangerous sinks (`innerHTML`/`outerHTML`, `dangerouslySetInnerHTML`, `insertAdjacentHTML`, `document.write`, `javascript:` URLs, `eval`, `new Function`, SQL interpolation, `exec`/`execSync` interpolation, `rejectUnauthorized: false`, wildcard CORS with credentials, `Math.random()` in auth/token context), plus `npm`/`pnpm` prod CVE audits (skip with `--offline`).
- **Architecture** — `dependency-cruiser` layer rules, circular dependencies, orphan modules, and TypeScript error checks.
- **Cleanliness & Leaks** — `oxlint` errors/warnings, `knip` unused files/exports/deps, god-files (`> 450` LOC), god-functions (`> 70` LOC), control-flow nesting depth (`> 4`), and unpaired resource leaks (`addEventListener` excluding `{ once: true }` / `AbortController` `signal`, `setInterval`, `requestAnimationFrame`, DOM observers, `WebSocket`/`EventSource`, `URL.createObjectURL`, React `useEffect`, and Three.js GPU allocations).
- **Reuse** — `jscpd` clone detection, exported symbol catalog generation, duplicate export names, and semantic helper clusters (including `--cross` across sibling repos).
- **Health Score & Ratchet** — 0–100 score (`A`–`F` grade) cached per project via content hashes (`STICK_CODE_HEALTH_CACHE` or `~/.cache/stick-code-health`). Failed gates (`--fail-on-regression`) never overwrite the cached baseline.

---

## CLI Reference

```text
stick-code-health audit [dir] [options]
stick-code-health audit --cross <dir1> <dir2> [...] [options]
stick-code-health check [files...] [--staged] [--max-lines <n>]
stick-code-health init [dir] [--force]
stick-code-health install [args...]
stick-code-health build-dist
stick-code-health --help | --version
```

### `audit` Options

| Flag | Description |
| :--- | :--- |
| `--profile <auto\|web\|react\|vue\|node\|game\|monorepo>` | Override automatic project profile detection |
| `--roots <csv>` | Scan only these comma-separated relative directories (repeatable; overrides auto-detection) |
| `--extra-dirs <csv>` | Append extra directories to auto-detected roots (repeatable) |
| `--out <file>` | Write full untruncated Markdown report to file |
| `--report-path <file>` | Alias for `--out` (recorded as `lastReportPath` in cache) |
| `--catalog-out <file>` | Write Markdown symbol catalog of exported helpers |
| `--check-cache` | Fast hash comparison against cached baseline (`NO_BASELINE` / `UNCHANGED` / `CHANGED`) |
| `--diff` | Audit only changed files (no baseline overwrite) |
| `--cross` | Run cross-project duplicate & reuse analysis across multiple directories |
| `--json` | Output raw JSON report to stdout |
| `--full` | Output full Markdown report to stdout |
| `--offline` | Skip `npm`/`pnpm` production vulnerability audit |
| `--no-save` | Do not update cached baseline |
| `--no-cache` | Ignore prior cached baseline |
| `--fail-on-regression` | Exit `1` if metrics worsened vs cached baseline |
| `--fail-on-secrets` | Exit `1` if critical secrets or tracked `.env` files are found |
| `--min-score <n>` | Exit `1` if Health Score `< n` |
| `--max-lines <n>` | God-file line threshold (default: `450`) |
| `--max-fn-lines <n>` | God-function line threshold (default: `70`) |
| `--max-depth <n>` | Control-flow nesting depth threshold (default: `4`) |

> **Root discovery:** Source roots are auto-detected from standard directories (`src`, `app`, `lib`, `server`, `core`, `bin`), workspace packages (`packages/*`, `apps/*`), and `tsconfig.json` `include` directories (JSONC-safe, stripping glob tails and ignoring build/public folders). Pass `--extra-dirs` to include additional folders or `--roots` to restrict scanning strictly to specified paths.

### `check` Options

| Flag | Description |
| :--- | :--- |
| `--staged` | Include Git staged files (`ACMR`) relative to `cwd` |
| `--max-lines <n>` | File size notice threshold (default: `500`) |
| `--quiet` | Suppress stdout notices while keeping exit code |

### `init`

Copies starter `.oxlintrc.json`, `.dependency-cruiser.cjs`, and `knip.json` presets into a project without overwriting existing files unless `--force` is passed.

---

## GitHub Actions CI Example

Gate pull requests against regressions and leaked secrets:

```yaml
name: Code Health
on: [pull_request]

jobs:
  code-health:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install stick-code-health
        run: |
          git clone --depth 1 https://github.com/StickLick/stick-code-health.git /tmp/stick-code-health
          npm --prefix /tmp/stick-code-health install --omit=dev
      - name: Run code health gate
        run: |
          node /tmp/stick-code-health/bin/cli.mjs audit . \
            --fail-on-regression \
            --fail-on-secrets \
            --out code-health-report.md
```

---

## Extending with New Language Providers

`core/providers/registry.mjs` decouples language analysis from the runner, caching, scoring, and hook adapters. Register a provider for Python, Go, Rust, etc.:

```js
import { registerProvider } from './core/providers/registry.mjs';

registerProvider({
  id: 'python',
  extensions: ['.py'],
  detect: (projectDir) => /* return true if pyproject.toml / *.py exists */,
  collectFiles: (projectDir, opts) => /* [{ absPath, relPath, text }] */,
  audit: (ctx) => ({ id: 'python', metrics: { files: 0, loc: 0 }, tools: {}, security: {}, heuristics: {}, reuse: {} }),
  checkFiles: (files, ctx) => ({ filesChecked: files.length, notices: [], criticalSecrets: [] }),
});
```

Optional hooks on providers: `auditFiles(fileEntries, ctx)` (used by `--diff`) and `crossAudit(dirs, ctx)` (used by `--cross`).

---

## Development

```bash
npm test          # Runs Node built-in test suite (test/*.test.mjs)
npm run self-check
npm run build:dist
```

## License

[MIT](LICENSE)
