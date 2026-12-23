#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_ROOT, runAudit, runCheckFiles, runInit, runMap } from '../core/runner.mjs';

const HELP_TEXT = `stick-code-health - autonomous code health, architecture, reuse & security CLI

Usage:
  stick-code-health audit [dir] [options]
  stick-code-health audit --cross <dir1> <dir2> [...] [options]
  stick-code-health map [dir] [--out <file>] [--roots <csv>] [--extra-dirs <csv>]
  stick-code-health check [files...] [--staged] [--max-lines <n>]
  stick-code-health init [dir] [--force]
  stick-code-health install [args...]
  stick-code-health build-dist
  stick-code-health --help | --version

Audit options:
  --profile <auto|web|react|vue|node|game|monorepo>
  --roots <csv>         Scan only these comma-separated dirs (repeatable)
  --extra-dirs <csv>    Append extra dirs to auto-detected roots (repeatable)
  --out <file>          Write full untruncated Markdown report to file
  --report-path <file>  Alias for --out (saved as lastReportPath in cache)
  --catalog-out <file>  Write Markdown symbol catalog of exported helpers
  --map                 Also write/refresh .agents/CODE_MAP.md
  --no-map              Skip automatic .agents/CODE_MAP.md refresh
  --check-cache         Compare current file hashes vs cached baseline (fast)
  --diff                Audit only changed files (no baseline overwrite)
  --strict              With --diff, also run tsc + depcruise and fail on errors
  --cross               Run cross-project duplicate & reuse analysis on dirs
  --json                Output raw JSON report to stdout
  --full                Output full Markdown report to stdout
  --offline             Skip npm/pnpm prod vulnerability audit
  --no-save             Do not update cached baseline
  --no-cache            Ignore prior cached baseline
  --fail-on-regression  Exit 1 if metrics worsened vs cached baseline
  --fail-on-secrets     Exit 1 if critical secrets or tracked .env found
  --min-score <n>       Exit 1 if health score < n
  --max-lines <n>       God-file line threshold (default: 450)
  --max-fn-lines <n>    God-function line threshold (default: 70)
  --max-depth <n>       Control-flow nesting depth threshold (default: 4)
`;

function getVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(TOOL_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function getStagedFiles(cwd) {
  const res = spawnSync('git', ['diff', '--cached', '--name-only', '--relative', '--diff-filter=ACMR'], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function splitFlag(arg) {
  const eq = arg.indexOf('=');
  if (eq === -1) return [arg, null];
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

function takeValue(args, idx, flag, inlineVal) {
  if (inlineVal !== null) return { value: inlineVal, consumed: 0 };
  if (idx + 1 >= args.length) throw new Error(`Missing value for ${flag}`);
  return { value: args[idx + 1], consumed: 1 };
}

function appendCsvList(target, raw) {
  const items = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!target) return items;
  target.push(...items);
  return target;
}

function parseNumberFlag(flag, raw, { min = 1, max = Infinity } = {}) {
  const n = Number(raw);
  if (String(raw).trim() === '' || !Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid value for ${flag}: ${raw}`);
  }
  return n;
}

function parseAuditArgs(args) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (!raw.startsWith('-')) { positional.push(raw); continue; }
    const [flag, inlineVal] = splitFlag(raw);
    if (flag === '--profile') { const v = takeValue(args, i, flag, inlineVal); opts.profile = v.value; i += v.consumed; }
    else if (flag === '--roots') { const v = takeValue(args, i, flag, inlineVal); opts.roots = appendCsvList(opts.roots, v.value); i += v.consumed; }
    else if (flag === '--extra-dirs') { const v = takeValue(args, i, flag, inlineVal); opts.extraDirs = appendCsvList(opts.extraDirs, v.value); i += v.consumed; }
    else if (flag === '--out') { const v = takeValue(args, i, flag, inlineVal); opts.out = v.value; i += v.consumed; }
    else if (flag === '--report-path') { const v = takeValue(args, i, flag, inlineVal); opts.reportPath = v.value; i += v.consumed; }
    else if (flag === '--catalog-out') { const v = takeValue(args, i, flag, inlineVal); opts.catalogOut = v.value; i += v.consumed; }
    else if (flag === '--min-score') { const v = takeValue(args, i, flag, inlineVal); opts.minScore = parseNumberFlag(flag, v.value, { min: 0, max: 100 }); i += v.consumed; }
    else if (flag === '--max-lines') { const v = takeValue(args, i, flag, inlineVal); opts.maxLines = parseNumberFlag(flag, v.value, { min: 1 }); i += v.consumed; }
    else if (flag === '--max-fn-lines') { const v = takeValue(args, i, flag, inlineVal); opts.maxFnLines = parseNumberFlag(flag, v.value, { min: 1 }); i += v.consumed; }
    else if (flag === '--max-depth') { const v = takeValue(args, i, flag, inlineVal); opts.maxDepth = parseNumberFlag(flag, v.value, { min: 1 }); i += v.consumed; }
    else if (flag === '--json') opts.json = true;
    else if (flag === '--full') opts.full = true;
    else if (flag === '--offline') opts.offline = true;
    else if (flag === '--no-save') opts.noSave = true;
    else if (flag === '--no-cache') opts.noCache = true;
    else if (flag === '--check-cache') opts.checkCache = true;
    else if (flag === '--diff') opts.diff = true;
    else if (flag === '--strict') opts.strict = true;
    else if (flag === '--map') opts.map = true;
    else if (flag === '--no-map') opts.noMap = true;
    else if (flag === '--cross') opts.cross = true;
    else if (flag === '--fail-on-regression') opts.failOnRegression = true;
    else if (flag === '--fail-on-secrets') opts.failOnSecrets = true;
    else throw new Error(`Unknown audit option: ${flag}`);
  }
  if (opts.cross) opts.dirs = positional;
  else if (positional[0]) opts.projectDir = positional[0];
  return opts;
}

function parseCheckArgs(args) {
  const opts = { files: [], staged: false };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (!raw.startsWith('-')) { opts.files.push(raw); continue; }
    const [flag, inlineVal] = splitFlag(raw);
    if (flag === '--staged') opts.staged = true;
    else if (flag === '--max-lines') { const v = takeValue(args, i, flag, inlineVal); opts.maxLines = parseNumberFlag(flag, v.value, { min: 1 }); i += v.consumed; }
    else if (flag === '--quiet') opts.quiet = true;
    else throw new Error(`Unknown check option: ${flag}`);
  }
  return opts;
}

function runScript(relScript, args) {
  const scriptPath = path.join(TOOL_ROOT, relScript);
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`Script not found: ${scriptPath}\n`);
    return 1;
  }
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  return res.status ?? 1;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    process.stdout.write(`${getVersion()}\n`);
    return 0;
  }

  try {
    if (cmd === 'audit') {
      const opts = parseAuditArgs(rest);
      const res = runAudit(opts);
      process.stdout.write(opts.json ? `${res.json}\n` : res.markdown);
      return res.exitCode;
    }

    if (cmd === 'map') {
      const opts = parseAuditArgs(rest);
      const res = runMap(opts);
      process.stdout.write(opts.json ? `${res.json}\n` : res.markdown);
      return res.exitCode;
    }

    if (cmd === 'check') {
      const opts = parseCheckArgs(rest);
      const files = opts.staged ? [...opts.files, ...getStagedFiles(process.cwd())] : opts.files;
      const res = runCheckFiles(files, { projectDir: process.cwd(), maxLines: opts.maxLines });
      if (!opts.quiet) {
        for (const n of res.notices) process.stdout.write(`${n}\n`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'init') {
      const force = rest.includes('--force');
      const dir = rest.find((a) => !a.startsWith('-')) || process.cwd();
      const res = runInit(dir, { force });
      if (res.created.length > 0) process.stdout.write(`Created: ${res.created.join(', ')}\n`);
      if (res.skipped.length > 0) process.stdout.write(`Skipped (exists): ${res.skipped.join(', ')}\n`);
      return 0;
    }

    if (cmd === 'install') return runScript('scripts/install.mjs', rest);
    if (cmd === 'build-dist') return runScript('scripts/build-dist.mjs', rest);

    process.stderr.write(`Unknown command: ${cmd}\nRun with --help for usage.\n`);
    return 1;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

process.exitCode = main();
