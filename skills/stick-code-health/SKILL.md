---
name: stick-code-health
description: Autonomous code health audit, live Code Map (.agents/CODE_MAP.md) generation, architecture check, duplicate/dead-code cleanup, leak & security scanning, and phased refactoring using oxlint, dependency-cruiser, knip, and jscpd.
---

# Stick Code Health

Run deterministic static analysis first, keep context lean, reuse existing helpers via `.agents/CODE_MAP.md`, and refactor safely in disjoint waves. Resolve `<toolDir>` to the directory containing `bin/cli.mjs` (this skill's plugin/package root).

## 0. Live Code Map & Cache Check

Generate or refresh the project Code Map (grouped by layer with exported signatures, return types, line numbers, and JSDoc summaries) and check the audit cache:

```bash
node "<toolDir>/bin/cli.mjs" map "<projectDir>"
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --check-cache
```

When `.agents/CODE_MAP.md` exists, check it before adding new helpers/utils so existing functions are reused instead of duplicated. Ask the user ONE concise pre-flight confirmation before heavy refactoring (skip if already specified):
- **Execution order:** `sequential-auto` | `sequential-stop` | `one-shot`
- **Verification level:** `targeted smoke` | `full suite` | `build+tests only`
- **Depth:** `Wave 1 safe hygiene` | `Full repair` | `Audit-only`

## 1. Deterministic CLI Audit

```bash
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --diff --strict
node "<toolDir>/bin/cli.mjs" audit --cross "<dir1>" "<dir2>"
node "<toolDir>/bin/cli.mjs" audit "<projectDir>" --map --out <file.md> --fail-on-regression --fail-on-secrets --min-score <n>
```

- Use `--diff` (or `--diff --strict` to include `tsc` + `dependency-cruiser` and fail on errors) for fast incremental checks on modified files.
- Use `--cross <d1> <d2>` to detect cross-project duplication across sibling repos.
- Use `--out <file.md>` (or `--full`) to inspect actionable Knip dead-code paths, JSCPD clones, duplicate exports, and Oxlint diagnostics without flooding context.
- Source roots auto-discover `tsconfig.json` `include` dirs; use `--extra-dirs <csv>` to append folders or `--roots <csv>` to restrict scope.

## 2. Hard Gate 0: Git Safety Checkpoint

Before editing ANY file (skip for `Audit-only`), ensure a clean checkpoint and golden rollback tag exist:

```bash
git status --short
git tag -f pre-code-health-refactor HEAD
```

Do not start refactoring on a dirty working tree without explicit user approval or a checkpoint commit.

## 3. Phased Audit & Repair

1. **Parallel Read-Only Audit:** Split review into two read-only tracks — (a) Architecture & Reuse (`.agents/CODE_MAP.md`, layering, cycles, `jscpd` clones, `knip` dead exports, god-files `> 450` LOC) and (b) Leaks & Security (missing cleanup/`dispose()`, secrets, dynamic `innerHTML`/`eval`).
2. **Verify Before Deleting:** Confirm every `knip` unused-file/export hit via search (dynamic imports, HTML/script entries, reflection, config refs) before removing anything.
3. **Disjoint Refactor Waves:** Apply fixes in small, non-overlapping waves capped at **<= 2–3 files per worker**. Never mix unrelated architectural rewrites with lint/dead-code hygiene in the same wave.

## 4. Final Verification Gate

Before reporting completion:
1. Re-run the full audit (`--map`) and report **Before -> After** metrics plus the **Health Score delta**.
2. Run project verification (`typecheck`, tests, and production `build` as agreed in pre-flight).
3. If UI, layout, or rendering code changed, run a real runtime/visual smoke check and report exact evidence.
4. Check `git status --short` and remove any temporary scratch scripts before finishing.
5. Keep the final summary concise: key fixes, verified commands, residual risks/deferrals, and rollback tag (`pre-code-health-refactor`).
