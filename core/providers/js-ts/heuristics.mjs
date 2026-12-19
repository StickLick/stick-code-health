const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'try', 'catch', 'with', 'do', 'else', 'finally', 'return']);
const REGEX_PREFIX_CHARS = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '~', '^']);
const REGEX_PREFIX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await']);
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const DATA_FILE_NAME_RE = /(?:^|[._-])(?:seeds?|levels?|campaign|fixtures?|catalog|dict|wordlist|locales?|translations?|data)(?:[._-]|\.[cm]?[jt]sx?$)/i;
const THREE_IMPORT_RE = /\bfrom\s+['"]three(?:\/[^'"]*)?['"]/;

export function isTestFile(relPath) {
  return TEST_FILE_RE.test(relPath.replace(/\\/g, '/'));
}

function canStartRegex(prevChar, prevWord, prevTwo) {
  if (!prevChar) return true;
  if (prevTwo === '=>') return true;
  if (REGEX_PREFIX_CHARS.has(prevChar)) return true;
  return REGEX_PREFIX_KEYWORDS.has(prevWord);
}

function scanQuoted(src, start, quote) {
  let i = start + 1;
  let out = ' ';
  while (i < src.length) {
    if (src[i] === '\\') { out += src[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue; }
    if (src[i] === quote) { out += ' '; i += 1; break; }
    out += src[i] === '\n' ? '\n' : ' ';
    i += 1;
  }
  return { i, out };
}

function scanRegexLiteral(src, start) {
  let i = start + 1;
  let out = ' ';
  let inClass = false;
  while (i < src.length && src[i] !== '\n') {
    if (src[i] === '\\') { out += '  '; i += 2; continue; }
    if (src[i] === '[') inClass = true;
    else if (src[i] === ']') inClass = false;
    else if (src[i] === '/' && !inClass) { out += ' '; i += 1; break; }
    out += ' ';
    i += 1;
  }
  while (i < src.length && /[a-z]/i.test(src[i])) { out += ' '; i += 1; }
  return { i, out };
}

function scanTemplateSegment(src, start) {
  let i = start;
  let out = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { out += src[i + 1] === '\n' ? ' \n' : '  '; i += 2; }
    else if (ch === '`') { return { i: i + 1, out: `${out} `, kind: 'end' }; }
    else if (ch === '$' && src[i + 1] === '{') { return { i: i + 2, out: `${out}  `, kind: 'expr' }; }
    else { out += ch === '\n' ? '\n' : ' '; i += 1; }
  }
  return { i, out, kind: 'eof' };
}

function stripCommentsCore(src, preserveStrings) {
  let out = '';
  let i = 0;
  const len = src.length;
  const tplStack = [];
  let prevChar = '';
  let prevTwo = '';
  let prevWord = '';

  const recordChar = (ch) => {
    if (/\s/.test(ch)) return;
    prevTwo = `${prevChar}${ch}`;
    prevWord = /[A-Za-z0-9_$]/.test(ch) ? (prevChar && /[A-Za-z0-9_$]/.test(prevChar) ? prevWord + ch : ch) : '';
    prevChar = ch;
  };
  const applyTemplate = (seg) => {
    out += seg.out; i = seg.i;
    if (seg.kind === 'expr') { tplStack.push(0); prevChar = '{'; prevTwo = '${'; prevWord = ''; }
    else if (seg.kind === 'end') recordChar('`');
  };

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') { out += ' '; i += 1; }
    } else if (ch === '/' && next === '*') {
      out += '  '; i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      if (i < len) { out += '  '; i += 2; }
    } else if (ch === "'" || ch === '"' || (preserveStrings && ch === '`')) {
      const start = i;
      const q = scanQuoted(src, i, ch);
      out += preserveStrings ? src.slice(start, q.i) : q.out;
      i = q.i; prevTwo = `${prevChar}${ch}`; prevChar = ch; prevWord = '';
    } else if (!preserveStrings && ch === '`') {
      out += ' '; i += 1; applyTemplate(scanTemplateSegment(src, i));
    } else if (ch === '/' && canStartRegex(prevChar, prevWord, prevTwo)) {
      const start = i;
      const r = scanRegexLiteral(src, i);
      out += preserveStrings ? src.slice(start, r.i) : r.out;
      i = r.i; prevChar = ')'; prevTwo = '/)'; prevWord = '';
    } else if (!preserveStrings && tplStack.length > 0 && ch === '{') {
      tplStack[tplStack.length - 1] += 1; out += ch; i += 1; recordChar(ch);
    } else if (!preserveStrings && tplStack.length > 0 && ch === '}') {
      if (tplStack[tplStack.length - 1] === 0) { tplStack.pop(); out += ' '; i += 1; applyTemplate(scanTemplateSegment(src, i)); }
      else { tplStack[tplStack.length - 1] -= 1; out += ch; i += 1; recordChar(ch); }
    } else {
      out += ch; i += 1; recordChar(ch);
    }
  }
  return out;
}

export function stripCommentsPreserveStrings(src) {
  return stripCommentsCore(src, true);
}

export function stripCommentsAndStrings(src) {
  return stripCommentsCore(src, false);
}

function findMatchingParenBack(text, closeIdx) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i -= 1) {
    if (text[i] === ')') depth += 1;
    else if (text[i] === '(') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripTrailingGeneric(head) {
  let s = head.trimEnd();
  if (!s.endsWith('>')) return s;
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i -= 1) {
    if (s[i] === '>') depth += 1;
    else if (s[i] === '<') {
      depth -= 1;
      if (depth === 0) return s.slice(0, i).trimEnd();
    }
  }
  return s;
}

function detectFunctionName(sig) {
  const norm = sig.replace(/\s+/g, ' ').trim();
  if (!norm) return null;

  const arrowIdx = norm.lastIndexOf('=>');
  if (arrowIdx >= 0 && /^\s*$/.test(norm.slice(arrowIdx + 2))) {
    const beforeArrow = norm.slice(0, arrowIdx).trimEnd();
    const assignMatch = beforeArrow.match(/(?:^|[,{;]\s*|\b(?:const|let|var)\s+)([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([\s\S]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?$/);
    if (assignMatch && !CONTROL_KEYWORDS.has(assignMatch[1])) return assignMatch[1];
    const propMatch = beforeArrow.match(/(?:^|[,{;])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([\s\S]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?$/);
    if (propMatch && !CONTROL_KEYWORDS.has(propMatch[1])) return propMatch[1];
    return null;
  }

  // Strip optional TypeScript return type annotation after parameter ')'
  let closeParen = -1;
  let depth = 0;
  for (let i = norm.length - 1; i >= 0; i -= 1) {
    const c = norm[i];
    if (c === ')' && depth === 0) { closeParen = i; break; }
    if (c === '>' || c === ']' || c === '}') depth += 1;
    else if (c === '<' || c === '[' || c === '{') depth = Math.max(0, depth - 1);
  }
  if (closeParen < 0) return null;
  const afterParen = norm.slice(closeParen + 1).trim();
  if (afterParen && !afterParen.startsWith(':')) return null;

  const openParen = findMatchingParenBack(norm, closeParen);
  if (openParen < 0) return null;
  const head = stripTrailingGeneric(norm.slice(0, openParen));

  const fnDecl = head.match(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)$/);
  if (fnDecl) return fnDecl[1];
  const propFn = head.match(/(?:^|[,{;])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?function\s*\*?$/);
  if (propFn) return propFn[1];
  const method = head.match(/^(?:export\s+)?(?:default\s+)?(?:public|private|protected|static|readonly|override|abstract|async|get|set|\s)*\*?\s*([A-Za-z_$][\w$]*)$/);
  if (method && !CONTROL_KEYWORDS.has(method[1])) return method[1];
  return null;
}

function countControlOpeners(segment) {
  const noElseIf = segment.replace(/\belse\s+if\b/g, 'elif');
  const m = noElseIf.match(/\b(?:if|for|while|switch|try|catch)\b/g);
  return m ? m.length : 0;
}

function isReturnTypeBrace(sigBuf) {
  return /\)\s*:\s*(?:[A-Za-z_$][\w$.<>[\]|&\s]*&\s*)?$/.test(sigBuf);
}

function analyzeFunctions(cleanSrc, relPath, maxFnLines, maxDepth) {
  const lines = cleanSrc.split(/\r?\n/);
  const godFunctions = [];
  const deepNesting = [];
  const stack = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let typeBraceDepth = 0;
  let fnCount = 0;
  let sigBuf = '';
  let sigStartLine = 1;

  const appendSig = (ch, lineNo) => {
    if (!sigBuf.trim() && !/\s/.test(ch)) sigStartLine = lineNo;
    sigBuf = sigBuf.length > 900 ? sigBuf.slice(-600) + ch : sigBuf + ch;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    let segStart = 0;

    for (let pos = 0; pos < line.length; pos += 1) {
      const ch = line[pos];
      if (ch === '(') { parenDepth += 1; appendSig(ch, lineNo); continue; }
      if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); appendSig(ch, lineNo); continue; }
      if (parenDepth > 0) { appendSig(ch, lineNo); continue; }

      if (typeBraceDepth > 0) {
        if (ch === '{') typeBraceDepth += 1;
        else if (ch === '}') { typeBraceDepth -= 1; if (typeBraceDepth === 0) appendSig(' _T ', lineNo); }
        continue;
      }

      if (ch === ';') { sigBuf = ''; segStart = pos + 1; continue; }
      if (ch === '{') {
        const segment = line.slice(segStart, pos);
        segStart = pos + 1;
        if (isReturnTypeBrace(sigBuf)) { typeBraceDepth = 1; continue; }
        const fnName = detectFunctionName(sigBuf);
        const startLine = sigBuf.trim() ? sigStartLine : lineNo;
        sigBuf = '';
        if (fnName) {
          fnCount += 1;
          stack.push({ name: fnName, startLine, entryDepth: braceDepth, controlDepth: 0, maxControl: 0, pending: [] });
        } else if (stack.length > 0) {
          const added = countControlOpeners(segment);
          if (added > 0) {
            const top = stack[stack.length - 1];
            top.controlDepth += added;
            if (top.controlDepth > top.maxControl) top.maxControl = top.controlDepth;
            top.pending.push({ depth: braceDepth + 1, added });
          }
        }
        braceDepth += 1;
      } else if (ch === '}') {
        sigBuf = '';
        segStart = pos + 1;
        const active = stack.length > 0 ? stack[stack.length - 1] : null;
        if (active && active.pending.length > 0 && active.pending[active.pending.length - 1].depth === braceDepth) {
          active.controlDepth -= active.pending.pop().added;
        }
        braceDepth = Math.max(0, braceDepth - 1);
        while (stack.length > 0 && braceDepth <= stack[stack.length - 1].entryDepth) {
          const finished = stack.pop();
          const span = lineNo - finished.startLine + 1;
          if (span > maxFnLines) {
            godFunctions.push({ file: relPath, name: finished.name, line: finished.startLine, lines: span, maxDepth: finished.maxControl });
          }
          if (finished.maxControl > maxDepth) {
            deepNesting.push({ file: relPath, name: finished.name, line: finished.startLine, lines: span, maxDepth: finished.maxControl });
          }
        }
      } else {
        appendSig(ch, lineNo);
      }
    }
    if (parenDepth === 0 && sigBuf) sigBuf += '\n';
  }

  return { godFunctions, deepNesting, fnCount };
}

function countPattern(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

function findBalancedCallSlice(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return src.slice(openIdx);
}

function collectSignalOptionVars(cleanSrc) {
  const vars = new Set();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\{[^;{}]*\bsignal\b[^;{}]*\}|[^;\n]*\.signal\b)/g;
  let m;
  while ((m = re.exec(cleanSrc)) !== null) vars.add(m[1]);
  return vars;
}

function countUnsafeEventListeners(cleanSrc) {
  const re = /\.addEventListener\s*\(/g;
  const hasAbortController = /\bnew\s+AbortController\b/.test(cleanSrc);
  const signalVars = collectSignalOptionVars(cleanSrc);
  const signalVarRes = [...signalVars].map((name) => new RegExp(`\\b${name}\\b`));
  let unsafe = 0;
  let match;
  while ((match = re.exec(cleanSrc)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const callText = findBalancedCallSlice(cleanSrc, openIdx);
    const isSafe = /\bonce\s*:\s*true\b/.test(callText)
      || /\bsignal\s*:/.test(callText)
      || (hasAbortController && /\bsignal\b/.test(callText))
      || signalVarRes.some((vRe) => vRe.test(callText));
    if (!isSafe) unsafe += 1;
  }
  return unsafe;
}

function countLoopingRaf(cleanSrc) {
  const re = /\brequestAnimationFrame\s*\(/g;
  let total = 0;
  let looping = 0;
  let match;
  while ((match = re.exec(cleanSrc)) !== null) {
    total += 1;
    const slice = findBalancedCallSlice(cleanSrc, match.index + match[0].length - 1);
    const inner = slice.slice(1, -1).trim();
    const isInline = /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|^function\b/.test(inner);
    const isRecursive = /\brequestAnimationFrame\s*\(/.test(inner);
    if (!isInline || isRecursive) looping += 1;
  }
  return total >= 2 && looping === 0 ? 0 : looping;
}

function countUnsafeUseEffects(cleanSrc) {
  const re = /\buseEffect\s*\(/g;
  let missing = 0;
  let match;
  while ((match = re.exec(cleanSrc)) !== null) {
    const slice = findBalancedCallSlice(cleanSrc, match.index + match[0].length - 1);
    const hasSub = /(?:\.addEventListener\s*\(|\bsetInterval\s*\(|\bsubscribe\s*\(|\bnew\s+WebSocket\s*\()/.test(slice);
    if (!hasSub) continue;
    const hasCleanup = /\breturn\s+(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b|[A-Za-z_$][\w$]*\s*[;}\n])/.test(slice);
    if (!hasCleanup) missing += 1;
  }
  return missing;
}

function detectLeaks(rawSrc, cleanSrc, relPath) {
  const leaks = [];
  const checkPair = (kind, alloc, clean) => {
    if (alloc > 0 && clean === 0) leaks.push({ file: relPath, kind, alloc, clean });
  };

  checkPair('addEventListener', countUnsafeEventListeners(cleanSrc), countPattern(cleanSrc, /\.removeEventListener\s*\(/g));
  checkPair('setInterval', countPattern(cleanSrc, /\bsetInterval\s*\(/g), countPattern(cleanSrc, /\bclearInterval\s*\(/g));
  checkPair('requestAnimationFrame', countLoopingRaf(cleanSrc), countPattern(cleanSrc, /\bcancelAnimationFrame\s*\(/g));
  checkPair('DOM Observer', countPattern(cleanSrc, /\bnew\s+(?:Resize|Intersection|Mutation)Observer\s*\(/g), countPattern(cleanSrc, /\.disconnect\s*\(/g));
  checkPair('WebSocket/EventSource', countPattern(cleanSrc, /\bnew\s+(?:WebSocket|EventSource)\s*\(/g), countPattern(cleanSrc, /\.close\s*\(/g));
  checkPair('URL.createObjectURL', countPattern(cleanSrc, /\bURL\.createObjectURL\s*\(/g), countPattern(cleanSrc, /\bURL\.revokeObjectURL\s*\(/g));

  const badEffects = countUnsafeUseEffects(cleanSrc);
  if (badEffects > 0) leaks.push({ file: relPath, kind: 'React useEffect cleanup', alloc: badEffects, clean: 0 });

  const usesThree = /\bTHREE\b/.test(cleanSrc) || THREE_IMPORT_RE.test(rawSrc);
  if (usesThree) {
    const threeNsAllocs = countPattern(cleanSrc, /\bnew\s+THREE\.\w*(?:Geometry|Material|Texture|WebGLRenderTarget|PMREMGenerator)\s*\(/g);
    const namedAllocs = THREE_IMPORT_RE.test(rawSrc)
      ? countPattern(cleanSrc, /\bnew\s+(?:[A-Z]\w*)?(?:Geometry|Material|Texture|WebGLRenderTarget|PMREMGenerator)\s*\(/g)
      : 0;
    checkPair('THREE GPU alloc', threeNsAllocs + namedAllocs, countPattern(cleanSrc, /\.dispose\s*\(/g));
  }

  return leaks;
}

function computeDataLiteralRatio(rawSrc) {
  let nonEmpty = 0;
  let dataLike = 0;
  for (const raw of rawSrc.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
    nonEmpty += 1;
    if (/^[[\]{}(),;]+$/.test(t)
      || /^(?:['"`].*['"`]|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null|undefined)[,;\]}]*$/i.test(t)
      || /^\[[\s\d.,'"`+-]*\][,;]?$/.test(t)
      || /^(?:['"`][^'"`]+['"`]|[A-Za-z_$][\w$]*)\s*:\s*(?:['"`].*['"`]|-?\d|true\b|false\b|null\b|\[|\{)/.test(t)
      || /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*=\s*[[{]/.test(t)) dataLike += 1;
  }
  return nonEmpty > 0 ? dataLike / nonEmpty : 0;
}

export function analyzeFileHeuristics(relPath, rawSrc, opts = {}) {
  const maxLines = opts.maxLines || 450;
  const maxFnLines = opts.maxFnLines || 70;
  const maxDepth = opts.maxDepth || 4;
  const lineCount = rawSrc.split(/\r?\n/).length;
  const isTest = isTestFile(relPath);
  if (isTest) return { lines: lineCount, godFiles: [], dataFiles: [], godFunctions: [], deepNesting: [], leaks: [] };

  const cleanSrc = stripCommentsAndStrings(rawSrc);
  const { godFunctions, deepNesting, fnCount } = analyzeFunctions(cleanSrc, relPath, maxFnLines, maxDepth);
  const leaks = detectLeaks(rawSrc, cleanSrc, relPath);
  const godFiles = [];
  const dataFiles = [];
  if (lineCount > maxLines) {
    const ctrlCount = countPattern(cleanSrc, /\b(?:if|for|while|switch|try)\b/g);
    const baseName = relPath.replace(/\\/g, '/').split('/').pop() || '';
    const dataRatio = computeDataLiteralRatio(rawSrc);
    const isData = godFunctions.length === 0 && fnCount <= 3 && ctrlCount <= 5
      && (dataRatio >= 0.65 || (DATA_FILE_NAME_RE.test(baseName) && dataRatio >= 0.45));
    if (isData) dataFiles.push({ file: relPath, lines: lineCount });
    else godFiles.push({ file: relPath, lines: lineCount, excess: lineCount - maxLines });
  }
  return { lines: lineCount, godFiles, dataFiles, godFunctions, deepNesting, leaks };
}
