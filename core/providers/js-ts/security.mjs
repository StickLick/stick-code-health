import fs from 'node:fs';
import path from 'node:path';
import { runCmd } from './tools.mjs';

const ENV_ALLOWLIST = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.schema', '.env.dist',
]);

const DUMMY_VALUE_RE = /(?:example|your[_-]|placeholder|replace[_-]?me|dummy|fake|sample|test[_-]|changeme|\*{3,}|x{4,}|<[^>]+>|process\.env|\$\{)/i;

const EXPLICIT_SECRET_PATTERNS = [
  { rule: 'OpenAI/Anthropic API key', re: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{20,}/, requireMixedOrDigit: true },
  { rule: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { rule: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { rule: 'Slack token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/ },
  { rule: 'Telegram bot token', re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { rule: 'Private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { rule: 'JWT token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
];

const GENERIC_SECRET_RE = /\b(?:api_?key|secret|password|passwd|access_?token|auth_?token|client_?secret)\b\s*[:=]\s*(['"`])([^'"`\n]{16,})\1/i;
const EMPTY_HTML_ASSIGN_RE = /\.(?:inner|outer)HTML\s*=\s*(?:''|""|``)\s*(?:;|$)/;
const CHILD_PROCESS_IMPORT_RE = /(?:from\s+['"](?:node:)?child_process['"]|require\s*\(\s*['"](?:node:)?child_process['"]\))/;
const EXEC_CALL_RE = /(?<![.\w$])exec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)/;
const CP_MEMBER_EXEC_RE = /\b(?:child_?process|cp|proc)\.(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)/i;

const SINK_PATTERNS = [
  { rule: 'dynamic HTML injection (inner/outerHTML)', re: /\.(?:inner|outer)HTML\s*[+]?=/, skipIf: (line) => EMPTY_HTML_ASSIGN_RE.test(line) },
  { rule: 'dangerouslySetInnerHTML usage', re: /\bdangerouslySetInnerHTML\b/ },
  { rule: 'insertAdjacentHTML usage', re: /\binsertAdjacentHTML\s*\(/ },
  { rule: 'document.write usage', re: /\bdocument\.write(?:ln)?\s*\(/ },
  { rule: 'javascript: URL', re: /['"`]\s*javascript\s*:/i },
  { rule: 'dynamic code execution (eval)', re: /(?<![.\w$])eval\s*\(/ },
  { rule: 'dynamic code execution (new Function)', re: /\bnew\s+Function\s*\(/ },
  { rule: 'SQL string interpolation', re: /`[^`]*(?:SELECT|INSERT|UPDATE|DELETE)\b[^;]*\$\{/i },
  { rule: 'TLS rejectUnauthorized disabled', re: /\brejectUnauthorized\s*:\s*false\b/ },
];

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

function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

function isRegexOrPatternDef(trimmed) {
  return /\bnew\s+RegExp\s*\(/.test(trimmed) || /\bre\s*:\s*\//.test(trimmed);
}

function stripCommentsPreserveLines(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
}

export function scanFileSecurity(filePath, text) {
  const secrets = [];
  const sinks = [];
  const notices = [];
  const normPath = String(filePath || '').replace(/\\/g, '/');
  const rawText = String(text || '');
  const hasChildProcess = CHILD_PROCESS_IMPORT_RE.test(rawText);
  const lines = rawText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Explicit real-format secrets
    let matchedExplicit = false;
    for (const pat of EXPLICIT_SECRET_PATTERNS) {
      if (isRegexOrPatternDef(trimmed)) break;
      const m = line.match(pat.re);
      if (m) {
        if (pat.requireMixedOrDigit && !hasSecretComplexity(m[0])) continue;
        const masked = maskSecret(m[0]);
        secrets.push({ file: normPath, line: lineNo, rule: pat.rule, masked });
        notices.push(`[secret] ${normPath}:${lineNo} ${pat.rule} (${masked})`);
        matchedExplicit = true;
        break;
      }
    }

    // 2. Generic high-entropy secret assignments
    if (!matchedExplicit && !isCommentLine(trimmed) && !isRegexOrPatternDef(trimmed)) {
      const gm = line.match(GENERIC_SECRET_RE);
      if (gm && !DUMMY_VALUE_RE.test(gm[2]) && shannonEntropy(gm[2]) >= 3.3) {
        const masked = maskSecret(gm[2]);
        secrets.push({ file: normPath, line: lineNo, rule: 'Hardcoded secret assignment', masked });
        notices.push(`[secret] ${normPath}:${lineNo} hardcoded secret (${masked})`);
      }
    }

    // 3. Static security sinks (skip comments and regex pattern definitions)
    if (isCommentLine(trimmed) || isRegexOrPatternDef(trimmed)) continue;

    for (const sink of SINK_PATTERNS) {
      if (sink.skipIf && sink.skipIf(line)) continue;
      if (sink.re.test(line)) {
        sinks.push({ file: normPath, line: lineNo, rule: sink.rule });
        notices.push(`[security] ${normPath}:${lineNo} ${sink.rule}`);
      }
    }

    if (/\bexecSync\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)/.test(line)
      || (hasChildProcess && (EXEC_CALL_RE.test(line) || CP_MEMBER_EXEC_RE.test(line)))) {
      sinks.push({ file: normPath, line: lineNo, rule: 'shell exec with interpolation/concat' });
      notices.push(`[security] ${normPath}:${lineNo} shell exec with interpolation/concat`);
    }

    const codeOnly = line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '');
    if (INSECURE_RNG_RE.test(codeOnly)) {
      const ctx = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 2)).join('\n');
      if (SENSITIVE_CTX_RE.test(ctx)) {
        sinks.push({ file: normPath, line: lineNo, rule: 'Math.random() in security-sensitive context' });
        notices.push(`[security] ${normPath}:${lineNo} Math.random() in auth/token context`);
      }
    }
  }

  const noComments = stripCommentsPreserveLines(rawText);
  if (CORS_WILDCARD_RE.test(noComments) || CORS_WILDCARD_REV_RE.test(noComments)) {
    sinks.push({ file: normPath, line: 1, rule: 'CORS wildcard origin with credentials: true' });
    notices.push(`[security] ${normPath} CORS wildcard origin with credentials: true`);
  }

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
