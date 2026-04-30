/**
 * MovieLens 100K progressive learning benchmark — Priority 2.
 *
 * Tests: "Day N > Day 1". Does Marble's ranking improve as the user provides
 * more reactions?
 *
 * Procedure:
 *   For each eligible user (≥ MOVIELENS_MIN_RATINGS ratings, default 50):
 *     sort their ratings by timestamp
 *     hold out last 20% as test set
 *     for K ∈ [1, 3, 5, 10, 20]:
 *       take first K ratings as history; replay with react('up' if rating≥4 else 'down')
 *       rank the test items (positives = rating≥4, negatives = rating≤2) against
 *         a pool of 50 random "negatives" (items not in user's history)
 *       compute nDCG@10 at this K
 *   Aggregate across users.
 *
 * Pass criteria:
 *   - nDCG@10(K=10) ≥ 1.5 × nDCG@10(K=1)   → learning curve exists
 *   - monotonically non-decreasing across K   → improvement is consistent
 *   - nDCG@10(K=20) ≥ 0.35                  → absolute quality bar
 *
 * Usage:
 *   node harness/run-movielens-progressive.js
 *   MOVIELENS_MIN_RATINGS=100 node harness/run-movielens-progressive.js
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { loadMovieLens } from '../datasets/movielens-loader.js';
import { ndcgAtK, mrr, precisionAtK, mean, formatMetrics } from './metrics.js';
import { buildMarble, disposeMarble } from './marble-factory.js';
import { pureLLMRankScores } from './pure-llm-ranker.js';

const argv = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const MIN_RATINGS = Number(process.env.MOVIELENS_MIN_RATINGS || 50);
const K_VALUES = [1, 3, 5, 10, 20];
const NEG_POOL_SIZE = 50;
const USER_CAP = Number(process.env.MOVIELENS_USER_CAP || 100);
const WITH_PURE_LLM = argv.includes('--pure-llm') || process.env.WITH_PURE_LLM === '1';

function log(msg) {
  if (!QUIET) console.log(msg);
}

function makeRng(seed = 1337) {
  let s = seed >>> 0;
  return function rng() {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Rank candidates by model score (descending) and return labels in rank order.
 */
function rank(labels, scores) {
  return labels
    .map((l, i) => ({ l, s: scores[i] ?? 0 }))
    .sort((a, b) => b.s - a.s)
    .map((x) => x.l);
}

async function evalUserAtK({
  history,
  testCandidates,
  testLabels,
  items,
  rng,
}) {
  const marble = await buildMarble({
    withLLM: false,
    withEmbeddings: true,
    marbleOpts: { count: testCandidates.length },
  });

  try {
    for (const h of history) {
      const reaction = h.rating >= 4 ? 'up' : h.rating <= 2 ? 'down' : 'skip';
      await marble.react(items.get(h.itemId), reaction);
    }

    const candObjs = testCandidates.map((id) => items.get(id)).filter(Boolean);
    const selected = await marble.select(candObjs);
    const scoreMap = new Map();
    for (const s of selected) {
      const id = s.story?.id ?? s.id;
      scoreMap.set(id, s.relevance_score ?? s.magic_score ?? 0);
    }
    const scores = testCandidates.map((id) => scoreMap.get(id) ?? 0);
    const sorted = rank(testLabels, scores);

    const out = {
      marble: {
        ndcg5: ndcgAtK(sorted, 5),
        ndcg10: ndcgAtK(sorted, 10),
        mrr: mrr([sorted]),
        p5: precisionAtK(sorted, 5),
      },
    };

    // Pure-LLM control on the same history + candidate set.
    if (WITH_PURE_LLM) {
      const histItems = history.map((h) => items.get(h.itemId)).filter(Boolean);
      const llmScores = await pureLLMRankScores({
        historyItems: histItems,
        candidates: candObjs,
      });
      const llmSorted = rank(testLabels, llmScores);
      out.pureLLM = {
        ndcg5: ndcgAtK(llmSorted, 5),
        ndcg10: ndcgAtK(llmSorted, 10),
        mrr: mrr([llmSorted]),
        p5: precisionAtK(llmSorted, 5),
      };
    }

    return out;
  } finally {
    await disposeMarble(marble);
  }
}

async function runOneUser({ ratings, items, allItemIds, rng }) {
  // Sort ascending by timestamp (already sorted by groupByUser, but be safe)
  const sorted = [...ratings].sort((a, b) => a.timestamp - b.timestamp);

  // Hold out last 20% as test. Keep only ratings with strong signal:
  // positives (rating ≥ 4) and hard negatives (rating ≤ 2).
  const holdoutStart = Math.floor(sorted.length * 0.8);
  const holdoutRatings = sorted.slice(holdoutStart).filter((r) => r.rating >= 4 || r.rating <= 2);
  if (holdoutRatings.length < 3) return null;

  // Build candidate pool: holdout items + 50 random non-history items as negatives.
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
  if (testLabels.reduce((a, b) => a + b, 0) === 0) return null;

  // Measure at each K in K_VALUES.
  const results = {};
  for (const K of K_VALUES) {
    if (sorted.length < K + holdoutRatings.length) {
      results[`k${K}`] = null;
      continue;
    }
    const history = sorted.slice(0, K);
    results[`k${K}`] = await evalUserAtK({
      history,
      testCandidates,
      testLabels,
      items,
      rng,
    });
  }
  return results;
}

async function main() {
  const t0 = performance.now();
  log(`\n╭─ MovieLens 100K progressive benchmark ${'─'.repeat(25)}`);
  log(`│  K values: ${K_VALUES.join(', ')}`);
  log(`│  min ratings/user: ${MIN_RATINGS}, neg pool: ${NEG_POOL_SIZE}, user cap: ${USER_CAP}`);
  log(`╰${'─'.repeat(60)}\n`);

  log('Loading MovieLens 100K...');
  const { items, byUser } = await loadMovieLens();
  const allItemIds = [...items.keys()];
  log(`  ${items.size} items, ${byUser.size} users loaded\n`);

  const eligible = [...byUser.entries()].filter(([, rs]) => rs.length >= MIN_RATINGS);
  log(`  ${eligible.length} users have ≥${MIN_RATINGS} ratings\n`);

  const rng = makeRng(1337);
  // Shuffle eligible and cap.
  const shuffled = [...eligible];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const selected = shuffled.slice(0, USER_CAP);

  const results = [];
  for (let i = 0; i < selected.length; i++) {
    const [userId, ratings] = selected[i];
    process.stdout.write(`\r  user ${i + 1}/${selected.length} (${userId})...`.padEnd(60));
    try {
      const r = await runOneUser({ ratings, items, allItemIds, rng });
      if (r) results.push({ userId, ...r });
    } catch (err) {
      log(`\n  ✗ ${userId} errored: ${err.message}`);
    }
  }
  process.stdout.write('\r' + ' '.repeat(60) + '\r');
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
  log(`\nEvaluated ${results.length} users in ${elapsedSec}s\n`);

  // Aggregate: for each K, the mean metrics across users — broken down by
  // ranker (marble + optionally pureLLM).
  const curve = {};
  const rankers = WITH_PURE_LLM ? ['marble', 'pureLLM'] : ['marble'];
  for (const K of K_VALUES) {
    const key = `k${K}`;
    curve[key] = {};
    for (const ranker of rankers) {
      curve[key][ranker] = {
        ndcg5: mean(results.map((r) => r[key]?.[ranker]?.ndcg5 ?? null)),
        ndcg10: mean(results.map((r) => r[key]?.[ranker]?.ndcg10 ?? null)),
        mrr: mean(results.map((r) => r[key]?.[ranker]?.mrr ?? null)),
        p5: mean(results.map((r) => r[key]?.[ranker]?.p5 ?? null)),
      };
    }
  }

  for (const ranker of rankers) {
    log(`╭─ Progressive curve [${ranker}] across ${results.length} users ${'─'.repeat(8)}`);
    log(`│  K       nDCG@5   nDCG@10  MRR      P@5`);
    for (const K of K_VALUES) {
      const r = curve[`k${K}`][ranker];
      log(
        `│  K=${String(K).padEnd(2)}    ${r.ndcg5.toFixed(4)}   ${r.ndcg10.toFixed(4)}   ${r.mrr.toFixed(4)}   ${r.p5.toFixed(4)}`,
      );
    }
    log(`╰${'─'.repeat(60)}\n`);
  }

  // Pass criteria — based on Marble curve.
  const k1 = curve.k1.marble.ndcg10;
  const k10 = curve.k10.marble.ndcg10;
  const k20 = curve.k20.marble.ndcg10;
  const monotonic = K_VALUES.every((K, i) => i === 0 || curve[`k${K}`].marble.ndcg10 >= curve[`k${K_VALUES[i - 1]}`].marble.ndcg10 - 0.01);
  const pass = {
    'nDCG@10(K=10) ≥ 1.5× nDCG@10(K=1)': k10 >= k1 * 1.5,
    'nDCG@10 curve monotonic (allowing 0.01 wiggle)': monotonic,
    'nDCG@10(K=20) ≥ 0.35': k20 >= 0.35,
  };
  log('Pass criteria:');
  for (const [k, v] of Object.entries(pass)) log(`  ${v ? '✓' : '✗'} ${k}`);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(process.cwd(), `results/movielens-progressive-${timestamp}.json`);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(
    outPath,
    JSON.stringify(
      {
        dataset: 'MovieLens-100K',
        usersEvaluated: results.length,
        kValues: K_VALUES,
        elapsedSec: Number(elapsedSec),
        curve,
        passCriteria: pass,
        perUser: results,
      },
      null,
      2,
    ),
  );
  log(`\nResults written to ${outPath}`);
}

main().catch((err) => {
  console.error('MovieLens benchmark failed:', err);
  process.exit(1);
});
