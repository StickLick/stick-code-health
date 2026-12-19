import { stripCommentsAndStrings } from './heuristics.mjs';

const EXPORT_RE = /^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const DEFAULT_EXPORT_FN_RE = /^\s*export\s+default\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/gm;
const NAMED_EXPORT_LIST_RE = /^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm;

export function extractExports(src) {
  const clean = stripCommentsAndStrings(String(src || ''));
  const names = [];
  const seen = new Set();
  const add = (name) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };
  for (const re of [EXPORT_RE, DEFAULT_EXPORT_FN_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(clean)) !== null) add(match[1]);
  }
  NAMED_EXPORT_LIST_RE.lastIndex = 0;
  let listMatch;
  while ((listMatch = NAMED_EXPORT_LIST_RE.exec(clean)) !== null) {
    for (const part of listMatch[1].split(',')) {
      const cleaned = part.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const exported = (asParts[1] || asParts[0]).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(exported) && exported !== 'default') add(exported);
    }
  }
  return names;
}

export function analyzeReuse(fileEntries, semanticRoots = []) {
  const lowerRoots = semanticRoots.map((r) => r.toLowerCase());
  const byRoot = new Map();
  const byExportName = new Map();
  const catalog = [];

  for (const entry of fileEntries) {
    const { relPath, text } = entry;
    const exports = extractExports(text);
    if (exports.length > 0) {
      catalog.push({ file: relPath, exports });
    }
    const lowerPath = relPath.toLowerCase();

    for (const root of lowerRoots) {
      const matched = lowerPath.includes(root) || exports.some((name) => name.toLowerCase().includes(root));
      if (!matched) continue;
      if (!byRoot.has(root)) byRoot.set(root, new Set());
      byRoot.get(root).add(relPath);
    }

    for (const name of exports) {
      const key = name.toLowerCase();
      if (key.length < 4 || ['main', 'init', 'default', 'config', 'setup', 'index', 'start', 'stop'].includes(key)) {
        continue;
      }
      if (!byExportName.has(key)) byExportName.set(key, { name, files: new Set() });
      byExportName.get(key).files.add(relPath);
    }
  }

  catalog.sort((a, b) => a.file.localeCompare(b.file));

  const clusters = [];
  for (const [root, fileSet] of byRoot.entries()) {
    if (fileSet.size >= 2) clusters.push({ root, files: [...fileSet].sort() });
  }
  clusters.sort((a, b) => b.files.length - a.files.length || a.root.localeCompare(b.root));

  const duplicateExports = [];
  for (const { name, files } of byExportName.values()) {
    if (files.size >= 2) duplicateExports.push({ name, files: [...files].sort() });
  }
  duplicateExports.sort((a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name));

  return {
    exportCount: catalog.reduce((sum, item) => sum + item.exports.length, 0),
    catalog,
    clusters: clusters.slice(0, 20),
    duplicateExports: duplicateExports.slice(0, 20),
  };
}

export function formatCatalogMarkdown(catalog, title = 'Symbol Catalog') {
  const lines = [`# ${title}`, '', '| File | Exports |', '| :--- | :--- |'];
  for (const entry of catalog || []) {
    lines.push(`| \`${entry.file}\` | ${entry.exports.map((e) => `\`${e}\``).join(', ')} |`);
  }
  if (!catalog || catalog.length === 0) {
    lines.push('| _none_ | - |');
  }
  return `${lines.join('\n')}\n`;
}
