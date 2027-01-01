import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateActivity, collectPublicData, LOGIN } from './profile.mjs';
import { publishAssets, SNAKE_ASSETS } from './publish-assets.mjs';

const collection = (counts = [0, 2, 3]) => ({ data: { user: { login: LOGIN, contributionsCollection: {
  restrictedContributionsCount: 0, totalCommitContributions: 3, totalPullRequestContributions: 1,
  totalIssueContributions: 1, contributionCalendar: {
    totalContributions: counts.reduce((a, b) => a + b, 0),
    weeks: [{ contributionDays: counts.map((n, i) => ({ date: `2026-10-${18 + i}`, contributionCount: n, weekday: i })) }]
  }
} } } });

test('anonymous private contributions are accepted as aggregate activity', () => {
  const body = collection();
  body.data.user.contributionsCollection.restrictedContributionsCount = 1;
  const activity = validateActivity(body);
  assert.equal(activity.restrictedContributions, 1);
  assert.equal(activity.contributions, 5);
  body.data.user.contributionsCollection.restrictedContributionsCount = 6;
  assert.throws(() => validateActivity(body), /exceed calendar total/);
});

test('contribution calendar validates totals, dates, nonnegative counts and API errors', () => {
  assert.equal(validateActivity(collection()).activeDays, 2);
  const zero = validateActivity(collection([0, 0])); assert.equal(zero.contributions, 0);
  assert.throws(() => validateActivity({ errors: [{ message: 'fixture error' }] }), /fixture error/);
  const bad = collection(); bad.data.user.contributionsCollection.contributionCalendar.totalContributions++;
  assert.throws(() => validateActivity(bad), /do not match/);
  const dup = collection(); dup.data.user.contributionsCollection.contributionCalendar.weeks[0].contributionDays[1].date = '2026-10-18';
  assert.throws(() => validateActivity(dup), /duplicate/);
});

test('stars paginate, exclude forks and other owners, and reject private metadata', async () => {
  const repos = Array.from({ length: 100 }, () => ({ private: false, fork: false, owner: { login: LOGIN }, stargazers_count: 1 }));
  repos[0].fork = true; repos[1].owner = { login: 'someone-else' };
  let n = 0;
  const data = await collectPublicData({ token: 'fixture', now: new Date('2026-10-20T03:17:00Z'), fetchImpl: async () => {
    n++; return { ok: true, status: 200, json: async () => n === 1 ? collection() : n === 2 ? repos : [{ private: false, fork: false, owner: { login: LOGIN }, stargazers_count: 7 }] };
  } });
  assert.equal(data.stars, 105); assert.equal(n, 3);
  assert.equal(data.window.from, '2025-10-20T03:17:00.000Z');
  let i = 0;
  await assert.rejects(collectPublicData({ token: 'fixture', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ++i === 1 ? collection() : [{ private: true }] }) }), /PRIVATE_REPOSITORY_VISIBLE/);
});

test('transient fetch failures retry and persistent failures identify the GitHub endpoint', async () => {
  let calls = 0;
  const fetchImpl = async url => {
    calls++;
    if (url.endsWith('/graphql') && calls === 1) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) });
    }
    return { ok: true, status: 200, json: async () => url.endsWith('/graphql') ? collection() : [] };
  };
  const data = await collectPublicData({ token: 'fixture', fetchImpl, retryDelay: async () => {} });
  assert.equal(data.contributions, 5);
  assert.equal(calls, 3);

  await assert.rejects(collectPublicData({
    token: 'fixture', retryDelay: async () => {},
    fetchImpl: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }) }); }
  }), /GitHub POST \/graphql network request failed after 3 attempts \(fetch failed; ETIMEDOUT\)/);
});

test('atomic Git publication preserves main and old assets on failure; identical files create no commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'profile-git-test-'));
  try {
    const remote = join(dir, 'remote.git'), work = join(dir, 'work');
    await mkdir(work);
    const git = (args, cwd = work) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git(['init', '--bare', remote]); git(['init', '--initial-branch=main']);
    git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
    const assets = [...SNAKE_ASSETS, 'name-light.svg', 'name-dark.svg',
      'projects/Balance.svg', 'projects/Probe.svg',
      'forks/_ai-agents-light.svg', 'forks/_ai-agents-dark.svg',
      'forks/_vibecoding-app-light.svg', 'forks/_vibecoding-app-dark.svg',
      'forks/dsh-purge-light.svg', 'forks/dsh-purge-dark.svg',
      'forks/hindsight_linzzzzj-light.svg', 'forks/hindsight_linzzzzj-dark.svg',
      'forks/rea_linzzzzj-light.svg', 'forks/rea_linzzzzj-dark.svg',
      'forks/openGym_FitTrack-light.svg', 'forks/openGym_FitTrack-dark.svg',
      'forks/brushgraft_enhance-light.svg', 'forks/brushgraft_enhance-dark.svg', 'forks/blank.svg'];
    const readme = 'Generated profile.\n' + assets.map(file =>
      `<img src="https://raw.githubusercontent.com/LinZzzzJ/LinZzzzJ/output/assets/${file}">`).join('\n');
    await writeFile(join(work, 'README.md'), readme);
    git(['add', 'README.md']); git(['commit', '-m', 'fixture']); git(['remote', 'add', 'origin', remote]); git(['push', '-u', 'origin', 'main']);
    const main = git(['rev-parse', 'HEAD']); const dist = join(work, 'dist'); await mkdir(dist);
    await mkdir(join(dist, 'projects'));
    await mkdir(join(dist, 'forks'));
    const fixture = '<svg xmlns="http://www.w3.org/2000/svg"><text>public fixture</text></svg>\n';
    for (const name of assets) await writeFile(join(dist, name), fixture);
    const showcase = join(work, 'assets', 'showcase');
    await mkdir(showcase, { recursive: true });
    const screenshot = await readFile(new URL('../assets/showcase/balance.webp', import.meta.url));
    await writeFile(join(showcase, 'balance.webp'), screenshot);
    const banner = data => fixture.replace('</svg>', `<image href="data:image/webp;base64,${data}"/></svg>`);
    await writeFile(join(dist, 'projects/Balance.svg'), banner(screenshot.toString('base64')));
    await writeFile(join(dist, 'assets.json'), JSON.stringify(assets));
    // Old cards and intermediate metadata must never enter the published tree.
    await writeFile(join(dist, 'stats-light.svg'), fixture);
    await writeFile(join(dist, 'forks/placeholder-light.svg'), fixture);
    await writeFile(join(dist, 'public-data.json'), '{"private":"local-only"}');
    const first = await publishAssets({ cwd: work, dist }); assert.equal(first.changed, true);
    const list = git(['--git-dir=' + remote, 'ls-tree', '-r', '--name-only', 'output']).split('\n');
    assert.deepEqual(list, assets.map(n => 'assets/' + n).sort());
    const second = await publishAssets({ cwd: work, dist }); assert.equal(second.changed, false); assert.equal(second.commit, first.commit);
    assert.equal(git(['rev-parse', 'HEAD']), main);
    assert.equal(git(['--git-dir=' + remote, 'log', '-1', '--format=%an', 'output']), 'github-actions[bot]');
    await writeFile(join(dist, 'snake.svg'), '<svg><script>bad</script></svg>');
    await assert.rejects(publishAssets({ cwd: work, dist }), /Invalid/);
    assert.equal(git(['--git-dir=' + remote, 'rev-parse', 'output']), first.commit);
    assert.equal(await readFile(join(work, 'README.md'), 'utf8'), readme);
    await writeFile(join(dist, 'snake.svg'), fixture);
    await writeFile(join(dist, 'projects/Balance.svg'), banner('YWJj'));
    await assert.rejects(publishAssets({ cwd: work, dist }), /Invalid/);
    await rm(join(dist, 'projects/Balance.svg'));
    await assert.rejects(publishAssets({ cwd: work, dist }), /ENOENT/);
    await writeFile(join(dist, 'projects/Balance.svg'), fixture);
    await writeFile(join(dist, 'assets.json'), JSON.stringify(assets.filter(file => file !== 'name-dark.svg')));
    await assert.rejects(publishAssets({ cwd: work, dist }), /README references/);
    await writeFile(join(dist, 'assets.json'), JSON.stringify([...assets, '../secret.svg']));
    await assert.rejects(publishAssets({ cwd: work, dist }), /Invalid/);
    await writeFile(join(dist, 'assets.json'), JSON.stringify(assets.filter(file => file !== 'snake-dark.svg')));
    await assert.rejects(publishAssets({ cwd: work, dist }), /incomplete/);
    assert.equal(git(['--git-dir=' + remote, 'rev-parse', 'output']), first.commit);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
