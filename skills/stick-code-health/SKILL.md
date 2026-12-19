---
name: stick-code-health
description: Autonomous code health audit, architecture check, duplicate/dead-code cleanup, leak & security scanning, and phased refactoring using oxlint, dependency-cruiser, knip, and jscpd.
---

# Stick Code Health

Run deterministic static analysis first, keep context lean, and refactor safely in disjoint waves. Resolve `<toolDir>` to the directory containing `bin/cli.mjs` (this skill's plugin/package root).

## 0. Fast Cache Check & Pre-Flight Survey

Run the cache check before starting a full audit:

```bash
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --check-cache
```

Then ask the user ONE concise pre-flight confirmation (skip only if already specified):
- **Execution order:** `sequential-auto` (run all waves continuously) | `sequential-stop` (pause after each wave) | `one-shot` (single safe pass)
- **Verification level:** `targeted smoke` | `full suite` | `build+tests only`
- **Depth:** `Wave 1 safe hygiene` | `Full repair` | `Audit-only`
- **Cache reuse:** If `--check-cache` is fresh, offer incremental `--diff` vs forcing a full audit.

## 1. Deterministic CLI Audit

```bash
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --diff
node "<toolDir>/bin/cli.mjs" audit --cross "<dir1>" "<dir2>"
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --out <file.md> --fail-on-regression --fail-on-secrets --min-score <n>
```

- Use `--diff` for fast incremental checks on modified files.
- Use `--cross <d1> <d2>` to detect cross-project duplication across sibling repos.
- Use `--fail-on-regression`, `--fail-on-secrets`, and `--min-score <n>` to gate CI or final verification.
- Use `--out <file.md>` (and optional `--catalog-out` / `--report-path`) to write reports to disk instead of flooding context.
- Source roots auto-discover `tsconfig.json` `include` dirs; use `--extra-dirs <csv>` to append folders or `--roots <csv>` to restrict scope.

## 2. Hard Gate 0: Git Safety Checkpoint

Before editing ANY file (skip for `Audit-only`), ensure a clean checkpoint and golden rollback tag exist:

```bash
git status --short
git tag -f pre-code-health-refactor HEAD
```

Do not start refactoring on a dirty working tree without explicit user approval or a checkpoint commit.

## 3. Phased Audit & Repair

1. **Parallel Read-Only Audit:** Split review into two read-only tracks — (a) Architecture & Reuse (layering, cycles, `jscpd` clones, `knip` dead exports, god-files `> 450` LOC) and (b) Leaks & Security (missing cleanup/`dispose()`, secrets, dynamic `innerHTML`/`eval`).
2. **Verify Before Deleting:** Confirm every `knip` unused-file/export hit via search (dynamic imports, HTML/script entries, reflection, config refs) before removing anything.
3. **Disjoint Refactor Waves:** Apply fixes in small, non-overlapping waves capped at **<= 2–3 files per worker**. Never mix unrelated architectural rewrites with lint/dead-code hygiene in the same wave.

## 4. Final Verification Gate

Before reporting completion:
1. Re-run the full audit and report **Before -> After** metrics plus the **Health Score delta**.
2. Run project verification (`typecheck`, tests, and production `build` as agreed in pre-flight).
3. If UI, layout, or rendering code changed, run a real runtime/visual smoke check and report exact evidence.
4. Check `git status --short` and remove any temporary scratch scripts created during refactoring before finishing.
5. Keep the final summary concise: key fixes, verified commands, residual risks/deferrals, and rollback tag (`pre-code-health-refactor`).
