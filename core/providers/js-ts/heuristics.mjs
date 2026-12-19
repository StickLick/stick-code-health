const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'try', 'catch', 'with', 'do', 'else', 'finally', 'return']);
const REGEX_PREFIX_CHARS = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '~', '^', '<', '>']);
const REGEX_PREFIX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await']);
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const DATA_FILE_NAME_RE = /(?:^|[._-])(?:seeds?|levels?|campaign|fixtures?|catalog|dict|wordlist|locales?|translations?|data)(?:[._-]|\.[cm]?[jt]sx?$)/i;
const THREE_IMPORT_RE = /\bfrom\s+['"]three(?:\/[^'"]*)?['"]/;

export function isTestFile(relPath) {
  return TEST_FILE_RE.test(relPath.replace(/\\/g, '/'));
}

function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true;
  if (REGEX_PREFIX_CHARS.has(prevChar)) return true;
  return REGEX_PREFIX_KEYWORDS.has(prevWord);
}

export function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  const len = src.length;
  const tplStack = [];
  let prevChar = '';
  let prevWord = '';

  const recordChar = (ch) => {
    if (/\s/.test(ch)) return;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord = prevChar && /[A-Za-z0-9_$]/.test(prevChar) ? prevWord + ch : ch;
    } else {
      prevWord = '';
    }
    prevChar = ch;
  };

  const scanTemplateText = () => {
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        out += src[i + 1] === '\n' ? ' \n' : '  ';
        i += 2;
      } else if (ch === '`') {
        out += ' ';
        i += 1;
        recordChar('`');
        return;
      } else if (ch === '$' && src[i + 1] === '{') {
        out += '  ';
        i += 2;
        tplStack.push(0);
        prevChar = '{';
        prevWord = '';
        return;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
    }
  };

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') { out += ' '; i += 1; }
    } else if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) { out += '  '; i += 2; }
    } else if (ch === "'" || ch === '"') {
      const q = ch;
      out += ' ';
      i += 1;
      while (i < len) {
        if (src[i] === '\\') { out += src[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue; }
        if (src[i] === q) { out += ' '; i += 1; break; }
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      prevChar = q;
      prevWord = '';
    } else if (ch === '`') {
      out += ' ';
      i += 1;
      scanTemplateText();
    } else if (ch === '/' && canStartRegex(prevChar, prevWord)) {
      out += ' ';
      i += 1;
      let inClass = false;
      while (i < len && src[i] !== '\n') {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) { out += ' '; i += 1; break; }
        out += ' ';
        i += 1;
      }
      while (i < len && /[a-z]/i.test(src[i])) { out += ' '; i += 1; }
      prevChar = ')';
      prevWord = '';
    } else if (tplStack.length > 0 && ch === '{') {
      tplStack[tplStack.length - 1] += 1;
      out += ch;
      i += 1;
      recordChar(ch);
    } else if (tplStack.length > 0 && ch === '}') {
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop();
        out += ' ';
        i += 1;
        scanTemplateText();
      } else {
        tplStack[tplStack.length - 1] -= 1;
        out += ch;
        i += 1;
        recordChar(ch);
      }
    } else {
      out += ch;
      i += 1;
      recordChar(ch);
    }
  }
  return out;
}

function detectFunctionName(prefix, prevLine) {
  const fnDecl = prefix.match(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{=]+)?$/);
  if (fnDecl) return fnDecl[1];
  const arrowAssign = prefix.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*$/);
  if (arrowAssign) return arrowAssign[1];
  const propArrow = prefix.match(/(?:^|[,{;])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)\s*$/);
  if (propArrow) return propArrow[1];
  const method = prefix.match(/^\s*(?:public|private|protected|static|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{=]+)?$/);
  if (method && !CONTROL_KEYWORDS.has(method[1])) return method[1];
  if (/=>\s*$/.test(prefix) && prevLine) {
    const prevAssign = prevLine.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
    if (prevAssign) return prevAssign[1];
  }
  return null;
}

function countControlOpeners(segment) {
  const noElseIf = segment.replace(/\belse\s+if\b/g, 'elif');
  const m = noElseIf.match(/\b(?:if|for|while|switch|try|catch)\b/g);
  return m ? m.length : 0;
}

function analyzeFunctions(cleanSrc, relPath, maxFnLines, maxDepth) {
  const lines = cleanSrc.split(/\r?\n/);
  const godFunctions = [];
  const deepNesting = [];
  const stack = [];
  let braceDepth = 0;
  let fnCount = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    const prevLine = idx > 0 ? lines[idx - 1] : '';
    let segStart = 0;

    for (let pos = 0; pos < line.length; pos += 1) {
      const ch = line[pos];
      if (ch === '{') {
        const segment = line.slice(segStart, pos);
        segStart = pos + 1;
        const fnName = detectFunctionName(segment, prevLine);
        if (fnName) {
          fnCount += 1;
          stack.push({ name: fnName, startLine: lineNo, entryDepth: braceDepth, controlDepth: 0, maxControl: 0, pending: [] });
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
      }
    }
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

function countUnsafeEventListeners(cleanSrc) {
  const re = /\.addEventListener\s*\(/g;
  const hasAbortController = /\bnew\s+AbortController\b/.test(cleanSrc);
  let unsafe = 0;
  let match;
  while ((match = re.exec(cleanSrc)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const callText = findBalancedCallSlice(cleanSrc, openIdx);
    const isSafe = /\bonce\s*:\s*true\b/.test(callText)
      || /\bsignal\s*:/.test(callText)
      || (hasAbortController && /\bsignal\b/.test(callText));
    if (!isSafe) unsafe += 1;
  }
  return unsafe;
}

function detectLeaks(rawSrc, cleanSrc, relPath) {
  const leaks = [];
  const checkPair = (kind, alloc, clean) => {
    if (alloc > 0 && clean === 0) leaks.push({ file: relPath, kind, alloc, clean });
  };

  checkPair('addEventListener', countUnsafeEventListeners(cleanSrc), countPattern(cleanSrc, /\.removeEventListener\s*\(/g));
  checkPair('setInterval', countPattern(cleanSrc, /\bsetInterval\s*\(/g), countPattern(cleanSrc, /\bclearInterval\s*\(/g));
  checkPair('requestAnimationFrame', countPattern(cleanSrc, /\brequestAnimationFrame\s*\(/g), countPattern(cleanSrc, /\bcancelAnimationFrame\s*\(/g));
  checkPair('DOM Observer', countPattern(cleanSrc, /\bnew\s+(?:Resize|Intersection|Mutation)Observer\s*\(/g), countPattern(cleanSrc, /\.disconnect\s*\(/g));
  checkPair('WebSocket/EventSource', countPattern(cleanSrc, /\bnew\s+(?:WebSocket|EventSource)\s*\(/g), countPattern(cleanSrc, /\.close\s*\(/g));
  checkPair('URL.createObjectURL', countPattern(cleanSrc, /\bURL\.createObjectURL\s*\(/g), countPattern(cleanSrc, /\bURL\.revokeObjectURL\s*\(/g));

  if (/\buseEffect\s*\(/.test(cleanSrc)) {
    const hasSub = /\buseEffect\s*\([\s\S]{0,600}?(?:\.addEventListener\s*\(|\bsetInterval\s*\(|\bsubscribe\s*\(|\bnew\s+WebSocket\s*\()/.test(cleanSrc);
    const hasCleanup = /\breturn\s*(?:\(\s*\)\s*=>|function\b|\()/.test(cleanSrc);
    if (hasSub && !hasCleanup) leaks.push({ file: relPath, kind: 'React useEffect cleanup', alloc: 1, clean: 0 });
  }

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
