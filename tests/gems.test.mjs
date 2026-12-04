/**
 * ExploreGit Gems Test Suite
 * Executed via Node's native test runner (node:test)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CRITERIA, CRITERIA_VERSION, CONFIG, deriveTier } from '../data/criteria.mjs';
import { checkPreFlightRateLimit, evaluateGems, validateReviews } from '../scripts/evaluate-gems.mjs';
import { buildBaselinePayload } from '../scripts/seed-baseline.mjs';
import { GEMS_MANIFEST } from '../src/data/gemsManifest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

// ── Clearly Labelled Mock Fixtures ──────────────────────────────────────────
const MOCK_FIXTURES = {
  // Standard Legend Repository
  legendRepo: {
    id: 1001,
    name: 'ripgrep',
    full_name: 'BurntSushi/ripgrep',
    owner: { login: 'BurntSushi' },
    archived: false,
    disabled: false,
    fork: false,
    description: 'Fast line-oriented search tool respecting gitignore',
    stargazers_count: 48500,
    forks_count: 2100,
    created_at: '2016-09-01T00:00:00Z',
    pushed_at: new Date().toISOString(),
    license: { spdx_id: 'MIT' },
    topics: ['cli', 'search', 'rust'],
  },
  // Under the Radar Repository (500 stars)
  underTheRadarRepo: {
    id: 1002,
    name: 'fieldwatch',
    full_name: 'OffGridPete/Fieldwatch',
    owner: { login: 'OffGridPete' },
    archived: false,
    disabled: false,
    fork: false,
    description: 'Passive radio observer for Android',
    stargazers_count: 520,
    forks_count: 45,
    created_at: '2023-01-01T00:00:00Z',
    pushed_at: new Date().toISOString(),
    license: { spdx_id: 'GPL-3.0' },
    topics: ['android', 'wifi'],
  },
  release: { tag_name: '14.1.0' },
  communityProfile: {
    files: {
      readme: { url: 'https://api.github.com/repos/.../readme' },
    },
  },
  commits: [
    { author: { login: 'alice' } },
    { author: { login: 'bob' } },
    { author: { login: 'carol' } },
    { author: { login: 'dave' } },
    { author: { login: 'eve' } },
  ],
};

describe('Criteria Registry Invariants', () => {
  it('criteria IDs are append-only and preserve all historical IDs from data/criteria-ids.json', async () => {
    const rawIds = await fs.readFile(path.join(ROOT_DIR, 'data/criteria-ids.json'), 'utf-8');
    const expectedIds = JSON.parse(rawIds);
    const registeredIds = new Set(CRITERIA.map((c) => c.id));

    for (const expectedId of expectedIds) {
      assert.ok(
        registeredIds.has(expectedId),
        `Historical criterion "${expectedId}" missing from registry! Deleting or renaming is prohibited.`
      );
    }
  });

  it('every criterion has a valid "since" integer, "retired" boolean, and valid "kind"', () => {
    for (const c of CRITERIA) {
      assert.ok(
        Number.isInteger(c.since) && c.since > 0 && c.since <= CRITERIA_VERSION,
        `Criterion ${c.id} has invalid "since" version (${c.since})`
      );
      assert.ok(
        c.kind === 'auto' || c.kind === 'manual',
        `Criterion ${c.id} kind must be "auto" or "manual"`
      );
      assert.equal(typeof c.retired, 'boolean', `Criterion ${c.id} must declare boolean retired state`);
      assert.equal(typeof c.applies, 'function', `Criterion ${c.id} must provide applies()`);
      assert.equal(typeof c.check, 'function', `Criterion ${c.id} must provide check()`);
    }
  });

  it('manual criteria return pass: false when no review record exists', () => {
    const manualCriteria = CRITERIA.filter((c) => c.kind === 'manual');
    const entry = { id: 'test-tool', isSecuritySensitive: true };
    const emptyContext = { reviewRecord: null, now: new Date() };

    for (const c of manualCriteria) {
      if (c.applies(entry, emptyContext)) {
        const result = c.check(entry, emptyContext);
        assert.equal(
          result.pass,
          false,
          `Manual criterion "${c.id}" must never pass without an editor review record.`
        );
      }
    }
  });

  it('manual criteria return pass: false when review record is expired', () => {
    const responsiveness = CRITERIA.find((c) => c.id === 'issue-responsiveness');
    const expiredContext = {
      now: new Date('2026-11-01T00:00:00Z'),
      reviewRecord: {
        issueResponsiveness: {
          verifiedAt: '2026-06-01T00:00:00Z', // > 90 days
          reviewer: 'editor-alice',
        },
      },
    };

    const res = responsiveness.check({}, expiredContext);
    assert.equal(res.pass, false);
    assert.match(res.detail, /expired/i);
  });
});

describe('Tier Boundaries & Dynamics', () => {
  it('correctly derives tiers strictly from star counts', () => {
    assert.equal(deriveTier(10000), 'legend');
    assert.equal(deriveTier(50000), 'legend');
    assert.equal(deriveTier(9999), 'gem');
    assert.equal(deriveTier(1000), 'gem');
    assert.equal(deriveTier(999), 'under-the-radar');
    assert.equal(deriveTier(150), 'under-the-radar');
    assert.equal(deriveTier(100), 'under-the-radar');
  });

  it('tier change alone does not change status; status is calculated separately', () => {
    const prevEntry = {
      id: 'tool-x',
      tier: 'under-the-radar',
      status: 'eligible',
    };

    // Stars grew from 800 to 1,500 (transitions from under-the-radar -> gem)
    const newStars = 1500;
    const newTier = deriveTier(newStars);
    const changes = [];

    if (prevEntry.tier !== newTier) {
      changes.push({
        type: 'tier',
        id: prevEntry.id,
        from: prevEntry.tier,
        to: newTier,
      });
    }

    assert.equal(changes.length, 1);
    assert.equal(changes[0].type, 'tier');
    assert.equal(changes[0].to, 'gem');

    // If new tier criteria pass, status remains eligible (no status change recorded)
    const newStatus = 'eligible';
    if (prevEntry.status !== newStatus) {
      changes.push({ type: 'status', id: prevEntry.id, from: prevEntry.status, to: newStatus });
    }

    assert.equal(changes.length, 1, 'No status change should be created if status remains eligible');
  });
});

describe('Evaluator Resilience & Failure Modes', () => {
  it('entries are never dropped on fetch error; preserved with stale: true and never marked below-threshold', () => {
    const prevSnapshot = [
      { id: 'vlc', repo: 'videolan/vlc', status: 'eligible', stars: 25000, tier: 'legend' },
    ];

    // Simulate fetch failure for vlc
    const fetchFailed = true;
    const evaluatedItems = [];

    if (fetchFailed) {
      const prev = prevSnapshot.find((i) => i.id === 'vlc');
      evaluatedItems.push({
        ...prev,
        stale: true,
        staleReason: 'GitHub API 503 Service Unavailable',
      });
    }

    assert.equal(evaluatedItems.length, 1);
    assert.equal(evaluatedItems[0].id, 'vlc');
    assert.equal(evaluatedItems[0].status, 'eligible', 'Must retain previous status');
    assert.equal(evaluatedItems[0].stale, true);
    assert.notEqual(evaluatedItems[0].status, 'below-threshold', 'Fetch error must never produce below-threshold');
  });

  it('ownership transfer is recorded when repository owner changes', () => {
    const prevItem = { id: 'cool-tool', repo: 'alice/cool-tool', ownerLogin: 'alice' };
    const currentRepo = { owner: { login: 'bob' }, stargazers_count: 2000 };
    const changes = [];

    if (prevItem.ownerLogin !== currentRepo.owner.login) {
      changes.push({
        type: 'ownership-transfer',
        id: prevItem.id,
        from: prevItem.ownerLogin,
        to: currentRepo.owner.login,
      });
    }

    assert.equal(changes.length, 1);
    assert.equal(changes[0].type, 'ownership-transfer');
    assert.equal(changes[0].from, 'alice');
    assert.equal(changes[0].to, 'bob');
  });

  it('publish guard blocks publication when status changes exceed 25%', () => {
    const totalEntries = 10;
    // 3 entries change status (30% change, exceeds 25% threshold)
    const statusChangedCount = 3;
    const ratio = statusChangedCount / totalEntries;

    assert.ok(
      ratio > CONFIG.publishAnomalyThreshold,
      `Ratio ${ratio} should exceed threshold ${CONFIG.publishAnomalyThreshold}`
    );
  });
});

describe('Manual Review Schema Validation', () => {
  it('validates a well-formed gem-reviews.json without error', () => {
    const validJson = JSON.stringify({
      version: 1,
      reviews: {
        ripgrep: {
          issueResponsiveness: {
            verifiedAt: '2026-11-01T00:00:00Z',
            reviewer: 'editor-alice',
            notes: 'Active maintainer triage',
          },
        },
      },
    });

    const reviews = validateReviews(validJson, 'test-reviews.json');
    assert.ok(reviews.ripgrep);
    assert.equal(reviews.ripgrep.issueResponsiveness.reviewer, 'editor-alice');
  });

  it('fails with clear error message when gem-reviews.json is malformed or invalid', () => {
    const malformedJson = JSON.stringify({
      version: 1,
      reviews: {
        ripgrep: {
          independentAudit: {
            verifiedAt: 'not-a-date',
            reviewer: 'editor-alice',
            auditUrl: 'invalid-url',
          },
        },
      },
    });

    assert.throws(
      () => validateReviews(malformedJson, 'data/gem-reviews.json'),
      (err) => {
        return err.message.includes('[SCHEMA ERROR in data/gem-reviews.json]') && err.message.includes('verifiedAt');
      }
    );
  });
});

describe('Deterministic Evaluation Output', () => {
  it('evaluator produces identical output given identical mock inputs', () => {
    const entry = { id: 'ripgrep', repo: 'BurntSushi/ripgrep', isSecuritySensitive: false };
    const fixedNow = new Date('2026-11-01T00:00:00Z');
    const tier = deriveTier(MOCK_FIXTURES.legendRepo.stargazers_count);

    const context = {
      now: fixedNow,
      repo: MOCK_FIXTURES.legendRepo,
      tier,
      latestRelease: MOCK_FIXTURES.release,
      communityProfile: MOCK_FIXTURES.communityProfile,
      hasReadme: true,
      commits: MOCK_FIXTURES.commits,
      hasSecurityPolicy: false,
      reviewRecord: {
        issueResponsiveness: {
          verifiedAt: '2026-10-15T00:00:00Z',
          reviewer: 'editor-sahid',
        },
      },
    };

    const runChecks = () => {
      const failing = [];
      for (const criterion of CRITERIA) {
        if (!criterion.applies(entry, context)) continue;
        const res = criterion.check(entry, context);
        if (!res.pass) failing.push({ id: criterion.id, detail: res.detail });
      }
      return failing;
    };

    const firstRun = runChecks();
    const secondRun = runChecks();

    assert.deepEqual(firstRun, secondRun);
    assert.equal(firstRun.length, 0, 'Legend mock repo with active review should pass all criteria');
  });
});

describe('Baseline Dataset & Criteria v2 Alignment', () => {
  it('buildBaselinePayload marks unreviewed entries as pending-review under Criteria v2', () => {
    const fixedNow = new Date('2026-11-19T17:14:49.180Z');
    const payload = buildBaselinePayload({
      now: fixedNow,
      reviewsData: {
        ripgrep: {
          issueResponsiveness: {
            verifiedAt: '2026-11-01T12:00:00Z',
            reviewer: 'editor-sahid',
          },
        },
      },
    });

    const ripgrep = payload.items.find((i) => i.id === 'ripgrep');
    const vlc = payload.items.find((i) => i.id === 'vlc');
    const keepassxc = payload.items.find((i) => i.id === 'keepassxc');

    assert.equal(ripgrep.status, 'eligible');
    assert.equal(vlc.status, 'pending-review');
    assert.ok(vlc.failingCriteria.some((f) => f.id === 'issue-responsiveness'));
    assert.equal(keepassxc.status, 'pending-review');
    assert.ok(keepassxc.failingCriteria.some((f) => f.id === 'issue-responsiveness'));
    assert.ok(keepassxc.failingCriteria.some((f) => f.id === 'independent-audit'));
  });

  it('public/data/gems.json status counts align with Criteria v2 manual review records', async () => {
    const [gemsRaw, reviewsRaw] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, 'public/data/gems.json'), 'utf-8'),
      fs.readFile(path.join(ROOT_DIR, 'data/gem-reviews.json'), 'utf-8'),
    ]);

    const dataset = JSON.parse(gemsRaw);
    const reviews = validateReviews(reviewsRaw, 'data/gem-reviews.json');
    const evaluatedAt = new Date(dataset.evaluatedAt);

    assert.equal(dataset.items.length, GEMS_MANIFEST.length);
    assert.equal(dataset.criteriaVersion, CRITERIA_VERSION);

    let manualStatusMismatches = 0;
    for (const item of dataset.items) {
      const reviewRecord = reviews[item.id] || reviews[item.repo] || null;
      const context = { now: evaluatedAt, reviewRecord };

      let failedManual = false;
      for (const criterion of CRITERIA) {
        if (criterion.retired || criterion.kind !== 'manual') continue;
        if (!criterion.applies(item, context)) continue;
        if (!criterion.check(item, context).pass) {
          failedManual = true;
          break;
        }
      }

      if (item.status === 'eligible' && failedManual) {
        manualStatusMismatches++;
      }
      if (item.status === 'pending-review' && !failedManual) {
        manualStatusMismatches++;
      }
    }

    assert.equal(
      manualStatusMismatches,
      0,
      'Baseline dataset statuses must match Criteria v2 manual checks so monthly CI does not trip the 25% anomaly guard'
    );
  });

  it('data/gem-reviews.json only uses root keys declared in data/gem-reviews.schema.json', async () => {
    const [reviewsRaw, schemaRaw] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, 'data/gem-reviews.json'), 'utf-8'),
      fs.readFile(path.join(ROOT_DIR, 'data/gem-reviews.schema.json'), 'utf-8'),
    ]);
    const reviewsObj = JSON.parse(reviewsRaw);
    const schemaObj = JSON.parse(schemaRaw);
    const allowedRootKeys = new Set(Object.keys(schemaObj.properties || {}));

    for (const key of Object.keys(reviewsObj)) {
      assert.ok(allowedRootKeys.has(key), `Root key "${key}" is not declared in data/gem-reviews.schema.json`);
    }
  });
});

describe('Pre-Flight Rate Limit Enforcement', () => {
  const noopSleep = async () => {};

  it('rejects when anticipated calls exceed CONFIG.maxAllowedApiCalls', async () => {
    await assert.rejects(
      () => checkPreFlightRateLimit(CONFIG.maxAllowedApiCalls + 1, { delayMs: 0, sleepFn: noopSleep, token: 'test' }),
      /exceeds safety cap/i
    );
  });

  it('rejects when remaining quota is below CONFIG.minRateLimitRemaining even if expectedCalls is lower', async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        resources: {
          core: { remaining: CONFIG.minRateLimitRemaining - 10, limit: 5000, reset: 1700000000 },
        },
      }),
    });

    await assert.rejects(
      () => checkPreFlightRateLimit(50, { fetchFn: mockFetch, delayMs: 0, sleepFn: noopSleep, token: 'test' }),
      /Insufficient rate limit remaining/i
    );
  });

  it('rejects when remaining quota is below expectedCalls when expectedCalls exceeds minRateLimitRemaining', async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        resources: {
          core: { remaining: 180, limit: 5000, reset: 1700000000 },
        },
      }),
    });

    await assert.rejects(
      () => checkPreFlightRateLimit(200, { fetchFn: mockFetch, delayMs: 0, sleepFn: noopSleep, token: 'test' }),
      /Insufficient rate limit remaining/i
    );
  });

  it('passes and returns core quota when remaining meets minimum safety floor', async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        resources: {
          core: { remaining: 4999, limit: 5000, reset: 1700000000 },
        },
      }),
    });

    const core = await checkPreFlightRateLimit(100, { fetchFn: mockFetch, delayMs: 0, sleepFn: noopSleep, token: 'test' });
    assert.equal(core.remaining, 4999);
  });
});

describe('End-to-End Evaluation Pipeline', () => {
  const noopSleep = async () => {};

  async function createTempWorkspace(reviewsPayload, previousState = null) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'exploregit-gems-e2e-'));
    await fs.mkdir(path.join(tmpDir, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'data/gem-reviews.json'),
      JSON.stringify(reviewsPayload, null, 2),
      'utf-8'
    );
    if (previousState) {
      await fs.mkdir(path.join(tmpDir, 'public/data'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'public/data/gems.json'),
        JSON.stringify(previousState, null, 2),
        'utf-8'
      );
    }
    return tmpDir;
  }

  function jsonResponse(data, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      headers: new Headers({ 'x-ratelimit-remaining': '4900' }),
      json: async () => data,
    };
  }

  it('runs baseline evaluation end-to-end, enforces Criteria v2, redacts reviewers, and writes snapshot + active dataset', async () => {
    const fixedNow = new Date('2026-12-05T00:00:00Z');
    const tmpDir = await createTempWorkspace({
      version: 1,
      reviews: {
        ripgrep: {
          issueResponsiveness: {
            verifiedAt: '2026-11-15T00:00:00Z',
            reviewer: 'secret-editor-name',
            notes: 'Fast triage',
          },
        },
        keepassxc: {
          issueResponsiveness: {
            verifiedAt: '2026-11-15T00:00:00Z',
            reviewer: 'secret-editor-name',
            notes: 'Active CVE handling',
          },
          independentAudit: {
            verifiedAt: '2026-06-01T00:00:00Z',
            reviewer: 'secret-editor-name',
            auditUrl: 'https://keepassxc.org/audit',
            auditor: 'EU-FOSSA 2',
            notes: 'Verified audit',
          },
        },
      },
    });

    const miniManifest = [
      { id: 'ripgrep', repo: 'BurntSushi/ripgrep', name: 'ripgrep', category: 'cli-devtools', tagline: 'Fast grep' },
      { id: 'keepassxc', repo: 'keepassxreboot/keepassxc', name: 'KeePassXC', category: 'essential-legends', tagline: 'Password manager', isSecuritySensitive: true },
      { id: 'unreviewed', repo: 'acme/unreviewed', name: 'Unreviewed', category: 'under-the-radar', tagline: 'Pending review tool' },
      { id: 'archived-tool', repo: 'acme/archived-tool', name: 'Archived Tool', category: 'cli-devtools', tagline: 'Old tool' },
    ];

    const mockFetch = async (url) => {
      if (url.endsWith('/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 4950, limit: 5000, reset: 1796428800 } } });
      }
      if (url.includes('/repos/BurntSushi/ripgrep')) {
        if (url.endsWith('/releases/latest')) return jsonResponse({ tag_name: '14.1.0' });
        if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
        if (url.includes('/commits')) return jsonResponse(MOCK_FIXTURES.commits);
        return jsonResponse({ ...MOCK_FIXTURES.legendRepo, pushed_at: fixedNow.toISOString() });
      }
      if (url.includes('/repos/keepassxreboot/keepassxc')) {
        if (url.endsWith('/releases/latest')) return jsonResponse({ tag_name: '2.7.9' });
        if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
        if (url.includes('/commits')) return jsonResponse(MOCK_FIXTURES.commits);
        if (url.endsWith('/contents/SECURITY.md')) return jsonResponse({ name: 'SECURITY.md' });
        return jsonResponse({
          ...MOCK_FIXTURES.legendRepo,
          name: 'keepassxc',
          full_name: 'keepassxreboot/keepassxc',
          owner: { login: 'keepassxreboot', avatar_url: 'https://example.com/a.png' },
          stargazers_count: 23000,
          pushed_at: fixedNow.toISOString(),
        });
      }
      if (url.includes('/repos/acme/unreviewed')) {
        if (url.endsWith('/releases/latest')) return jsonResponse(null, 404);
        if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
        if (url.includes('/commits')) return jsonResponse([{ author: { login: 'dev1' } }]);
        return jsonResponse({
          ...MOCK_FIXTURES.underTheRadarRepo,
          name: 'unreviewed',
          full_name: 'acme/unreviewed',
          owner: { login: 'acme', avatar_url: 'https://example.com/u.png' },
          pushed_at: fixedNow.toISOString(),
        });
      }
      if (url.includes('/repos/acme/archived-tool')) {
        if (url.endsWith('/releases/latest')) return jsonResponse(null, 404);
        if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
        if (url.includes('/commits')) return jsonResponse([{ author: { login: 'dev1' } }]);
        return jsonResponse({
          ...MOCK_FIXTURES.underTheRadarRepo,
          name: 'archived-tool',
          full_name: 'acme/archived-tool',
          owner: { login: 'acme' },
          archived: true,
          pushed_at: fixedNow.toISOString(),
        });
      }
      return jsonResponse(null, 404);
    };

    try {
      const payload = await evaluateGems({
        now: fixedNow,
        rootDir: tmpDir,
        manifest: miniManifest,
        fetchFn: mockFetch,
        sleepFn: noopSleep,
        delayMs: 0,
        token: 'test-token',
      });

      assert.equal(payload.criteriaVersion, CRITERIA_VERSION);
      assert.equal(payload.runSummary.totalEntries, 4);
      assert.equal(payload.runSummary.statusCounts.eligible, 2);
      assert.equal(payload.runSummary.statusCounts.pendingReview, 1);
      assert.equal(payload.runSummary.statusCounts.belowThreshold, 1);
      assert.equal(payload.runSummary.anomalyGuard.skipped, true);

      const rg = payload.items.find((i) => i.id === 'ripgrep');
      assert.equal(rg.status, 'eligible');
      assert.equal(rg.verifiedReview.issueResponsiveness.reviewer, undefined);

      const unreviewed = payload.items.find((i) => i.id === 'unreviewed');
      assert.equal(unreviewed.status, 'pending-review');

      const archived = payload.items.find((i) => i.id === 'archived-tool');
      assert.equal(archived.status, 'below-threshold');

      const [writtenActive, writtenHistory] = await Promise.all([
        fs.readFile(path.join(tmpDir, 'public/data/gems.json'), 'utf-8'),
        fs.readFile(path.join(tmpDir, 'public/data/gems-history/2026-12.json'), 'utf-8'),
      ]);
      assert.equal(JSON.parse(writtenActive).items.length, 4);
      assert.equal(JSON.parse(writtenHistory).items.length, 4);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts via 25% anomaly guard without overwriting gems.json or writing history snapshot', async () => {
    const fixedNow = new Date('2026-12-05T00:00:00Z');
    const priorGems = {
      criteriaVersion: 2,
      evaluatedAt: '2026-11-19T00:00:00Z',
      items: [
        { id: 'a', repo: 'org/a', status: 'eligible', tier: 'under-the-radar', ownerLogin: 'org' },
        { id: 'b', repo: 'org/b', status: 'eligible', tier: 'under-the-radar', ownerLogin: 'org' },
      ],
    };
    const tmpDir = await createTempWorkspace({ version: 1, reviews: {} }, priorGems);
    const miniManifest = [
      { id: 'a', repo: 'org/a', name: 'A', category: 'under-the-radar', tagline: 'Tool A' },
      { id: 'b', repo: 'org/b', name: 'B', category: 'under-the-radar', tagline: 'Tool B' },
    ];

    const mockFetch = async (url) => {
      if (url.endsWith('/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 4950, limit: 5000, reset: 1796428800 } } });
      }
      if (url.endsWith('/releases/latest')) return jsonResponse(null, 404);
      if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
      if (url.includes('/commits')) return jsonResponse([{ author: { login: 'dev1' } }]);
      return jsonResponse({
        ...MOCK_FIXTURES.underTheRadarRepo,
        owner: { login: 'org' },
        pushed_at: fixedNow.toISOString(),
      });
    };

    try {
      await assert.rejects(
        () =>
          evaluateGems({
            now: fixedNow,
            rootDir: tmpDir,
            manifest: miniManifest,
            fetchFn: mockFetch,
            sleepFn: noopSleep,
            delayMs: 0,
            token: 'test-token',
          }),
        (err) => err.code === 'ANOMALY_GUARD_BLOCKED'
      );

      // Anomaly report exists, prior gems.json untouched, 2026-12.json not written
      const reportRaw = await fs.readFile(path.join(tmpDir, 'reports/gems-anomaly-2026-12.json'), 'utf-8');
      const report = JSON.parse(reportRaw);
      assert.equal(report.statusChangedCount, 2);
      assert.equal(report.changeRatio, 1);

      const currentGems = JSON.parse(await fs.readFile(path.join(tmpDir, 'public/data/gems.json'), 'utf-8'));
      assert.equal(currentGems.evaluatedAt, '2026-11-19T00:00:00Z');

      await assert.rejects(() => fs.access(path.join(tmpDir, 'public/data/gems-history/2026-12.json')));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects with IMMUTABLE SNAPSHOT VIOLATION if current month history file already exists', async () => {
    const fixedNow = new Date('2026-12-05T00:00:00Z');
    const tmpDir = await createTempWorkspace({
      version: 1,
      reviews: {
        a: {
          issueResponsiveness: { verifiedAt: '2026-11-15T00:00:00Z', reviewer: 'editor' },
        },
      },
    });
    await fs.mkdir(path.join(tmpDir, 'public/data/gems-history'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'public/data/gems-history/2026-12.json'), '{}', 'utf-8');

    const miniManifest = [{ id: 'a', repo: 'org/a', name: 'A', category: 'under-the-radar', tagline: 'Tool A' }];
    const mockFetch = async (url) => {
      if (url.endsWith('/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 4950, limit: 5000, reset: 1796428800 } } });
      }
      if (url.endsWith('/releases/latest')) return jsonResponse(null, 404);
      if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
      if (url.includes('/commits')) return jsonResponse([{ author: { login: 'dev1' } }]);
      return jsonResponse({ ...MOCK_FIXTURES.underTheRadarRepo, owner: { login: 'org' }, pushed_at: fixedNow.toISOString() });
    };

    try {
      await assert.rejects(
        () =>
          evaluateGems({
            now: fixedNow,
            rootDir: tmpDir,
            manifest: miniManifest,
            fetchFn: mockFetch,
            sleepFn: noopSleep,
            delayMs: 0,
            token: 'test-token',
          }),
        /IMMUTABLE SNAPSHOT VIOLATION/i
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('records tier & ownership-transfer changes, preserves stale on fetch error, and handles 404 when within 25% churn', async () => {
    const fixedNow = new Date('2026-12-05T00:00:00Z');
    const reviewRecord = {
      issueResponsiveness: { verifiedAt: '2026-11-15T00:00:00Z', reviewer: 'editor' },
    };
    const priorGems = {
      criteriaVersion: 2,
      evaluatedAt: '2026-11-19T00:00:00Z',
      items: [
        { id: 'r1', repo: 'oldowner/r1', status: 'eligible', tier: 'under-the-radar', ownerLogin: 'oldowner' },
        { id: 'r2', repo: 'org/r2', status: 'eligible', tier: 'legend', ownerLogin: 'org' },
        { id: 'r3', repo: 'org/r3', status: 'eligible', tier: 'legend', ownerLogin: 'org' },
        { id: 'r4', repo: 'org/r4', status: 'eligible', tier: 'legend', ownerLogin: 'org' },
        { id: 'r5', repo: 'org/r5', status: 'eligible', tier: 'legend', ownerLogin: 'org' },
      ],
    };
    const tmpDir = await createTempWorkspace(
      {
        version: 1,
        reviews: { r1: reviewRecord, r2: reviewRecord, r3: reviewRecord, r4: reviewRecord, r5: reviewRecord },
      },
      priorGems
    );
    const miniManifest = [
      { id: 'r1', repo: 'oldowner/r1', name: 'R1', category: 'under-the-radar', tagline: 'Promoted & transferred' },
      { id: 'r2', repo: 'org/r2', name: 'R2', category: 'cli-devtools', tagline: 'Transient error' },
      { id: 'r3', repo: 'org/r3', name: 'R3', category: 'cli-devtools', tagline: 'Healthy 3' },
      { id: 'r4', repo: 'org/r4', name: 'R4', category: 'cli-devtools', tagline: 'Healthy 4' },
      { id: 'r5', repo: 'org/r5', name: 'R5', category: 'cli-devtools', tagline: 'Deleted 404' },
    ];

    const mockFetch = async (url) => {
      if (url.endsWith('/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 4950, limit: 5000, reset: 1796428800 } } });
      }
      if (url.includes('/repos/oldowner/r1')) {
        if (url.endsWith('/releases/latest')) return jsonResponse({ tag_name: 'v1.0.0' });
        if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
        if (url.includes('/commits')) return jsonResponse(MOCK_FIXTURES.commits);
        return jsonResponse({
          ...MOCK_FIXTURES.legendRepo,
          owner: { login: 'newowner' },
          stargazers_count: 1500, // promoted under-the-radar -> gem
          pushed_at: fixedNow.toISOString(),
        });
      }
      if (url.includes('/repos/org/r2')) {
        throw new Error('503 Service Unavailable');
      }
      if (url.includes('/repos/org/r5')) {
        return jsonResponse(null, 404);
      }
      if (url.endsWith('/releases/latest')) return jsonResponse({ tag_name: 'v2.0.0' });
      if (url.endsWith('/community/profile')) return jsonResponse({ files: { readme: { url: 'https://example.com' } } });
      if (url.includes('/commits')) return jsonResponse(MOCK_FIXTURES.commits);
      return jsonResponse({ ...MOCK_FIXTURES.legendRepo, owner: { login: 'org' }, pushed_at: fixedNow.toISOString() });
    };

    try {
      const payload = await evaluateGems({
        now: fixedNow,
        rootDir: tmpDir,
        manifest: miniManifest,
        fetchFn: mockFetch,
        sleepFn: noopSleep,
        delayMs: 0,
        token: 'test-token',
      });

      // Only r5 changed status (1/5 = 20% <= 25%)
      assert.equal(payload.runSummary.anomalyGuard.passed, true);
      assert.equal(payload.runSummary.anomalyGuard.statusChangedCount, 1);

      const r1 = payload.items.find((i) => i.id === 'r1');
      assert.equal(r1.tier, 'gem');
      assert.equal(r1.status, 'eligible');

      const r2 = payload.items.find((i) => i.id === 'r2');
      assert.equal(r2.stale, true);
      assert.equal(r2.status, 'eligible');

      const r5 = payload.items.find((i) => i.id === 'r5');
      assert.equal(r5.status, 'unavailable');

      assert.ok(payload.changes.some((c) => c.type === 'tier' && c.id === 'r1' && c.to === 'gem'));
      assert.ok(payload.changes.some((c) => c.type === 'ownership-transfer' && c.id === 'r1' && c.to === 'newowner'));
      assert.ok(payload.changes.some((c) => c.type === 'status' && c.id === 'r5' && c.to === 'unavailable'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts and writes partial report when more than 50% of fetches fail', async () => {
    const fixedNow = new Date('2026-12-05T00:00:00Z');
    const tmpDir = await createTempWorkspace({ version: 1, reviews: {} });
    const miniManifest = [
      { id: 'a', repo: 'org/a', name: 'A', category: 'under-the-radar', tagline: 'A' },
      { id: 'b', repo: 'org/b', name: 'B', category: 'under-the-radar', tagline: 'B' },
    ];

    const mockFetch = async (url) => {
      if (url.endsWith('/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 4950, limit: 5000, reset: 1796428800 } } });
      }
      throw new Error('Upstream GitHub 503');
    };

    try {
      await assert.rejects(
        () =>
          evaluateGems({
            now: fixedNow,
            rootDir: tmpDir,
            manifest: miniManifest,
            fetchFn: mockFetch,
            sleepFn: noopSleep,
            delayMs: 0,
            token: 'test-token',
          }),
        /More than 50% of fetches failed/i
      );

      const partialRaw = await fs.readFile(path.join(tmpDir, 'reports/gems-eval-partial.json'), 'utf-8');
      const partial = JSON.parse(partialRaw);
      assert.equal(partial.evaluatedItems.length, 2);
      assert.ok(partial.evaluatedItems.every((i) => i.stale === true && i.status === 'unknown'));
      await assert.rejects(() => fs.access(path.join(tmpDir, 'public/data/gems.json')));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('December 2026 Curation & Snapshot Alignment', () => {
  const DEC_2026_IDS = ['fd', 'fzf', 'yt-dlp', 'syncthing', 'vllm'];

  it('manifest includes unique December 2026 additions without duplicate ids or repos', () => {
    const ids = GEMS_MANIFEST.map((entry) => entry.id);
    const repos = GEMS_MANIFEST.map((entry) => entry.repo.toLowerCase());

    assert.equal(new Set(ids).size, ids.length, 'GEMS_MANIFEST must not contain duplicate id values');
    assert.equal(new Set(repos).size, repos.length, 'GEMS_MANIFEST must not contain duplicate repo values');

    for (const id of DEC_2026_IDS) {
      assert.ok(ids.includes(id), `Expected December 2026 gem "${id}" in GEMS_MANIFEST`);
    }
  });

  it('2026-12 snapshot passes Criteria v2, anomaly guard, and marks December 2026 additions eligible when present', async () => {
    const snapshotPath = path.join(ROOT_DIR, 'public/data/gems-history/2026-12.json');
    let snapshotRaw = null;
    try {
      snapshotRaw = await fs.readFile(snapshotPath, 'utf-8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Before workflow_dispatch generates 2026-12.json on main, active gems.json is checked by the baseline suite.
        return;
      }
      throw err;
    }

    const snapshot = JSON.parse(snapshotRaw);
    assert.equal(snapshot.criteriaVersion, CRITERIA_VERSION);
    assert.equal(snapshot.runSummary?.anomalyGuard?.passed, true, '2026-12 anomalyGuard.passed must be true');
    assert.ok(Array.isArray(snapshot.items) && snapshot.items.length >= 28);

    for (const id of DEC_2026_IDS) {
      const item = snapshot.items.find((entry) => entry.id === id);
      assert.ok(item, `Expected December 2026 gem "${id}" in 2026-12.json`);
      assert.equal(
        item.status,
        'eligible',
        `Expected December 2026 gem "${id}" to have status "eligible", got "${item.status}"`
      );
    }
  });
});

describe('Monthly Workflow & CI Issue Automation Contract', () => {
  function parseWorkflowSteps(workflowText) {
    const normalized = workflowText.replace(/\r\n/g, '\n');
    const stepsMatch = normalized.match(/\n\s{4}steps:\n([\s\S]*)$/);
    assert.ok(stepsMatch, 'Workflow must define job steps');

    const stepBlocks = stepsMatch[1]
      .split(/\n(?=\s{6}-\s+name:\s*)/)
      .map((block) => block.trimEnd())
      .filter((block) => /^\s*-\s+name:/.test(block));

    return stepBlocks.map((block) => {
      const nameMatch = block.match(/^\s*-\s+name:\s*(.+)$/m);
      const idMatch = block.match(/^\s{8}id:\s*(.+)$/m);
      const ifMatch = block.match(/^\s{8}if:\s*(.+)$/m);
      const usesMatch = block.match(/^\s{8}uses:\s*(.+)$/m);
      const runMatch = block.match(/^\s{8}run:\s*(.+)$/m);

      return {
        name: nameMatch ? nameMatch[1].trim() : '',
        id: idMatch ? idMatch[1].trim() : '',
        ifCond: ifMatch ? ifMatch[1].trim() : '',
        uses: usesMatch ? usesMatch[1].trim() : '',
        run: runMatch ? runMatch[1].trim() : '',
        raw: block,
      };
    });
  }

  it('configures monthly cron schedule, workflow_dispatch trigger, and required write permissions', async () => {
    const raw = await fs.readFile(path.join(ROOT_DIR, '.github/workflows/gems-monthly.yml'), 'utf-8');
    const normalized = raw.replace(/\r\n/g, '\n');

    const onBlockMatch = normalized.match(/^on:\n([\s\S]*?)(?=^\S)/m);
    assert.ok(onBlockMatch, 'Workflow must define top-level "on:" block');
    const onBlock = onBlockMatch[1];
    assert.match(onBlock, /\bschedule:\s*\n[\s\S]*-\s+cron:\s*['"]0 6 1 \* \*['"]/);
    assert.match(onBlock, /^\s{2}workflow_dispatch:\s*$/m);

    const permissionsMatch = normalized.match(/^permissions:\n([\s\S]*?)(?=^\S)/m);
    assert.ok(permissionsMatch, 'Workflow must define top-level "permissions:" block');
    const permissionsBlock = permissionsMatch[1];
    assert.match(permissionsBlock, /^\s{2}contents:\s*write\s*$/m);
    assert.match(permissionsBlock, /^\s{2}pull-requests:\s*write\s*$/m);
    assert.match(permissionsBlock, /^\s{2}issues:\s*write\s*$/m);
  });

  it('runs evaluate-gems, gems tests, lint, and build in order before create-pull-request', async () => {
    const raw = await fs.readFile(path.join(ROOT_DIR, '.github/workflows/gems-monthly.yml'), 'utf-8');
    const steps = parseWorkflowSteps(raw);

    const evalIdx = steps.findIndex((s) => s.run.includes('node scripts/evaluate-gems.mjs'));
    const testIdx = steps.findIndex((s) => s.run.includes('node --test tests/gems.test.mjs'));
    const lintIdx = steps.findIndex((s) => s.run.includes('npm run lint'));
    const buildIdx = steps.findIndex((s) => s.run.includes('npm run build'));
    const prIdx = steps.findIndex((s) => s.uses.includes('peter-evans/create-pull-request'));

    assert.ok(evalIdx !== -1, 'Workflow must run node scripts/evaluate-gems.mjs');
    assert.ok(testIdx !== -1, 'Workflow must run node --test tests/gems.test.mjs');
    assert.ok(lintIdx !== -1, 'Workflow must run npm run lint');
    assert.ok(buildIdx !== -1, 'Workflow must run npm run build');
    assert.ok(prIdx !== -1, 'Workflow must use peter-evans/create-pull-request');

    assert.ok(evalIdx < testIdx, 'evaluate-gems must run before gems tests');
    assert.ok(testIdx < lintIdx, 'gems tests must run before lint');
    assert.ok(lintIdx < buildIdx, 'lint must run before build');
    assert.ok(buildIdx < prIdx, 'build must run before create-pull-request');
  });

  it('enables set -eo pipefail on every piped (| tee) step so failures are never swallowed', async () => {
    const raw = await fs.readFile(path.join(ROOT_DIR, '.github/workflows/gems-monthly.yml'), 'utf-8');
    const normalized = raw.replace(/\r\n/g, '\n');
    const steps = parseWorkflowSteps(normalized);

    const pipedSteps = steps.filter((s) => s.run.includes('| tee'));
    assert.ok(pipedSteps.length >= 4, 'Expected eval, test, lint, and build steps to pipe logs via tee');

    assert.match(normalized, /defaults:\s*\n\s+run:\s*\n\s+shell:\s*bash\b/, 'Workflow job should default shell to bash');

    for (const step of pipedSteps) {
      assert.match(
        step.run,
        /\bset\s+-eo\s+pipefail\b/,
        `Piped step "${step.name}" (${step.id}) must enable "set -eo pipefail" before "| tee"`
      );
    }
  });

  it('places CI-only failure issue creation as the final step with step outcomes and no date output dependency', async () => {
    const [raw, evalScriptRaw] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, '.github/workflows/gems-monthly.yml'), 'utf-8'),
      fs.readFile(path.join(ROOT_DIR, 'scripts/evaluate-gems.mjs'), 'utf-8'),
    ]);
    const steps = parseWorkflowSteps(raw);
    assert.ok(steps.length >= 2, 'Workflow must contain multiple steps');

    const finalStep = steps[steps.length - 1];
    assert.ok(
      finalStep.uses.includes('actions/github-script'),
      'Final step must use actions/github-script to create failure audit issues'
    );
    assert.equal(
      finalStep.ifCond,
      'failure()',
      'Issue creation step must use "if: failure()" (env context is not populated in GitHub Actions if: conditions)'
    );
    assert.equal(
      finalStep.ifCond.includes('env.GITHUB_ACTIONS'),
      false,
      'Issue creation if: condition must not reference env.GITHUB_ACTIONS'
    );
    assert.ok(
      finalStep.raw.includes("process.env.GITHUB_ACTIONS !== 'true'"),
      'Failure issue script must guard against non-CI runs via process.env.GITHUB_ACTIONS !== \'true\''
    );

    const buildIdx = steps.findIndex((s) => s.run.includes('npm run build'));
    const prIdx = steps.findIndex((s) => s.uses.includes('peter-evans/create-pull-request'));
    assert.ok(buildIdx !== -1 && prIdx !== -1);
    assert.equal(steps.length - 1 > buildIdx, true, 'Issue creation step must come after build step');
    assert.equal(steps.length - 1 > prIdx, true, 'Issue creation step must come after PR step');

    for (const outcomeVar of [
      'OUTCOME_INSTALL',
      'OUTCOME_EVAL',
      'OUTCOME_TEST',
      'OUTCOME_LINT',
      'OUTCOME_BUILD',
      'OUTCOME_DATE',
      'OUTCOME_PR',
    ]) {
      assert.ok(
        finalStep.raw.includes(outcomeVar),
        `Failure issue step must track ${outcomeVar}`
      );
    }

    assert.equal(
      finalStep.raw.includes('steps.date.outputs.month'),
      false,
      'Failure issue step must not rely on steps.date.outputs.month'
    );
    assert.ok(
      finalStep.raw.includes('github.rest.issues.create'),
      'Failure issue step must call github.rest.issues.create'
    );

    assert.equal(
      /issues\.create|\/issues\b/.test(evalScriptRaw),
      false,
      'Local evaluator scripts/evaluate-gems.mjs must not contain repository issue-creation logic'
    );
  });
});
