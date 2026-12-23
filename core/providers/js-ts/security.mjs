import fs from 'node:fs';
import path from 'node:path';
import { runCmd } from './tools.mjs';
import { stripCommentsAndStrings, stripCommentsPreserveStrings } from './heuristics.mjs';

const ENV_ALLOWLIST = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.schema', '.env.dist',
]);

const DUMMY_VALUE_RE = /(?:example|your[_-]|placeholder|replace[_-]?me|dummy|fake|sample|test[_-]|changeme|password|localhost|\*{3,}|x{4,}|<[^>]+>|process\.env|\$\{)/i;

const EXPLICIT_SECRET_PATTERNS = [
  { rule: 'OpenAI/Anthropic API key', re: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{20,}/, requireMixedOrDigit: true },
  { rule: 'Stripe live key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { rule: 'npm access token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { rule: 'HuggingFace token', re: /\bhf_[A-Za-z0-9]{25,}\b/ },
  { rule: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { rule: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { rule: 'Slack token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/ },
  { rule: 'Telegram bot token', re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { rule: 'Private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { rule: 'JWT token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { rule: 'Database URL with credentials', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s'"`]+:[^@\s'"`]{8,}@[^/\s'"`]+/i, checkDummy: true },
];

const GENERIC_SECRET_RE = /\b(?:api_?key|secret|password|passwd|access_?token|auth_?token|client_?secret)\b\s*[:=]\s*(['"`])([^'"`\n]{16,})\1/i;
const STATIC_HTML_LITERAL_RE = /\.(?:inner|outer)HTML\s*[+]?=\s*(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`$\\]|\$(?!\{))*`)\s*(?:;|$)/;
const CHILD_PROCESS_IMPORT_RE = /(?:from\s+['"](?:node:)?child_process['"]|require\s*\(\s*['"](?:node:)?child_process['"]\))/;

const CODE_SINK_PATTERNS = [
  { rule: 'dynamic HTML injection (inner/outerHTML)', re: /\.(?:inner|outer)HTML\s*[+]?=/, skipIf: (_c, rawLine) => STATIC_HTML_LITERAL_RE.test(rawLine) },
  { rule: 'dangerouslySetInnerHTML usage', re: /\bdangerouslySetInnerHTML\b/ },
  { rule: 'insertAdjacentHTML usage', re: /\binsertAdjacentHTML\s*\(/ },
  { rule: 'document.write usage', re: /\bdocument\.write(?:ln)?\s*\(/ },
  { rule: 'dynamic code execution (eval)', re: /(?:(?<![.\w$])eval|\b(?:window|globalThis|self)\.eval)\s*\(/ },
  { rule: 'dynamic code execution (new Function)', re: /\bnew\s+Function\s*\(/ },
  { rule: 'TLS rejectUnauthorized disabled', re: /\brejectUnauthorized\s*:\s*false\b/ },
];

const BRACKET_HTML_EVAL_RE = /\[\s*['"`](?:innerHTML|outerHTML)['"`]\s*\]\s*[+]?=|\[\s*['"`]eval['"`]\s*\]\s*\(/g;
const JS_URL_RE = /['"`]\s*javascript\s*:/gi;
const SQL_TEMPLATE_RE = /`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^`]*\$\{[^`]*`/gi;
const EXEC_SYNC_MULTILINE_RE = /\bexecSync\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)/g;
const EXEC_MULTILINE_RE = /(?:(?<![.\w$])exec|\b(?:child_?process|cp|proc)\.exec)\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)/g;
const SPAWN_SHELL_RE = /\bspawn(?:Sync)?\s*\([^)]*\{[^}]*\bshell\s*:\s*true\b/g;

const INSECURE_RNG_RE = /\bMath\.random\s*\(/;
const SENSITIVE_CTX_RE = /\b(?:token|secret|password|passwd|auth|nonce|api[_-]?key|salt|otp|session[_-]?id)\b/i;
const CORS_WILDCARD_RE = /cors\s*\([^)]*origin\s*:\s*['"`]\*['"`][^)]*credentials\s*:\s*true/is;
const CORS_WILDCARD_REV_RE = /cors\s*\([^)]*credentials\s*:\s*true[^)]*origin\s*:\s*['"`]\*['"`]/is;

function shannonEntropy(str) {
  if (!str) return 0;
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function hasSecretComplexity(token) {
  const hasDigit = /\d/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  return (hasDigit || (hasUpper && hasLower)) && shannonEntropy(token) >= 3.3;
}

export function maskSecret(raw) {
  const s = String(raw || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****...${s.slice(-4)}`;
}

function isRegexOrPatternDef(trimmed) {
  return /\bnew\s+RegExp\s*\(/.test(trimmed) || /\bre\s*:\s*\//.test(trimmed);
}

function offsetToLine(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function scanSecretsInLines(normPath, noCommentLines, secrets, notices) {
  for (let i = 0; i < noCommentLines.length; i += 1) {
    const line = noCommentLines[i];
    const trimmed = line.trim();
    if (!trimmed || isRegexOrPatternDef(trimmed)) continue;
    const lineNo = i + 1;
    let matchedExplicit = false;
    for (const pat of EXPLICIT_SECRET_PATTERNS) {
      const m = line.match(pat.re);
      if (!m) continue;
      if (pat.requireMixedOrDigit && !hasSecretComplexity(m[0])) continue;
      if (pat.checkDummy && DUMMY_VALUE_RE.test(m[0])) continue;
      const masked = maskSecret(m[0]);
      secrets.push({ file: normPath, line: lineNo, rule: pat.rule, masked });
      notices.push(`[secret] ${normPath}:${lineNo} ${pat.rule} (${masked})`);
      matchedExplicit = true;
      break;
    }
    if (!matchedExplicit) {
      const gm = line.match(GENERIC_SECRET_RE);
      if (gm && !DUMMY_VALUE_RE.test(gm[2]) && shannonEntropy(gm[2]) >= 3.3) {
        const masked = maskSecret(gm[2]);
        secrets.push({ file: normPath, line: lineNo, rule: 'Hardcoded secret assignment', masked });
        notices.push(`[secret] ${normPath}:${lineNo} hardcoded secret (${masked})`);
      }
    }
  }
}

function addMultilineMatches(normPath, text, lines, re, rule, sinks, notices) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lineNo = offsetToLine(text, m.index);
    const lineText = (lines[lineNo - 1] || '').trim();
    if (isRegexOrPatternDef(lineText)) continue;
    sinks.push({ file: normPath, line: lineNo, rule });
    notices.push(`[security] ${normPath}:${lineNo} ${rule}`);
  }
}

function scanSinksInFile(normPath, noComments, noCommentLines, codeLines, sinks, notices) {
  const hasChildProcess = CHILD_PROCESS_IMPORT_RE.test(noComments);

  for (let i = 0; i < codeLines.length; i += 1) {
    const codeLine = codeLines[i];
    const rawLine = noCommentLines[i] || '';
    const trimmed = rawLine.trim();
    if (!codeLine.trim() || isRegexOrPatternDef(trimmed)) continue;
    const lineNo = i + 1;

    for (const sink of CODE_SINK_PATTERNS) {
      if (sink.skipIf && sink.skipIf(codeLine, rawLine)) continue;
      if (sink.re.test(codeLine)) {
        sinks.push({ file: normPath, line: lineNo, rule: sink.rule });
        notices.push(`[security] ${normPath}:${lineNo} ${sink.rule}`);
      }
    }

    if (INSECURE_RNG_RE.test(codeLine)) {
      const ctx = noCommentLines.slice(Math.max(0, i - 3), Math.min(noCommentLines.length, i + 2)).join('\n');
      if (SENSITIVE_CTX_RE.test(ctx)) {
        sinks.push({ file: normPath, line: lineNo, rule: 'Math.random() in security-sensitive context' });
        notices.push(`[security] ${normPath}:${lineNo} Math.random() in auth/token context`);
      }
    }
  }

  addMultilineMatches(normPath, noComments, noCommentLines, BRACKET_HTML_EVAL_RE, 'bracket dynamic HTML/eval sink', sinks, notices);
  addMultilineMatches(normPath, noComments, noCommentLines, JS_URL_RE, 'javascript protocol URL', sinks, notices);
  addMultilineMatches(normPath, noComments, noCommentLines, SQL_TEMPLATE_RE, 'SQL string interpolation', sinks, notices);
  addMultilineMatches(normPath, noComments, noCommentLines, EXEC_SYNC_MULTILINE_RE, 'shell exec with interpolation/concat', sinks, notices);
  if (hasChildProcess) {
    addMultilineMatches(normPath, noComments, noCommentLines, EXEC_MULTILINE_RE, 'shell exec with interpolation/concat', sinks, notices);
    addMultilineMatches(normPath, noComments, noCommentLines, SPAWN_SHELL_RE, 'shell spawn with shell: true', sinks, notices);
  }
  if (CORS_WILDCARD_RE.test(noComments) || CORS_WILDCARD_REV_RE.test(noComments)) {
    sinks.push({ file: normPath, line: 1, rule: 'CORS wildcard origin with credentials: true' });
    notices.push(`[security] ${normPath} CORS wildcard origin with credentials: true`);
  }
}

export function scanFileSecurity(filePath, text) {
  const secrets = [];
  const sinks = [];
  const notices = [];
  const normPath = String(filePath || '').replace(/\\/g, '/');
  const rawText = String(text || '');
  const noComments = stripCommentsPreserveStrings(rawText);
  const noCommentLines = noComments.split(/\r?\n/);
  const codeLines = stripCommentsAndStrings(rawText).split(/\r?\n/);

  scanSecretsInLines(normPath, noCommentLines, secrets, notices);
  scanSinksInFile(normPath, noComments, noCommentLines, codeLines, sinks, notices);

  return { secrets, sinks, notices };
}

export function findTrackedEnvFiles(projectDir) {
  const res = runCmd('git', ['ls-files'], { cwd: projectDir, timeout: 8000 });
  if (res.status !== 0 || !res.stdout) return [];
  const flagged = [];
  for (const raw of res.stdout.split(/\r?\n/)) {
    const rel = raw.trim();
    if (!rel) continue;
    const base = path.basename(rel).toLowerCase();
    if (/^\.env(\..+)?$/.test(base) && !ENV_ALLOWLIST.has(base)) flagged.push(rel);
  }
  return flagged;
}

export function runDepAudit(projectDir, opts = {}) {
  if (opts.offline) return { skipped: true, reason: 'offline', high: 0, critical: 0 };
  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    return { skipped: true, reason: 'no package.json', high: 0, critical: 0 };
  }
  const hasPnpm = fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml'));
  const hasNpmLock = fs.existsSync(path.join(projectDir, 'package-lock.json'));
  if (!hasPnpm && !hasNpmLock) return { skipped: true, reason: 'no lockfile', high: 0, critical: 0 };

  const isWin = process.platform === 'win32';
  const pm = hasPnpm ? (isWin ? 'pnpm.cmd' : 'pnpm') : (isWin ? 'npm.cmd' : 'npm');
  const args = hasPnpm ? ['audit', '--prod', '--json'] : ['audit', '--omit=dev', '--json'];
  const res = runCmd(pm, args, { cwd: projectDir, timeout: 8000 });
  if (res.timedOut) return { skipped: true, reason: 'timeout', high: 0, critical: 0 };
  if (!res.stdout || !res.stdout.trim()) return { skipped: true, reason: 'network/unavailable', high: 0, critical: 0 };

  try {
    const data = JSON.parse(res.stdout);
    if (data.error) return { skipped: true, reason: data.error.code || 'audit error', high: 0, critical: 0 };
    const vulns = data.metadata && data.metadata.vulnerabilities ? data.metadata.vulnerabilities : null;
    if (vulns) {
      return { skipped: false, high: Number(vulns.high || 0), critical: Number(vulns.critical || 0) };
    }
    return { skipped: true, reason: 'unexpected json', high: 0, critical: 0 };
  } catch {
    return { skipped: true, reason: 'invalid json', high: 0, critical: 0 };
  }
}
