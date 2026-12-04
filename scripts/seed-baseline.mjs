import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GEMS_MANIFEST } from '../src/data/gemsManifest.js';
import { CRITERIA, CRITERIA_VERSION, deriveTier } from '../data/criteria.mjs';
import { sanitizeReviewForPublish, validateReviews } from './evaluate-gems.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

// Baseline star approximations for seeding before first live GitHub API run
const BASELINE_STAR_MAP = {
  opendots: 920,
  fieldwatch: 640,
  'clearai-dsh': 420,
  madeira: 780,
  'thinkwatch-lite': 890,
  'gh-secure': 950,
  vlc: 45000,
  localsend: 52000,
  sharex: 29000,
  handbrake: 24000,
  bleachbit: 18000,
  lazygit: 49000,
  starship: 46000,
  ripgrep: 49500,
  zoxide: 22000,
  ollama: 110000,
  jan: 27000,
  fabric: 28000,
  'llama-cpp': 69000,
  kdenlive: 15000,
  'stirling-pdf': 44000,
  keepassxc: 23000,
  'lossless-cut': 26000,
};

/**
 * Builds a Criteria v2-compliant baseline dataset from the manifest and verified review records.
 */
export function buildBaselinePayload({ now = new Date(), reviewsData = {} } = {}) {
  const evaluatedAt = now.toISOString();

  const items = GEMS_MANIFEST.map((manifestItem) => {
    const stars = BASELINE_STAR_MAP[manifestItem.id] || (manifestItem.isLegend ? 25000 : 850);
    const tier = deriveTier(stars);
    const review = reviewsData[manifestItem.id] || reviewsData[manifestItem.repo] || null;

    const failingCriteria = [];
    const manualContext = { now, reviewRecord: review };

    for (const criterion of CRITERIA) {
      if (criterion.retired || criterion.kind !== 'manual') continue;
      if (!criterion.applies(manifestItem, manualContext)) continue;

      const result = criterion.check(manifestItem, manualContext);
      if (!result.pass) {
        failingCriteria.push({
          id: criterion.id,
          kind: criterion.kind,
          detail: result.detail || 'Criterion check failed',
        });
      }
    }

    const status = failingCriteria.length > 0 ? 'pending-review' : 'eligible';

    return {
      ...manifestItem,
      description: manifestItem.tagline,
      stars,
      forks: Math.round(stars * 0.08),
      language: manifestItem.category === 'cli-devtools' ? 'Rust' : 'Multi',
      license: 'Open Source',
      topics: [manifestItem.category, 'open-source', 'curated'],
      githubUrl: `https://github.com/${manifestItem.repo}`,
      avatarUrl: `https://github.com/${manifestItem.repo.split('/')[0]}.png?size=120`,
      ownerLogin: manifestItem.repo.split('/')[0],
      tier,
      status,
      stale: false,
      failingCriteria,
      verifiedReview: sanitizeReviewForPublish(review),
      evaluatedAt,
    };
  });

  const runSummary = {
    evaluatedAt,
    criteriaVersion: CRITERIA_VERSION,
    totalEntries: items.length,
    statusCounts: {
      eligible: items.filter((i) => i.status === 'eligible').length,
      pendingReview: items.filter((i) => i.status === 'pending-review').length,
      belowThreshold: items.filter((i) => i.status === 'below-threshold').length,
      unavailable: items.filter((i) => i.status === 'unavailable').length,
      unknown: items.filter((i) => i.status === 'unknown').length,
    },
    staleCount: 0,
    apiCallsMade: 0,
    rateLimitRemaining: 5000,
    anomalyGuard: {
      skipped: true,
      reason: 'Baseline seed run: no prior state exists to compare',
    },
  };

  return {
    criteriaVersion: CRITERIA_VERSION,
    evaluatedAt,
    runSummary,
    changes: [],
    items,
  };
}

function parseCliArgs(argv) {
  const asOfArg = argv.find((arg) => arg.startsWith('--as-of='));
  const writeHistory = argv.includes('--write-history');
  const now = asOfArg ? new Date(asOfArg.slice('--as-of='.length)) : new Date();

  if (Number.isNaN(now.getTime())) {
    throw new Error(`Invalid --as-of timestamp: ${asOfArg}`);
  }

  return { now, writeHistory };
}

async function seed({ now = new Date(), writeHistory = false } = {}) {
  const reviewPath = path.join(ROOT_DIR, 'data/gem-reviews.json');
  const reviewsRaw = await fs.readFile(reviewPath, 'utf-8');
  const reviewsData = validateReviews(reviewsRaw, reviewPath);

  const payload = buildBaselinePayload({ now, reviewsData });

  const currentPath = path.join(ROOT_DIR, 'public/data/gems.json');
  await fs.mkdir(path.dirname(currentPath), { recursive: true });
  await fs.writeFile(currentPath, JSON.stringify(payload, null, 2), 'utf-8');

  if (writeHistory) {
    const yearMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const historyPath = path.join(ROOT_DIR, `public/data/gems-history/${yearMonth}.json`);
    await fs.mkdir(path.dirname(historyPath), { recursive: true });
    await fs.writeFile(historyPath, JSON.stringify(payload, null, 2), 'utf-8');
    console.log(`Seeded baseline public/data/gems.json and ${historyPath}`);
  } else {
    console.log(`Seeded baseline public/data/gems.json (pass --write-history to also write monthly snapshot)`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2));
  seed(options).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
