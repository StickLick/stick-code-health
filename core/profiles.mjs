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

function collectRoots(projectDir) {
  const roots = [];
  const seen = new Set();

  const add = (rel) => {
    const norm = rel.replace(/\\/g, '/');
    if (seen.has(norm)) return;
    if (fs.existsSync(path.join(projectDir, rel))) {
      seen.add(norm);
      roots.push(norm);
    }
  };

  for (const r of CANDIDATE_SOURCE_ROOTS) {
    add(r);
  }

  for (const container of WORKSPACE_CONTAINERS) {
    const dir = path.join(projectDir, container);
    if (!fs.existsSync(dir)) continue;
    try {
      const children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const srcRel = `${container}/${child.name}/src`;
        const pkgRel = `${container}/${child.name}`;
        if (fs.existsSync(path.join(projectDir, srcRel))) {
          add(srcRel);
        } else if (fs.existsSync(path.join(projectDir, pkgRel, 'package.json'))) {
          add(pkgRel);
        }
      }
    } catch {
      // ignore unreadable dirs
    }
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

export function detectProfile(projectDir, requested = 'auto') {
  const pkg = readJsonSafe(path.join(projectDir, 'package.json'));
  const deps = collectAllDeps(pkg);
  const roots = collectRoots(projectDir);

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
