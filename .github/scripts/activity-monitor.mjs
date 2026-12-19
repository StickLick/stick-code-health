import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MONITOR_LABEL = 'activity-monitor';
export const MONITOR_TITLE = '[Monitor] stick-code-health Activity Digest';
const STATE_PREFIX = '<!-- stick-activity-state:';
const STATE_SUFFIX = ' -->';
const API_BASE = 'https://api.github.com';

const isMonitorIssue = (i) => Boolean(i && typeof i === 'object') && (i.title === MONITOR_TITLE || (Array.isArray(i.labels) && i.labels.some((l) => (typeof l === 'string' ? l : l?.name) === MONITOR_LABEL)));
const fmtDelta = (p, c) => (c - p > 0 ? `+${c - p}` : String(c - p));
const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const diffIds = (prev = [], curr = []) => ({
  added: curr.filter((id) => !prev.includes(id)).sort((a, b) => a - b),
  removed: prev.filter((id) => !curr.includes(id)).sort((a, b) => a - b),
});

export function extractState(body) {
  if (typeof body !== 'string') return null;
  const start = body.lastIndexOf(STATE_PREFIX);
  if (start === -1) return null;
  const jsonStart = start + STATE_PREFIX.length;
  const end = body.indexOf(STATE_SUFFIX, jsonStart);
  if (end === -1) return null;
  try {
    const parsed = JSON.parse(body.slice(jsonStart, end));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pushListChanges(changes, prevIds, currIds, icon, label) {
  const { added, removed } = diffIds(prevIds, currIds);
  if (added.length) changes.push(`${icon} Новые ${label}: ${added.map((id) => `#${id}`).join(', ')}`);
  if (removed.length) changes.push(`✅ Закрытые ${label}: ${removed.map((id) => `#${id}`).join(', ')}`);
}

function pushReleaseChanges(changes, prev, curr) {
  if (prev.latestTag !== curr.latestTag) changes.push(`🏷️ Новый релиз: ${prev.latestTag || '—'} → ${curr.latestTag || '—'}`);
  if (prev.totalDownloads !== curr.totalDownloads) {
    changes.push(`📦 Скачивания релизов: ${prev.totalDownloads} → ${curr.totalDownloads} (${fmtDelta(prev.totalDownloads, curr.totalDownloads)})`);
  }
  const prevA = prev.assetDownloads || {};
  const currA = curr.assetDownloads || {};
  for (const name of [...new Set([...Object.keys(prevA), ...Object.keys(currA)])].sort()) {
    const [oldV, newV] = [prevA[name] ?? 0, currA[name] ?? 0];
    if (oldV !== newV) changes.push(`📥 Ассет \`${name}\`: ${oldV} → ${newV} (${fmtDelta(oldV, newV)})`);
  }
}

function pushCiAndTraffic(changes, prev, curr) {
  const conclusionChanged = prev.ciConclusion !== curr.ciConclusion;
  const newNonSuccess = prev.ciRunId !== curr.ciRunId && curr.ciConclusion && !['success', 'skipped'].includes(curr.ciConclusion);
  if (conclusionChanged || newNonSuccess) {
    const isFail = ['failure', 'timed_out', 'cancelled'].includes(curr.ciConclusion);
    const runInfo = curr.ciRunId ? ` (run #${curr.ciRunId})` : '';
    changes.push(`${isFail ? '🔴 CI упал' : '🧪 CI'}: ${prev.ciConclusion || '—'} → ${curr.ciConclusion || '—'}${runInfo}`);
  }
  if (!curr.traffic) return;
  const [pt, ct] = [prev.traffic, curr.traffic];
  const changed = !pt || pt.views14d !== ct.views14d || pt.uniqueViews14d !== ct.uniqueViews14d || pt.clones14d !== ct.clones14d || pt.uniqueClones14d !== ct.uniqueClones14d;
  if (changed) changes.push(`📈 Трафик (14д): ${ct.views14d} просмотров (${ct.uniqueViews14d} уник.), ${ct.clones14d} клонов (${ct.uniqueClones14d} уник.)`);
}

export function computeChanges(prev, curr) {
  if (!prev || !curr) return [];
  const changes = [];
  for (const [key, icon, label] of [['stars', '⭐', 'Звёзды'], ['forks', '🍴', 'Форки'], ['watchers', '👀', 'Подписчики']]) {
    if (prev[key] !== curr[key]) changes.push(`${icon} ${label}: ${prev[key]} → ${curr[key]} (${fmtDelta(prev[key], curr[key])})`);
  }
  pushListChanges(changes, prev.openIssueIds, curr.openIssueIds, '🐛', 'Issues');
  pushListChanges(changes, prev.openPrIds, curr.openPrIds, '🔀', 'PR');
  pushReleaseChanges(changes, prev, curr);
  pushCiAndTraffic(changes, prev, curr);
  return changes;
}

function tableRow(label, prevVal, currVal, isNum = true) {
  const delta = isNum && typeof prevVal === 'number' && typeof currVal === 'number' ? fmtDelta(prevVal, currVal) : '—';
  return `| ${label} | ${prevVal ?? '—'} | ${currVal ?? '—'} | ${delta} |`;
}

function sanitizeTitle(title) {
  return String(title ?? '').replace(/[\r\n]+/g, ' ').replaceAll('<!--', '').replaceAll('-->', '').trim();
}

function latestList(title, items) {
  if (!items?.length) return '';
  return `\n\n### ${title}\n${items.map((i) => `- #${i.number} ${sanitizeTitle(i.title)} (\`@${i.user}\`)`).join('\n')}`;
}

function formatDigestBody(repo, snapshot, prevState = null) {
  const s = snapshot.state;
  const p = prevState || {};
  const rows = [
    tableRow('⭐ Звёзды', p.stars, s.stars), tableRow('🍴 Форки', p.forks, s.forks), tableRow('👀 Подписчики', p.watchers, s.watchers),
    tableRow('🐛 Открытые Issues', Array.isArray(p.openIssueIds) ? p.openIssueIds.length : undefined, s.openIssueIds.length),
    tableRow('🔀 Открытые PR', Array.isArray(p.openPrIds) ? p.openPrIds.length : undefined, s.openPrIds.length),
    tableRow('🏷️ Релиз', p.latestTag, s.latestTag, false), tableRow('📦 Скачивания', p.totalDownloads, s.totalDownloads), tableRow('🧪 CI', p.ciConclusion, s.ciConclusion, false),
  ];
  if (s.traffic) {
    rows.push(tableRow('📈 Просмотры (14д)', p.traffic?.views14d, s.traffic.views14d), tableRow('👥 Уник. просмотры (14д)', p.traffic?.uniqueViews14d, s.traffic.uniqueViews14d), tableRow('📥 Клоны (14д)', p.traffic?.clones14d, s.traffic.clones14d), tableRow('👤 Уник. клоны (14д)', p.traffic?.uniqueClones14d, s.traffic.uniqueClones14d));
  }
  const extra = latestList('Последние открытые Issues', snapshot.openIssues?.latest) + latestList('Последние открытые PR', snapshot.openPrs?.latest);
  const serializedState = JSON.stringify(s).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return `## Активность \`${repo}\`\n\n| Метрика | Было | Стало | Δ |\n| --- | ---: | ---: | ---: |\n${rows.join('\n')}${extra}\n\n${STATE_PREFIX}${serializedState}${STATE_SUFFIX}\n`;
}
export { formatDigestBody };

export const formatChangeComment = (owner, changes) => (Array.isArray(changes) && changes.length ? `@${owner} Обновление активности репозитория:\n\n${changes.map((l) => `- ${l}`).join('\n')}` : '');

async function ghRequest(url, token, fetchImpl, init = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'stick-code-health-activity-monitor', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers };
  const res = await fetchImpl(url, { ...init, headers });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  return { ok: res.ok, status: res.status, data };
}

async function ghMutate(url, token, fetchImpl, method, payload, errLabel) {
  const res = await ghRequest(url, token, fetchImpl, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`${errLabel}: HTTP ${res.status}`);
  return res.data;
}

function summarizeItems(items) {
  const ids = items.map((i) => i.number).sort((a, b) => a - b);
  const latest = [...items].sort((a, b) => b.number - a.number).slice(0, 5)
    .map((i) => ({ number: i.number, title: i.title, user: i.user?.login || 'unknown' }));
  return { count: ids.length, ids, latest };
}

function summarizeReleases(releases) {
  const list = Array.isArray(releases) ? releases : [];
  let totalDownloads = 0;
  const assetDownloads = {};
  for (const rel of list) {
    for (const asset of rel.assets || []) {
      const count = asset.download_count ?? 0;
      totalDownloads += count;
      assetDownloads[asset.name] = (assetDownloads[asset.name] || 0) + count;
    }
  }
  return { latestTag: list[0]?.tag_name ?? null, totalDownloads, assetDownloads: sortKeys(assetDownloads) };
}

async function fetchTraffic(repo, trafficToken, fetchImpl) {
  if (!trafficToken?.trim()) return null;
  try {
    const [viewsRes, clonesRes] = await Promise.all([
      ghRequest(`${API_BASE}/repos/${repo}/traffic/views`, trafficToken, fetchImpl),
      ghRequest(`${API_BASE}/repos/${repo}/traffic/clones`, trafficToken, fetchImpl),
    ]);
    if (!viewsRes.ok || !clonesRes.ok) return null;
    return { views14d: viewsRes.data?.count ?? 0, uniqueViews14d: viewsRes.data?.uniques ?? 0, clones14d: clonesRes.data?.count ?? 0, uniqueClones14d: clonesRes.data?.uniques ?? 0 };
  } catch {
    return null;
  }
}

export async function collectSnapshot({ repo, token, trafficToken = '', fetchImpl = fetch }) {
  const [repoRes, issuesRes, releasesRes, ciRes, traffic] = await Promise.all([
    ghRequest(`${API_BASE}/repos/${repo}`, token, fetchImpl),
    ghRequest(`${API_BASE}/repos/${repo}/issues?state=open&per_page=100`, token, fetchImpl),
    ghRequest(`${API_BASE}/repos/${repo}/releases?per_page=30`, token, fetchImpl),
    ghRequest(`${API_BASE}/repos/${repo}/actions/workflows/ci.yml/runs?status=completed&per_page=5`, token, fetchImpl),
    fetchTraffic(repo, trafficToken, fetchImpl),
  ]);
  if (!repoRes.ok) throw new Error(`Failed to fetch repo ${repo}: HTTP ${repoRes.status}`);
  if (!issuesRes.ok) throw new Error(`Failed to fetch issues for ${repo}: HTTP ${issuesRes.status}`);
  const filtered = (Array.isArray(issuesRes.data) ? issuesRes.data : []).filter((i) => !isMonitorIssue(i));
  const openIssues = summarizeItems(filtered.filter((i) => !i.pull_request));
  const openPrs = summarizeItems(filtered.filter((i) => Boolean(i.pull_request)));
  const releases = releasesRes.ok ? summarizeReleases(releasesRes.data) : { latestTag: null, totalDownloads: 0, assetDownloads: {} };
  const runs = ciRes.ok && Array.isArray(ciRes.data?.workflow_runs) ? ciRes.data.workflow_runs : [];
  const run = runs.find((r) => r.name !== 'Activity Monitor' && r.status === 'completed') || null;
  const ci = run ? { id: run.id, status: run.status, conclusion: run.conclusion ?? null, headSha: run.head_sha } : null;
  const state = {
    stars: repoRes.data?.stargazers_count ?? 0, forks: repoRes.data?.forks_count ?? 0, watchers: repoRes.data?.subscribers_count ?? 0,
    openIssueIds: openIssues.ids, openPrIds: openPrs.ids, totalDownloads: releases.totalDownloads,
    assetDownloads: releases.assetDownloads, latestTag: releases.latestTag, ciConclusion: ci?.conclusion ?? null, ciRunId: ci?.id ?? null,
    ...(traffic ? { traffic } : {}),
  };
  return { state, openIssues, openPrs, releases, ci, traffic };
}

async function ensureMonitorLabel(repo, token, fetchImpl) {
  const res = await ghRequest(`${API_BASE}/repos/${repo}/labels/${MONITOR_LABEL}`, token, fetchImpl);
  if (res.status !== 404) return;
  await ghMutate(`${API_BASE}/repos/${repo}/labels`, token, fetchImpl, 'POST', { name: MONITOR_LABEL, color: '0e8a16', description: 'Automated repository activity digest' }, 'Failed to create monitor label');
}

async function findMonitorIssue(repo, token, fetchImpl) {
  const byLabel = await ghRequest(`${API_BASE}/repos/${repo}/issues?state=open&labels=${MONITOR_LABEL}&per_page=10`, token, fetchImpl);
  const labeled = byLabel.ok && Array.isArray(byLabel.data) ? byLabel.data.find((i) => !i.pull_request) : null;
  if (labeled) return labeled;
  const open = await ghRequest(`${API_BASE}/repos/${repo}/issues?state=open&per_page=100`, token, fetchImpl);
  return open.ok && Array.isArray(open.data) ? open.data.find((i) => !i.pull_request && isMonitorIssue(i)) || null : null;
}

export async function runMonitor(options = {}) {
  const repo = options.repo ?? process.env.GITHUB_REPOSITORY ?? '';
  const token = options.token ?? process.env.GITHUB_TOKEN ?? '';
  const { trafficToken = process.env.TRAFFIC_TOKEN ?? '', forceNotify = process.env.FORCE_NOTIFY === 'true', fetchImpl = fetch, log = (msg) => console.log(msg) } = options;
  if (!repo.includes('/') || !token) throw new Error('GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN are required.');
  const [existing, snapshot] = await Promise.all([findMonitorIssue(repo, token, fetchImpl), collectSnapshot({ repo, token, trafficToken, fetchImpl })]);
  if (!existing) {
    await ensureMonitorLabel(repo, token, fetchImpl);
    const created = await ghMutate(`${API_BASE}/repos/${repo}/issues`, token, fetchImpl, 'POST', { title: MONITOR_TITLE, body: formatDigestBody(repo, snapshot, null), labels: [MONITOR_LABEL] }, 'Failed to create monitor issue');
    log(`Created monitor issue #${created.number}.`);
    return { action: 'created', issueNumber: created.number, changes: [] };
  }
  const prevState = extractState(existing.body);
  const changes = computeChanges(prevState, snapshot.state);
  if (!changes.length && !forceNotify && prevState !== null) {
    log('No changes detected — staying silent.');
    return { action: 'silent', issueNumber: existing.number, changes: [] };
  }
  await ghMutate(`${API_BASE}/repos/${repo}/issues/${existing.number}`, token, fetchImpl, 'PATCH', { body: formatDigestBody(repo, snapshot, prevState) }, `Failed to update monitor issue #${existing.number}`);
  if (changes.length) await ghMutate(`${API_BASE}/repos/${repo}/issues/${existing.number}/comments`, token, fetchImpl, 'POST', { body: formatChangeComment(repo.split('/')[0], changes) }, `Failed to post comment on #${existing.number}`);
  log(`Updated monitor issue #${existing.number} (${changes.length} changes).`);
  return { action: 'updated', issueNumber: existing.number, changes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMonitor().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
}
