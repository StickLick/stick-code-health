import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONITOR_LABEL,
  MONITOR_TITLE,
  computeChanges,
  extractState,
  runMonitor,
} from '../.github/scripts/activity-monitor.mjs';

const REPO = 'StickLick/stick-code-health';
const TEST_TOKEN = 'test-' + 'placeholder-token';

function makeResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return data === null ? '' : JSON.stringify(data);
    },
  };
}

function createFakeGitHub(initial = {}) {
  const state = {
    labelExists: initial.labelExists ?? false,
    ciStatus: 200,
    repo: { stargazers_count: 10, forks_count: 2, subscribers_count: 3 },
    issues: [],
    releases: [{ tag_name: 'v1.0.0', assets: [{ name: 'bundle.zip', download_count: 5 }] }],
    runs: [{ id: 101, name: 'CI', status: 'completed', conclusion: 'success', head_sha: 'abc123' }],
    comments: [],
    nextIssueNumber: 50,
    mutations: [],
    requests: [],
  };

  async function fetchImpl(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    state.requests.push({ method, url });
    if (method !== 'GET') state.mutations.push({ method, url, body });

    if (url.endsWith(`/labels/${MONITOR_LABEL}`) && method === 'GET') {
      return state.labelExists ? makeResponse({ name: MONITOR_LABEL }) : makeResponse({}, 404);
    }
    if (url.endsWith('/labels') && method === 'POST') {
      state.labelExists = true;
      return makeResponse(body, 201);
    }
    if (url.endsWith(`/repos/${REPO}`) && method === 'GET') return makeResponse(state.repo);
    if (url.includes('/releases?') && method === 'GET') return makeResponse(state.releases);
    if (url.includes('/workflows/ci.yml/runs') && method === 'GET') {
      return state.ciStatus === 200 ? makeResponse({ workflow_runs: state.runs }) : makeResponse({}, state.ciStatus);
    }
    if (url.includes(`/issues?state=open&labels=${MONITOR_LABEL}`)) {
      return makeResponse(state.issues.filter((i) => i.labels.some((l) => l.name === MONITOR_LABEL)));
    }
    if (url.includes('/issues?state=open&per_page=100')) return makeResponse(state.issues);
    if (url.endsWith('/issues') && method === 'POST') {
      const created = {
        number: state.nextIssueNumber++,
        title: body.title,
        body: body.body,
        labels: body.labels.map((name) => ({ name })),
        user: { login: 'github-actions[bot]' },
      };
      state.issues.push(created);
      return makeResponse(created, 201);
    }
    const patchMatch = url.match(/\/issues\/(\d+)$/);
    if (patchMatch && method === 'PATCH') {
      const issue = state.issues.find((i) => i.number === Number(patchMatch[1]));
      issue.body = body.body;
      return makeResponse(issue);
    }
    const commentMatch = url.match(/\/issues\/(\d+)\/comments$/);
    if (commentMatch && method === 'POST') {
      state.comments.push({ issueNumber: Number(commentMatch[1]), body: body.body });
      return makeResponse({ id: state.comments.length }, 201);
    }
    return makeResponse({}, 404);
  }

  return { state, fetchImpl };
}

test('extractState handles valid, missing, and malformed state markers', () => {
  const valid = 'digest\n<!-- stick-activity-state:{"stars":4,"forks":1} -->\n';
  assert.deepEqual(extractState(valid), { stars: 4, forks: 1 });
  assert.equal(extractState('no marker here'), null);
  assert.equal(extractState(null), null);
  assert.equal(extractState('<!-- stick-activity-state:{broken -->'), null);
  assert.equal(extractState('<!-- stick-activity-state:[1,2] -->'), null);
});

test('computeChanges returns empty array for identical states and exact Russian lines on diffs', () => {
  const base = {
    stars: 10,
    forks: 2,
    watchers: 3,
    openIssueIds: [1],
    openPrIds: [],
    totalDownloads: 5,
    assetDownloads: { 'bundle.zip': 5 },
    latestTag: 'v1.0.0',
    ciConclusion: 'success',
    ciRunId: 101,
  };
  assert.deepEqual(computeChanges(base, { ...base }), []);

  const next = {
    ...base,
    stars: 12,
    forks: 3,
    openIssueIds: [1, 7],
    openPrIds: [9],
    totalDownloads: 6,
    assetDownloads: { 'bundle.zip': 6 },
    ciConclusion: 'failure',
    ciRunId: 102,
  };
  assert.deepEqual(computeChanges(base, next), [
    '⭐ Звёзды: 10 → 12 (+2)',
    '🍴 Форки: 2 → 3 (+1)',
    '🐛 Новые Issues: #7',
    '🔀 Новые PR: #9',
    '📦 Скачивания релизов: 5 → 6 (+1)',
    '📥 Ассет `bundle.zip`: 5 → 6 (+1)',
    '🔴 CI упал: success → failure (run #102)',
  ]);
});

test('runMonitor lifecycle: create, silent, update with comment, and forceNotify', async () => {
  const gh = createFakeGitHub();
  const logs = [];
  const opts = { repo: REPO, token: TEST_TOKEN, fetchImpl: gh.fetchImpl, log: (m) => logs.push(m) };

  // 1. First run creates label + tracking issue excluding itself from openIssueIds.
  const first = await runMonitor(opts);
  assert.equal(first.action, 'created');
  assert.equal(gh.state.issues.length, 1);
  assert.equal(gh.state.issues[0].title, MONITOR_TITLE);
  assert.deepEqual(extractState(gh.state.issues[0].body).openIssueIds, []);

  // 2. Second run with identical metrics is completely silent (zero PATCH/POST).
  gh.state.mutations.length = 0;
  const second = await runMonitor(opts);
  assert.equal(second.action, 'silent');
  assert.deepEqual(second.changes, []);
  assert.equal(gh.state.mutations.length, 0);

  // 3. Third run with +2 stars, +1 download, +1 new issue updates body + posts 1 @owner comment.
  gh.state.repo.stargazers_count = 12;
  gh.state.releases[0].assets[0].download_count = 6;
  gh.state.issues.push({
    number: 77,
    title: 'User bug report',
    labels: [],
    user: { login: 'alice' },
  });
  gh.state.mutations.length = 0;
  const third = await runMonitor(opts);
  assert.equal(third.action, 'updated');
  assert.equal(gh.state.comments.length, 1);
  assert.match(gh.state.comments[0].body, /^@StickLick /);
  assert.match(gh.state.comments[0].body, /⭐ Звёзды: 10 → 12 \(\+2\)/);
  assert.match(gh.state.comments[0].body, /📦 Скачивания релизов: 5 → 6 \(\+1\)/);
  assert.match(gh.state.comments[0].body, /🐛 Новые Issues: #77/);
  assert.deepEqual(extractState(gh.state.issues[0].body).openIssueIds, [77]);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'PATCH').length, 1);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'POST').length, 1);

  // 4. forceNotify with 0 changes updates body without posting an @owner spam comment.
  gh.state.mutations.length = 0;
  const fourth = await runMonitor({ ...opts, forceNotify: true });
  assert.equal(fourth.action, 'updated');
  assert.deepEqual(fourth.changes, []);
  assert.equal(gh.state.comments.length, 1);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'PATCH').length, 1);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'POST').length, 0);
});

test('silent run skips label lookup/create, self-heals corrupted state, ignores in-progress/404 CI, and resists marker poisoning', async () => {
  // (a) Silent run with labelExists: false makes 0 mutations and no label lookup.
  const gh = createFakeGitHub({ labelExists: false });
  const opts = { repo: REPO, token: TEST_TOKEN, fetchImpl: gh.fetchImpl, log: () => {} };
  const initialState = {
    stars: 10, forks: 2, watchers: 3, openIssueIds: [], openPrIds: [],
    totalDownloads: 5, assetDownloads: { 'bundle.zip': 5 }, latestTag: 'v1.0.0', ciConclusion: 'success', ciRunId: 101,
  };
  gh.state.issues.push({
    number: 50, title: MONITOR_TITLE, labels: [{ name: MONITOR_LABEL }], user: { login: 'github-actions[bot]' },
    body: `digest\n<!-- stick-activity-state:${JSON.stringify(initialState)} -->\n`,
  });
  const silentRes = await runMonitor(opts);
  assert.equal(silentRes.action, 'silent');
  assert.equal(gh.state.mutations.length, 0);
  assert.equal(gh.state.requests.some((r) => r.url.includes('/labels')), false);

  // (b) Corrupted/missing state marker self-heals with 1 PATCH and 0 comments.
  gh.state.issues[0].body = 'corrupted body without marker';
  gh.state.mutations.length = 0;
  const healRes = await runMonitor(opts);
  assert.equal(healRes.action, 'updated');
  assert.deepEqual(healRes.changes, []);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'PATCH').length, 1);
  assert.equal(gh.state.mutations.filter((m) => m.method === 'POST').length, 0);
  assert.deepEqual(extractState(gh.state.issues[0].body), initialState);

  // (c) in_progress run is ignored (no CI flapping) and ci.yml 404 does not crash.
  gh.state.runs.unshift({ id: 102, name: 'CI', status: 'in_progress', conclusion: null, head_sha: 'def456' });
  gh.state.mutations.length = 0;
  const inProgRes = await runMonitor(opts);
  assert.equal(inProgRes.action, 'silent');
  assert.equal(gh.state.mutations.length, 0);

  gh.state.ciStatus = 404;
  const missingCiRes = await runMonitor(opts);
  assert.equal(missingCiRes.action, 'updated');
  assert.equal(extractState(gh.state.issues[0].body).ciRunId, null);

  // (d) Untrusted issue title with fake marker cannot poison extractState or ping author.
  gh.state.ciStatus = 200;
  gh.state.issues.push({
    number: 88, title: 'Bug <!-- stick-activity-state:{"stars":9999} -->\nline2', labels: [], user: { login: 'mallory' },
  });
  const poisonRes = await runMonitor(opts);
  assert.equal(poisonRes.action, 'updated');
  assert.equal(extractState(gh.state.issues[0].body).stars, 10);
  assert.doesNotMatch(gh.state.issues[0].body, /<!-- stick-activity-state:\{"stars":9999\}/);
  assert.match(gh.state.issues[0].body, /\(`@mallory`\)/);
  assert.equal(extractState('<!-- stick-activity-state:{"stars":9999} -->\n<!-- stick-activity-state:{"stars":10} -->').stars, 10);
});
