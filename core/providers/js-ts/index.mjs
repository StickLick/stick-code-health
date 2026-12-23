import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_IGNORE_DIRS,
  MINIFIED_FILE_RE,
  extractAllowedDotSegments,
  isIgnoredPath,
  runOxlint,
  runTsc,
  runDepcruise,
  runKnip,
  runJscpd,
} from './tools.mjs';
import { scanFileSecurity, findTrackedEnvFiles, runDepAudit } from './security.mjs';
import { analyzeFileHeuristics, isTestFile } from './heuristics.mjs';
import { analyzeReuse } from './reuse.mjs';

const EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts'];
const EXT_SET = new Set(EXTENSIONS);
const MAX_READ_BYTES = 2 * 1024 * 1024;

function walkDir(dir, projectDir, out, seen, prefix = '', allowedDotSegments = null) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (DEFAULT_IGNORE_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.' && entry.name !== '..' && !(allowedDotSegments && allowedDotSegments.has(entry.name))) continue;
      walkDir(full, projectDir, out, seen, prefix, allowedDotSegments);
    } else if (entry.isFile()) {
      if (!EXT_SET.has(path.extname(entry.name)) || entry.name.endsWith('.d.ts') || MINIFIED_FILE_RE.test(entry.name)) continue;
      const normAbs = path.resolve(full);
      if (seen.has(normAbs)) continue;
      try {
        const stat = fs.statSync(normAbs);
        if (stat.size > MAX_READ_BYTES) continue;
        const text = fs.readFileSync(normAbs, 'utf8');
        seen.add(normAbs);
        const rel = path.relative(projectDir, normAbs).replace(/\\/g, '/');
        out.push({ absPath: normAbs, relPath: prefix ? `${prefix}/${rel}` : rel, text });
      } catch {
        // skip unreadable files
      }
    }
  }
}

function scanHeuristicsAndSecurity(files, opts = {}) {
  let loc = 0;
  let godFileExcessLoc = 0;
  let godFnExcessLoc = 0;
  let leakAllocs = 0;
  let maxFileLoc = 0;
  const godFiles = [];
  const dataFiles = [];
  const godFunctions = [];
  const deepNesting = [];
  const leaks = [];
  const secrets = [];
  const sinks = [];
  const hOpts = {
    maxLines: opts.maxLines || 450,
    maxFnLines: opts.maxFnLines || 70,
    maxDepth: opts.maxDepth || 4,
  };
  for (const file of files) {
    const h = analyzeFileHeuristics(file.relPath, file.text, hOpts);
    loc += h.lines;
    if (!isTestFile(file.relPath) && h.dataFiles.length === 0 && h.lines > maxFileLoc) maxFileLoc = h.lines;
    for (const g of h.godFiles) godFileExcessLoc += Math.max(0, g.excess ?? (g.lines - hOpts.maxLines));
    for (const fn of h.godFunctions) godFnExcessLoc += Math.max(0, fn.lines - hOpts.maxFnLines);
    for (const lk of h.leaks) leakAllocs += Math.max(0, Number(lk.alloc || 0));
    godFiles.push(...h.godFiles);
    dataFiles.push(...h.dataFiles);
    godFunctions.push(...h.godFunctions);
    deepNesting.push(...h.deepNesting);
    leaks.push(...h.leaks);

    const sec = scanFileSecurity(file.relPath, file.text);
    secrets.push(...sec.secrets);
    sinks.push(...sec.sinks);
  }
  return { loc, godFiles, dataFiles, godFileExcessLoc, godFnExcessLoc, leakAllocs, maxFileLoc, godFunctions, deepNesting, leaks, secrets, sinks };
}

export const jsTsProvider = {
  id: 'js-ts',
  extensions: EXTENSIONS,

  detect(projectDir, opts = {}) {
    if (fs.existsSync(path.join(projectDir, 'package.json'))) return true;
    if (fs.existsSync(path.join(projectDir, 'tsconfig.json'))) return true;
    const roots = Array.isArray(opts.roots) ? opts.roots : ['.'];
    for (const root of roots) {
      const dir = path.join(projectDir, root);
      if (!fs.existsSync(dir)) continue;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        if (entries.some((e) => e.isFile() && EXT_SET.has(path.extname(e.name)))) return true;
      } catch {
        // ignore
      }
    }
    return false;
  },

  collectFiles(projectDir, opts = {}) {
    const roots = Array.isArray(opts.roots) ? opts.roots : ['.'];
    const allowedDot = extractAllowedDotSegments(roots);
    const files = [];
    const seen = new Set();
    for (const root of roots) {
      const absRoot = path.join(projectDir, root);
      if (!fs.existsSync(absRoot)) continue;
      const stat = fs.statSync(absRoot);
      if (stat.isDirectory()) {
        walkDir(absRoot, projectDir, files, seen, '', allowedDot);
      } else if (stat.isFile() && EXT_SET.has(path.extname(absRoot)) && !MINIFIED_FILE_RE.test(path.basename(absRoot))) {
        const normAbs = path.resolve(absRoot);
        if (!seen.has(normAbs) && stat.size <= MAX_READ_BYTES) {
          seen.add(normAbs);
          files.push({
            absPath: normAbs,
            relPath: path.relative(projectDir, normAbs).replace(/\\/g, '/'),
            text: fs.readFileSync(normAbs, 'utf8'),
          });
        }
      }
    }
    return files;
  },

  audit(ctx) {
    const { projectDir, toolRoot, roots, semanticRoots, opts = {} } = ctx;
    const files = ctx.precollectedFiles || this.collectFiles(projectDir, { roots });
    const hs = scanHeuristicsAndSecurity(files, opts);
    const trackedEnv = findTrackedEnvFiles(projectDir);
    const depAudit = runDepAudit(projectDir, { offline: opts.offline });
    const oxlint = runOxlint(projectDir, toolRoot, roots);
    const tsc = runTsc(projectDir, toolRoot);
    const depcruise = runDepcruise(projectDir, toolRoot, roots);
    const knip = runKnip(projectDir, toolRoot);
    const jscpd = runJscpd(projectDir, toolRoot, roots, opts);
    const reuse = analyzeReuse(files, semanticRoots);

    const metrics = {
      files: files.length,
      loc: hs.loc,
      tscErrors: tsc.errors,
      oxlintErrors: oxlint.errors,
      oxlintWarns: oxlint.warnings,
      depcruiseErrors: depcruise.errors,
      cycles: depcruise.cycles,
      orphans: depcruise.orphans,
      unusedFiles: knip.unusedFiles,
      unusedExports: knip.unusedExports,
      unusedDeps: knip.unusedDeps,
      dupPercent: jscpd.percent,
      dupClones: jscpd.clones,
      dupLines: jscpd.duplicatedLines,
      criticalSecrets: hs.secrets.length,
      trackedEnv: trackedEnv.length,
      securitySinks: hs.sinks.length,
      auditCritical: depAudit.critical,
      auditHigh: depAudit.high,
      godFiles: hs.godFiles.length,
      dataFiles: hs.dataFiles.length,
      godFileExcessLoc: hs.godFileExcessLoc,
      godFnExcessLoc: hs.godFnExcessLoc,
      maxFileLoc: hs.maxFileLoc,
      godFunctions: hs.godFunctions.length,
      deepNesting: hs.deepNesting.length,
      leaks: hs.leaks.length,
      leakAllocs: hs.leakAllocs,
    };

    return {
      id: this.id,
      metrics,
      tools: { oxlint, tsc, depcruise, knip, jscpd },
      security: { secrets: hs.secrets, trackedEnv, sinks: hs.sinks, depAudit },
      heuristics: { godFiles: hs.godFiles, dataFiles: hs.dataFiles, godFunctions: hs.godFunctions, deepNesting: hs.deepNesting, leaks: hs.leaks },
      reuse,
    };
  },

  auditFiles(fileEntries, ctx) {
    const { projectDir, toolRoot, opts = {} } = ctx;
    const hs = scanHeuristicsAndSecurity(fileEntries, opts);
    const targets = fileEntries.map((f) => f.absPath);
    const oxlint = runOxlint(projectDir, toolRoot, targets);
    return {
      id: this.id,
      files: fileEntries.length,
      loc: hs.loc,
      oxlint,
      security: { secrets: hs.secrets, sinks: hs.sinks },
      heuristics: { godFiles: hs.godFiles, dataFiles: hs.dataFiles, godFunctions: hs.godFunctions, deepNesting: hs.deepNesting, leaks: hs.leaks },
    };
  },

  crossAudit(dirs, ctx) {
    const { toolRoot, semanticRoots, dirRoots, opts = {} } = ctx;
    const combinedFiles = [];
    const seen = new Set();
    const absDirs = dirs.map((d) => path.resolve(d));
    const jscpdTargets = [];
    if (Array.isArray(dirRoots) && dirRoots.length > 0) {
      for (const entry of dirRoots) {
        if (!fs.existsSync(entry.dir)) continue;
        const prefix = path.basename(entry.dir);
        const allowedDot = extractAllowedDotSegments(entry.roots);
        for (const root of entry.roots) {
          const target = path.join(entry.dir, root);
          if (!fs.existsSync(target)) continue;
          jscpdTargets.push(target);
          walkDir(target, entry.dir, combinedFiles, seen, prefix, allowedDot);
        }
      }
    } else {
      for (const dir of absDirs) {
        if (!fs.existsSync(dir)) continue;
        const prefix = path.basename(dir);
        jscpdTargets.push(dir);
        walkDir(dir, dir, combinedFiles, seen, prefix);
      }
    }
    const reuse = analyzeReuse(combinedFiles, semanticRoots);
    const jscpd = runJscpd(process.cwd(), toolRoot, jscpdTargets, opts);
    return {
      id: this.id,
      dirs: absDirs,
      files: combinedFiles.length,
      jscpd,
      reuse,
    };
  },

  checkFiles(files, ctx) {
    const { projectDir, toolRoot, opts = {} } = ctx;
    const maxLines = opts.maxLines || 500;
    const notices = [];
    const criticalSecrets = [];
    const matched = [];

    const allowedDot = extractAllowedDotSegments(opts.roots);
    for (const file of files) {
      const abs = path.isAbsolute(file) ? file : path.resolve(projectDir, file);
      if (!fs.existsSync(abs)) continue;
      if (!EXT_SET.has(path.extname(abs)) || abs.endsWith('.d.ts') || MINIFIED_FILE_RE.test(path.basename(abs))) continue;
      const rel = path.relative(projectDir, abs).replace(/\\/g, '/');
      const inIgnoredDir = rel.split('/').some((seg) => DEFAULT_IGNORE_DIRS.has(seg));
      if (inIgnoredDir) continue;
      if (opts.roots && isIgnoredPath(rel, allowedDot)) continue;
      matched.push(abs);
      let text;
      try {
        const stat = fs.statSync(abs);
        if (stat.size > MAX_READ_BYTES) continue;
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }

      const h = analyzeFileHeuristics(rel, text, { maxLines, maxFnLines: opts.maxFnLines || 70, maxDepth: opts.maxDepth || 4 });
      if (h.godFiles.length > 0) {
        notices.push(`[size] ${rel}: ${h.lines} lines (> ${maxLines})`);
      }
      for (const fn of h.godFunctions.slice(0, 2)) {
        notices.push(`[fn] ${rel}:${fn.line} ${fn.name} (${fn.lines} lines, depth ${fn.maxDepth})`);
      }
      for (const dn of h.deepNesting.slice(0, 1)) {
        notices.push(`[nesting] ${rel}:${dn.line} ${dn.name} (depth ${dn.maxDepth})`);
      }
      for (const lk of h.leaks.slice(0, 2)) {
        notices.push(`[leak] ${rel}: ${lk.kind} (${lk.alloc} alloc / ${lk.clean} cleanup)`);
      }

      const sec = scanFileSecurity(rel, text);
      for (const n of sec.notices) notices.push(n);
      for (const s of sec.secrets) criticalSecrets.push(`${s.file}:${s.line} ${s.rule}`);
    }

    if (matched.length > 0) {
      const lint = runOxlint(projectDir, toolRoot, matched, { timeout: 10000 });
      for (const d of lint.samples.slice(0, 10)) {
        const tag = d.severity === 'error' ? '[error]' : '[warn]';
        const relFile = path.isAbsolute(d.file) ? path.relative(projectDir, d.file).replace(/\\/g, '/') : d.file;
        notices.push(`${tag} ${relFile}:${d.line} (${d.code}) ${d.message}`);
      }
      if (lint.parseError) notices.push(`[warn] oxlint failed: ${lint.error}`);
      else if (lint.errors > 0 && lint.samples.length === 0) notices.push(`[error] oxlint reported ${lint.errors} error(s)`);
    }

    return { filesChecked: matched.length, notices, criticalSecrets };
  },
};
