import fs from 'node:fs';
import path from 'node:path';
import { stripCommentsAndStrings } from './heuristics.mjs';

const EXPORT_RE = /^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const DEFAULT_EXPORT_FN_RE = /^\s*export\s+default\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/gm;
const NAMED_EXPORT_LIST_RE = /^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm;
const DETAIL_DECL_RE = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

function toAscii(str, maxLen = 80) {
  const flat = String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '/')
    .trim();
  if (!flat) return '';
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 3).trimEnd()}...` : flat;
}

function extractLeadingDoc(rawLines, lineIdx) {
  let i = lineIdx - 1;
  while (i >= 0 && rawLines[i].trim() === '') i -= 1;
  if (i < 0) return '';
  const line = rawLines[i].trim();
  if (line.startsWith('//')) {
    return toAscii(line.replace(/^\/\/+\s*/, ''), 64);
  }
  if (line.endsWith('*/')) {
    const start = Math.max(0, i - 12);
    for (let j = i; j >= start; j -= 1) {
      const t = rawLines[j].trim();
      if (t.startsWith('/*')) {
        const firstLine = rawLines.slice(j, i + 1)
          .map((l) => l.trim().replace(/^\/\*+\s?/, '').replace(/\*+\/$/, '').replace(/^\*\s?/, '').trim())
          .find((l) => l && !l.startsWith('@'));
        return toAscii(firstLine || '', 64);
      }
    }
  }
  return '';
}

function extractFileDoc(rawLines) {
  for (let i = 0; i < Math.min(rawLines.length, 16); i += 1) {
    const t = rawLines[i].trim();
    if (!t || t.startsWith('#!')) continue;
    if (t.startsWith('//')) return toAscii(t.replace(/^\/\/+\s*/, ''), 72);
    if (t.startsWith('/*')) {
      for (let j = i; j < Math.min(rawLines.length, i + 10); j += 1) {
        const line = rawLines[j].trim().replace(/^\/\*+\s?/, '').replace(/\*+\/$/, '').replace(/^\*\s?/, '').trim();
        if (line && !line.startsWith('@')) return toAscii(line, 72);
        if (rawLines[j].includes('*/')) break;
      }
    }
    break;
  }
  return '';
}

function extractBalancedParams(text, openParenIdx) {
  let depth = 0;
  for (let i = openParenIdx; i < Math.min(text.length, openParenIdx + 400); i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { params: text.slice(openParenIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function extractFnSignature(rawLines, lineIdx, name) {
  const chunk = rawLines.slice(lineIdx, Math.min(rawLines.length, lineIdx + 6)).join(' ');
  const nameIdx = chunk.indexOf(name);
  if (nameIdx < 0) return `${name}()`;
  const afterName = chunk.slice(nameIdx + name.length);
  const parenPos = afterName.indexOf('(');
  if (parenPos < 0 || parenPos > 90) return `${name}()`;
  const balanced = extractBalancedParams(afterName, parenPos);
  if (!balanced) return `${name}(...)`;
  const params = toAscii(balanced.params, 48);
  const tail = afterName.slice(balanced.endIdx + 1);
  const retMatch = tail.match(/^\s*:\s*([^={;]+?)(?=\s*(?:\{|=>|;|$))/);
  const ret = retMatch ? `: ${toAscii(retMatch[1], 24)}` : '';
  return `${name}(${params})${ret}`;
}

function extractConstSignature(rawLines, lineIdx, name) {
  const line = rawLines[lineIdx] || '';
  const eqIdx = line.indexOf('=');
  if (eqIdx >= 0) {
    const rhs = line.slice(eqIdx + 1).trim();
    if (/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.test(rhs)) {
      const parenPos = rhs.indexOf('(');
      if (parenPos >= 0) {
        const balanced = extractBalancedParams(rhs, parenPos);
        if (balanced) return `${name}(${toAscii(balanced.params, 44)})`;
      }
      return `${name}(...)`;
    }
  }
  return name;
}

export function extractDetailedExports(src) {
  const text = String(src || '');
  const rawLines = text.split(/\r?\n/);
  const cleanLines = stripCommentsAndStrings(text).split(/\r?\n/);
  const symbols = [];
  const seen = new Set();

  for (let i = 0; i < cleanLines.length; i += 1) {
    const m = cleanLines[i].match(DETAIL_DECL_RE);
    if (!m) continue;
    const rawKind = m[1];
    const name = m[2];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const lineNo = i + 1;
    let kind = 'const';
    let signature = name;
    if (rawKind.startsWith('function')) {
      kind = 'fn';
      signature = extractFnSignature(rawLines, i, name);
    } else if (rawKind === 'class') {
      kind = 'class';
      signature = `class ${name}`;
    } else if (rawKind === 'interface' || rawKind === 'type' || rawKind === 'enum') {
      kind = 'type';
      signature = name;
    } else {
      signature = extractConstSignature(rawLines, i, name);
      if (signature.includes('(')) kind = 'fn';
    }
    const doc = extractLeadingDoc(rawLines, i);
    symbols.push({ name, kind, line: lineNo, signature, doc });
  }

  for (const name of extractExports(text)) {
    if (!seen.has(name)) {
      seen.add(name);
      symbols.push({ name, kind: 'const', line: 0, signature: name, doc: '' });
    }
  }

  return {
    lines: rawLines.length,
    role: extractFileDoc(rawLines),
    symbols,
  };
}

export function getLayerName(relPath) {
  const parts = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  if (parts[0] === 'src' && parts.length >= 3) return `src/${parts[1]}`;
  if (parts[0] === 'packages' && parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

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
    const detail = extractDetailedExports(text);
    const exports = detail.symbols.map((s) => s.name);
    if (exports.length > 0) {
      catalog.push({
        file: relPath,
        layer: getLayerName(relPath),
        lines: detail.lines,
        role: detail.role,
        exports,
        symbols: detail.symbols,
      });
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

function formatEntryLine(entry) {
  const syms = Array.isArray(entry.symbols) ? entry.symbols : (entry.exports || []).map((n) => ({ name: n, kind: 'const', line: 0, signature: n, doc: '' }));
  const callables = syms.filter((s) => s.kind === 'fn' || s.kind === 'class');
  const consts = syms.filter((s) => s.kind === 'const');
  const types = syms.filter((s) => s.kind === 'type');
  const parts = [];
  for (const s of callables.slice(0, 10)) {
    const loc = s.line > 0 ? `L${s.line}:` : '';
    const doc = s.doc ? ` // ${s.doc}` : '';
    parts.push(`\`${loc}${s.signature}\`${doc}`);
  }
  if (callables.length > 10) parts.push(`+${callables.length - 10} more fn`);
  if (consts.length > 0) {
    const shown = consts.slice(0, 6).map((s) => `\`${s.signature}\``).join(', ');
    parts.push(`const: ${shown}${consts.length > 6 ? ` (+${consts.length - 6})` : ''}`);
  }
  if (types.length > 0) {
    const shown = types.slice(0, 5).map((s) => `\`${s.name}\``).join(', ');
    parts.push(`types: ${shown}${types.length > 5 ? ` (+${types.length - 5})` : ''}`);
  }
  const locNote = entry.lines ? ` (${entry.lines}L)` : '';
  const roleNote = entry.role ? ` - ${entry.role}` : '';
  return `- \`${entry.file}\`${locNote}${roleNote}: ${parts.join('; ') || '-'}`;
}

export function formatCodeMapMarkdown(catalog, title = 'Project Code Map', meta = {}) {
  const items = Array.isArray(catalog) ? catalog : [];
  const lines = [
    `# ${toAscii(title, 90)}`,
    '<!-- AUTO-GENERATED by stick-code-health. Reuse existing exported helpers before writing new ones. -->',
    `- **Modules:** ${items.length} | **Exports:** ${items.reduce((s, e) => s + (e.exports ? e.exports.length : 0), 0)}${meta.updatedAt ? ` | **Updated:** ${meta.updatedAt}` : ''}`,
  ];
  if (items.length === 0) {
    lines.push('', '_No exported symbols found._');
    return `${lines.join('\n')}\n`;
  }
  const byLayer = new Map();
  for (const entry of items) {
    const layer = entry.layer || getLayerName(entry.file);
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push(entry);
  }
  const layers = [...byLayer.keys()].sort();
  lines.push(`- **Layers:** ${layers.map((l) => `\`${l}\` (${byLayer.get(l).length})`).join(', ')}`);
  for (const layer of layers) {
    lines.push('', `## ${layer}`);
    for (const entry of byLayer.get(layer)) {
      lines.push(formatEntryLine(entry));
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatCatalogMarkdown(catalog, title = 'Symbol Catalog') {
  return formatCodeMapMarkdown(catalog, title);
}

export function getDefaultCodeMapPath(projectDir) {
  return path.join(path.resolve(projectDir), '.agents', 'CODE_MAP.md');
}

export function updateCodeMapForFile(projectDir, absFile) {
  const mapPath = getDefaultCodeMapPath(projectDir);
  if (!fs.existsSync(mapPath) || !fs.existsSync(absFile)) return false;
  const relPath = path.relative(projectDir, absFile).replace(/\\/g, '/');
  if (relPath.startsWith('..') || relPath.startsWith('.agents/')) return false;
  let text;
  try {
    text = fs.readFileSync(absFile, 'utf8');
  } catch {
    return false;
  }
  const detail = extractDetailedExports(text);
  const exports = detail.symbols.map((s) => s.name);
  const layer = getLayerName(relPath);
  const newLine = exports.length > 0
    ? formatEntryLine({ file: relPath, layer, lines: detail.lines, role: detail.role, exports, symbols: detail.symbols })
    : null;

  let mapText;
  try {
    mapText = fs.readFileSync(mapPath, 'utf8');
  } catch {
    return false;
  }
  const mapLines = mapText.split(/\r?\n/);
  const prefix = `- \`${relPath}\``;
  const existingIdx = mapLines.findIndex((l) => l.startsWith(prefix));
  if (existingIdx >= 0) {
    if (newLine) mapLines[existingIdx] = newLine;
    else mapLines.splice(existingIdx, 1);
  } else if (newLine) {
    const header = `## ${layer}`;
    const secIdx = mapLines.indexOf(header);
    if (secIdx >= 0) {
      let insertAt = secIdx + 1;
      while (insertAt < mapLines.length && mapLines[insertAt].startsWith('- ')) insertAt += 1;
      mapLines.splice(insertAt, 0, newLine);
    } else {
      mapLines.push('', header, newLine);
    }
  } else {
    return false;
  }
  try {
    fs.writeFileSync(mapPath, `${mapLines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function formatCodeMapDigest(projectDir, maxChars = 1700) {
  const mapPath = getDefaultCodeMapPath(projectDir);
  if (!fs.existsSync(mapPath)) return null;
  let raw;
  try {
    raw = fs.readFileSync(mapPath, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const out = [
    '[stick-code-health] Live Code Map is available at `.agents/CODE_MAP.md`.',
    'BEFORE writing any new helper/util/module, check `.agents/CODE_MAP.md` and reuse existing functions instead of duplicating logic.',
  ];
  const metaLines = lines.filter((l) => l.startsWith('- **Modules:**') || l.startsWith('- **Layers:**'));
  out.push(...metaLines);

  const entryLines = lines.filter((l) => l.startsWith('- `'));
  const prioritized = [
    ...entryLines.filter((l) => /(?:util|helper|shared|common|math|format|core|sim|lib|store|i18n)/i.test(l.split(':')[0])),
    ...entryLines.filter((l) => !/(?:util|helper|shared|common|math|format|core|sim|lib|store|i18n)/i.test(l.split(':')[0])),
  ];
  let budget = maxChars - out.join('\n').length;
  const shown = [];
  for (const line of prioritized) {
    const compact = line.length > 160 ? `${line.slice(0, 157)}...` : line;
    if (budget - compact.length - 1 < 80) break;
    shown.push(compact);
    budget -= compact.length + 1;
  }
  if (shown.length > 0) {
    out.push('Key reusable modules (read `.agents/CODE_MAP.md` for full list):', ...shown);
  }
  return out.join('\n');
}
