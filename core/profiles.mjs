import fs from 'node:fs';
import path from 'node:path';

const BASE_SEMANTIC_ROOTS = [
  'escape', 'sanitize', 'storage', 'format', 'clamp', 'auth', 'token',
  'fetch', 'retry', 'debounce', 'throttle', 'cache', 'hash', 'parse',
  'serialize', 'logger', 'validate', 'modal', 'toast', 'dispose', 'cleanup',
];

const GAME_SEMANTIC_ROOTS = [
  'audio', 'sfx', 'rng', 'seed', 'leaderboard', 'i18n',
];

const NODE_SEMANTIC_ROOTS = [
  'middleware', 'query', 'session', 'rate',
];

const CANDIDATE_SOURCE_ROOTS = ['src', 'app', 'lib', 'server', 'core', 'bin'];
const WORKSPACE_CONTAINERS = ['packages', 'apps'];
const TSCONFIG_IGNORED_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', 'out',
  'android', 'ios', 'dist-bundles', '.git', 'public',
]);

const GAME_DEPS = ['three', 'phaser', 'pixi.js', '@pixi/app', 'babylonjs', '@babylonjs/core', 'matter-js', 'cannon-es', 'planck', 'godot', 'playcanvas', 'kaplay', 'kaboom'];
const REACT_DEPS = ['react', 'react-dom', 'next', 'preact'];
const VUE_DEPS = ['vue', 'nuxt'];
const NODE_DEPS = ['express', 'fastify', 'koa', 'hono', '@nestjs/core', 'pg', 'mongoose', 'prisma', '@prisma/client', 'drizzle-orm', 'ioredis'];
const WEB_DEPS = ['vite', 'svelte', 'solid-js', 'lit', 'astro', '@angular/core', 'webpack', 'parcel', 'tailwindcss'];

const JS_TS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function stripJsonComments(raw) {
  return String(raw || '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''));
}

function readJsoncSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const stripped = stripJsonComments(raw).replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (m, close) => (close || m));
    return JSON.parse(stripped);
  } catch {
    return null;
  }
}

function isExistingDir(absPath) {
  try {
    return fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeRelativeDir(projectDir, rawEntry) {
  if (typeof rawEntry !== 'string') return null;
  const trimmed = rawEntry.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  const resolved = path.resolve(projectDir, trimmed);
  const rel = path.relative(projectDir, resolved).replace(/\\/g, '/');
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  const norm = rel || '.';
  return isExistingDir(resolved) ? norm : null;
}

function collectIncludeFromConfig(projectDir, cfgPath, dirs, visited) {
  const resolved = path.resolve(cfgPath);
  if (visited.has(resolved) || visited.size > 10) return;
  visited.add(resolved);
  const tsconfig = readJsoncSafe(resolved);
  if (!tsconfig || typeof tsconfig !== 'object') return;
  const baseDir = path.dirname(resolved);
  if (Array.isArray(tsconfig.include)) {
    for (const raw of tsconfig.include) {
      if (typeof raw !== 'string') continue;
      let norm = raw.trim().replace(/\\/g, '/');
      while (norm.startsWith('./')) norm = norm.slice(2);
      norm = norm.replace(/\/+$/, '');
      if (!norm || norm === '.' || norm.startsWith('..') || path.isAbsolute(norm) || norm.endsWith('.d.ts')) continue;
      const segments = norm.split('/');
      const globIdx = segments.findIndex((seg) => /[*?[\]{}]/.test(seg));
      const base = globIdx === -1 ? segments : segments.slice(0, globIdx);
      if (base.length === 0 || base.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || TSCONFIG_IGNORED_DIRS.has(seg))) continue;
      const absCandidate = path.resolve(baseDir, base.join('/'));
      const rel = path.relative(projectDir, absCandidate).replace(/\\/g, '/');
      if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel) && isExistingDir(absCandidate)) dirs.push(rel);
    }
  }
  if (Array.isArray(tsconfig.references)) {
    for (const ref of tsconfig.references) {
      if (!ref || typeof ref.path !== 'string') continue;
      const refTarget = path.resolve(baseDir, ref.path);
      const refFile = isExistingDir(refTarget) ? path.join(refTarget, 'tsconfig.json') : refTarget;
      collectIncludeFromConfig(projectDir, refFile, dirs, visited);
    }
  }
  if (typeof tsconfig.extends === 'string' && tsconfig.extends.startsWith('.')) {
    const extTarget = path.resolve(baseDir, tsconfig.extends);
    const extFile = fs.existsSync(extTarget) && !isExistingDir(extTarget) ? extTarget : `${extTarget}.json`;
    collectIncludeFromConfig(projectDir, extFile, dirs, visited);
  }
}

function extractTsconfigIncludeDirs(projectDir) {
  const dirs = [];
  collectIncludeFromConfig(projectDir, path.join(projectDir, 'tsconfig.json'), dirs, new Set());
  return dirs;
}

function hasWorkspaceEntries(projectDir, pkg) {
  if (pkg && pkg.workspaces) return true;
  if (fs.existsSync(path.join(projectDir, 'pnpm-workspace.yaml'))) return true;
  for (const container of WORKSPACE_CONTAINERS) {
    const dir = path.join(projectDir, container);
    if (!fs.existsSync(dir)) continue;
    try {
      const children = fs.readdirSync(dir, { withFileTypes: true });
      if (children.some((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'package.json')))) {
        return true;
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return false;
}

function addWorkspaceRoots(projectDir, add) {
  for (const container of WORKSPACE_CONTAINERS) {
    const dir = path.join(projectDir, container);
    if (!fs.existsSync(dir)) continue;
    try {
      const children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (!child.isDirectory() || child.name.startsWith('.')) continue;
        const srcRel = `${container}/${child.name}/src`;
        const pkgRel = `${container}/${child.name}`;
        if (fs.existsSync(path.join(projectDir, srcRel))) add(srcRel);
        else if (fs.existsSync(path.join(projectDir, pkgRel, 'package.json'))) add(pkgRel);
      }
    } catch {
      // ignore unreadable dirs
    }
  }
}

function collectRoots(projectDir, rootOpts = {}) {
  const explicit = Array.isArray(rootOpts.roots) ? rootOpts.roots : [];
  if (explicit.length > 0) {
    const selected = [];
    const seen = new Set();
    for (const raw of explicit) {
      const norm = normalizeRelativeDir(projectDir, raw);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      selected.push(norm);
    }
    return selected;
  }

  const roots = [];
  const seen = new Set();
  const add = (rel, skipCovered = false) => {
    const norm = rel.replace(/\\/g, '/');
    if (seen.has(norm)) return;
    if (skipCovered && roots.some((r) => r !== '.' && norm.startsWith(`${r}/`))) return;
    if (!isExistingDir(path.join(projectDir, norm))) return;
    seen.add(norm);
    roots.push(norm);
  };

  for (const r of CANDIDATE_SOURCE_ROOTS) add(r);
  addWorkspaceRoots(projectDir, add);
  for (const tsDir of extractTsconfigIncludeDirs(projectDir)) add(tsDir, true);
  for (const raw of Array.isArray(rootOpts.extraDirs) ? rootOpts.extraDirs : []) {
    const norm = normalizeRelativeDir(projectDir, raw);
    if (norm) add(norm);
  }

  if (roots.length === 0) {
    try {
      const top = fs.readdirSync(projectDir, { withFileTypes: true });
      const hasRootCode = top.some((entry) => entry.isFile() && JS_TS_EXTS.has(path.extname(entry.name)));
      if (hasRootCode) roots.push('.');
    } catch {
      roots.push('.');
    }
  }

  return roots.length > 0 ? roots : ['.'];
}

function collectAllDeps(pkg) {
  if (!pkg || typeof pkg !== 'object') return new Set();
  const names = new Set();
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const block = pkg[section];
    if (block && typeof block === 'object') {
      for (const name of Object.keys(block)) names.add(name);
    }
  }
  return names;
}

function hasAnyDep(deps, list) {
  return list.some((name) => deps.has(name));
}

export function getSemanticRootsForProfile(profile) {
  const roots = [...BASE_SEMANTIC_ROOTS];
  if (profile === 'game') {
    for (const r of GAME_SEMANTIC_ROOTS) roots.push(r);
  } else if (profile === 'node') {
    for (const r of NODE_SEMANTIC_ROOTS) roots.push(r);
  } else if (profile === 'monorepo') {
    for (const r of NODE_SEMANTIC_ROOTS) roots.push(r);
  }
  return roots;
}

const VALID_PROFILES = new Set(['web', 'react', 'vue', 'node', 'game', 'monorepo']);

export function detectProfile(projectDir, requested = 'auto', rootOpts = {}) {
  const pkg = readJsonSafe(path.join(projectDir, 'package.json'));
  const deps = collectAllDeps(pkg);
  const roots = collectRoots(projectDir, rootOpts);

  let profile = 'node';
  if (requested && requested !== 'auto' && VALID_PROFILES.has(requested)) {
    profile = requested;
  } else if (hasWorkspaceEntries(projectDir, pkg)) {
    profile = 'monorepo';
  } else if (hasAnyDep(deps, GAME_DEPS)) {
    profile = 'game';
  } else if (hasAnyDep(deps, REACT_DEPS)) {
    profile = 'react';
  } else if (hasAnyDep(deps, VUE_DEPS)) {
    profile = 'vue';
  } else if (hasAnyDep(deps, WEB_DEPS)) {
    profile = 'web';
  } else if (hasAnyDep(deps, NODE_DEPS) || (pkg && pkg.bin)) {
    profile = 'node';
  } else if (fs.existsSync(path.join(projectDir, 'index.html'))) {
    profile = 'web';
  }

  return {
    profile,
    roots,
    semanticRoots: getSemanticRootsForProfile(profile),
    packageName: pkg && typeof pkg.name === 'string' ? pkg.name : path.basename(projectDir),
  };
}
