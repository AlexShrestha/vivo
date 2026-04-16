/**
 * Amazon Reviews 5-core benchmark — Priority 4.
 *
 * Tests domain transfer: does Marble work for e-commerce? Same harness,
 * different metadata.
 *
 * Procedure (per category in {Books, Electronics, Clothing_Shoes_and_Jewelry}):
 *   Same as MovieLens progressive:
 *     For each user with ≥AMAZON_MIN_RATINGS reviews:
 *       sort by timestamp
 *       hold out last 20%, with rating≥4 as label=1, rating≤2 as label=0
 *       for K ∈ [1, 5, 20]: use first K reviews as history, rank test set
 *       compute nDCG@10 at each K
 *
 * Pass criteria:
 *   - Marble beats popularity on nDCG@10 in all categories
 *   - Final nDCG@10 across categories is within 25% of each other
 *
 * Usage:
 *   node harness/run-amazon-benchmark.js
 *   AMAZON_CATEGORIES=Electronics,Books node harness/run-amazon-benchmark.js
 *   AMAZON_USER_CAP=30 node harness/run-amazon-benchmark.js
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { loadAmazonCategory } from '../datasets/amazon-loader.js';
import { tokenize, popularityScores, randomScores, textJaccardScores } from './baselines.js';
import { ndcgAtK, mrr, precisionAtK, auc, mean } from './metrics.js';
import { buildMarble, disposeMarble } from './marble-factory.js';

const argv = process.argv.slice(2);
// Defaults are small (<5MB download each). Override with AMAZON_CATEGORIES=
// Books,Electronics,Clothing_Shoes_and_Jewelry for the full-guide scale (will
// pull 500MB+ of CSVs + 1GB+ of metadata per category).
const CATEGORIES = (process.env.AMAZON_CATEGORIES || 'Gift_Cards,Magazine_Subscriptions,Video_Games')
  .split(',').map((s) => s.trim()).filter(Boolean);
const MIN_REVIEWS = Number(process.env.AMAZON_MIN_REVIEWS || 10);
const USER_CAP = Number(process.env.AMAZON_USER_CAP || 30);
const SAMPLE_LIMIT = Number(process.env.AMAZON_SAMPLE_LIMIT || 150_000);
const NEG_POOL_SIZE = 30;
const K_VALUES = [1, 5, 20];

function log(msg) { console.log(msg); }

function makeRng(seed = 24601) {
  let s = seed >>> 0;
  return function rng() {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rank(labels, scores) {
  return labels
    .map((l, i) => ({ l, s: scores[i] ?? 0 }))
    .sort((a, b) => b.s - a.s)
    .map((x) => x.l);
}

function populateTopics(item) {
  if (!item.topics || item.topics.length === 0) {
    item.topics = tokenize(item.story || item.title).slice(0, 5);
  }
  return item;
}

async function evalUser({ history, testCandidates, testLabels, items, popularity, rng }) {
  // Populate topics for Marble to differentiate
  for (const id of testCandidates) populateTopics(items.get(id));
  for (const h of history) populateTopics(items.get(h.itemId));

  const candObjs = testCandidates.map((id) => items.get(id)).filter(Boolean);

  const marble = await buildMarble({
    withLLM: false,
    withEmbeddings: true,
    marbleOpts: { count: candObjs.length },
  });

  try {
    for (const h of history) {
      const item = items.get(h.itemId);
      const reaction = h.rating >= 4 ? 'up' : h.rating <= 2 ? 'down' : 'skip';
      await marble.react(item, reaction);
    }

    const selected = await marble.select(candObjs);
    const scoreMap = new Map();
    for (const s of selected) {
      const id = s.story?.id ?? s.id;
      scoreMap.set(id, s.relevance_score ?? s.magic_score ?? 0);
    }
    const marbleScores = testCandidates.map((id) => scoreMap.get(id) ?? 0);

    const popScores = popularityScores(candObjs, popularity);
    const randScores = randomScores(candObjs.length, rng);
    const textScores = textJaccardScores(candObjs, history.map((h) => items.get(h.itemId)).filter(Boolean));

    const sortedM = rank(testLabels, marbleScores);
    const sortedP = rank(testLabels, popScores);
    const sortedR = rank(testLabels, randScores);
    const sortedT = rank(testLabels, textScores);

    return {
      marble: {
        auc: auc(testLabels, marbleScores),
        ndcg5: ndcgAtK(sortedM, 5),
        ndcg10: ndcgAtK(sortedM, 10),
        mrr: mrr([sortedM]),
        p5: precisionAtK(sortedM, 5),
      },
      popularity: {
        auc: auc(testLabels, popScores),
        ndcg5: ndcgAtK(sortedP, 5),
        ndcg10: ndcgAtK(sortedP, 10),
        mrr: mrr([sortedP]),
        p5: precisionAtK(sortedP, 5),
      },
      random: {
        auc: auc(testLabels, randScores),
        ndcg5: ndcgAtK(sortedR, 5),
        ndcg10: ndcgAtK(sortedR, 10),
        mrr: mrr([sortedR]),
        p5: precisionAtK(sortedR, 5),
      },
      textJaccard: {
        auc: auc(testLabels, textScores),
        ndcg5: ndcgAtK(sortedT, 5),
        ndcg10: ndcgAtK(sortedT, 10),
        mrr: mrr([sortedT]),
        p5: precisionAtK(sortedT, 5),
      },
    };
  } finally {
    await disposeMarble(marble);
  }
}

async function runCategory(category) {
  log(`\n═══ Amazon ${category} ═══`);
  // Video_Games and similar have large metadata files (400MB+) — only fetch
  // metadata for categories where it's small, or when the user really wants it.
  const withMeta = !['Video_Games', 'Musical_Instruments', 'Software', 'Industrial_and_Scientific'].includes(category)
    || process.env.AMAZON_WITH_META === '1';
  const { byUser, items, popularity } = await loadAmazonCategory(category, {
    sampleLimit: SAMPLE_LIMIT,
    withMeta,
  });
  const allItemIds = [...items.keys()];
  log(`  ${byUser.size} users, ${items.size} items, ${popularity.size} popular`);

  const eligible = [...byUser.entries()].filter(
    ([, rs]) => rs.length >= MIN_REVIEWS && rs.length >= Math.max(...K_VALUES) + 3,
  );
  const rng = makeRng(24601);
  const shuffled = [...eligible];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const sampled = shuffled.slice(0, USER_CAP);
  log(`  Sampled ${sampled.length}/${eligible.length} eligible users`);

  const perUser = [];
  for (let i = 0; i < sampled.length; i++) {
    const [userId, ratings] = sampled[i];
    process.stdout.write(`\r    user ${i + 1}/${sampled.length}...`.padEnd(40));

    const sorted = [...ratings].sort((a, b) => a.timestamp - b.timestamp);
    const holdoutStart = Math.floor(sorted.length * 0.8);
    const holdoutRatings = sorted.slice(holdoutStart).filter((r) => r.rating >= 4 || r.rating <= 2);
    if (holdoutRatings.length < 2) continue;

    const historySet = new Set(sorted.slice(0, holdoutStart).map((r) => r.itemId));
    const holdoutSet = new Set(holdoutRatings.map((r) => r.itemId));
    const pool = [...holdoutSet];
    let attempts = 0;
    while (pool.length < holdoutSet.size + NEG_POOL_SIZE && attempts < 5000) {
      const candidate = allItemIds[Math.floor(rng() * allItemIds.length)];
      if (!historySet.has(candidate) && !holdoutSet.has(candidate) && !pool.includes(candidate)) {
        pool.push(candidate);
      }
      attempts++;
    }
    const testCandidates = pool;
    const testLabels = testCandidates.map((id) => {
      const r = holdoutRatings.find((x) => x.itemId === id);
      if (!r) return 0;
      return r.rating >= 4 ? 1 : 0;
    });
    if (testLabels.reduce((a, b) => a + b, 0) === 0) continue;

    const userMetrics = { userId };
    for (const K of K_VALUES) {
      if (sorted.length < K + holdoutRatings.length) {
        userMetrics[`k${K}`] = null;
        continue;
      }
      const history = sorted.slice(0, K);
      try {
        userMetrics[`k${K}`] = await evalUser({
          history,
          testCandidates,
          testLabels,
          items,
          popularity,
          rng,
        });
      } catch (err) {
        log(`\n    ! ${userId} K=${K} errored: ${err.message}`);
      }
    }
    perUser.push(userMetrics);
  }
  process.stdout.write('\r' + ' '.repeat(40) + '\r');

  const aggregate = {};
  for (const K of K_VALUES) {
    aggregate[`k${K}`] = {};
    for (const ranker of ['marble', 'popularity', 'random', 'textJaccard']) {
      aggregate[`k${K}`][ranker] = {
        auc: mean(perUser.map((u) => u[`k${K}`]?.[ranker]?.auc ?? null)),
        ndcg5: mean(perUser.map((u) => u[`k${K}`]?.[ranker]?.ndcg5 ?? null)),
        ndcg10: mean(perUser.map((u) => u[`k${K}`]?.[ranker]?.ndcg10 ?? null)),
        mrr: mean(perUser.map((u) => u[`k${K}`]?.[ranker]?.mrr ?? null)),
        p5: mean(perUser.map((u) => u[`k${K}`]?.[ranker]?.p5 ?? null)),
      };
    }
  }

  return { category, usersEvaluated: perUser.length, aggregate, perUser };
}

async function main() {
  const t0 = performance.now();
  log(`\n╭─ Amazon 5-core benchmark ${'─'.repeat(40)}`);
  log(`│  categories: ${CATEGORIES.join(', ')}`);
  log(`│  min reviews/user: ${MIN_REVIEWS}, user cap: ${USER_CAP}, sample: ${SAMPLE_LIMIT}`);
  log(`╰${'─'.repeat(60)}\n`);

  const byCat = {};
  for (const cat of CATEGORIES) {
    byCat[cat] = await runCategory(cat);
  }

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
  log(`\n╭─ Summary (K=20 nDCG@10 per category) ${'─'.repeat(15)}`);
  const finals = [];
  for (const cat of CATEGORIES) {
    const final = byCat[cat].aggregate.k20?.marble?.ndcg10 ?? 0;
    const pop = byCat[cat].aggregate.k20?.popularity?.ndcg10 ?? 0;
    finals.push({ cat, marble: final, popularity: pop });
    log(`│  ${cat.padEnd(28)} marble=${final.toFixed(4)}  pop=${pop.toFixed(4)}`);
  }
  log(`╰${'─'.repeat(60)}\n`);

  // Pass criteria
  const allBeatPop = finals.every((f) => f.marble > f.popularity);
  const minMarble = Math.min(...finals.map((f) => f.marble));
  const maxMarble = Math.max(...finals.map((f) => f.marble));
  const within25 = maxMarble === 0 ? true : (maxMarble - minMarble) / maxMarble <= 0.25;
  const pass = {
    'Marble beats popularity in all categories (K=20)': allBeatPop,
    'nDCG@10 within 25% across categories': within25,
  };
  log('Pass criteria:');
  for (const [k, v] of Object.entries(pass)) log(`  ${v ? '✓' : '✗'} ${k}`);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(process.cwd(), `results/amazon-${timestamp}.json`);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(
    outPath,
    JSON.stringify(
      {
        dataset: 'Amazon-5-core',
        categories: CATEGORIES,
        kValues: K_VALUES,
        elapsedSec: Number(elapsedSec),
        byCategory: byCat,
        passCriteria: pass,
      },
      null,
      2,
    ),
  );
  log(`\nResults written to ${outPath}`);
}

main().catch((err) => {
  console.error('Amazon benchmark failed:', err);
  process.exit(1);
});
