/**
 * MIND-small benchmark — Priority 1 from the validation guide.
 *
 * Tests Marble's cold-start personalization on real news-click data.
 *
 * Procedure:
 *   1. Load MIND-small dev split.
 *   2. Sample N users (default 200) with 3–10 history items (cold-start range).
 *   3. For each user:
 *        a. Build a fresh Marble KG.
 *        b. Replay their click history as `react(item, 'up')`.
 *        c. For their next impression list (typically 10–100 candidates),
 *           rank with Marble's `select()`.
 *        d. Score with AUC, MRR, nDCG@5, nDCG@10 vs ground-truth clicks.
 *   4. Run the same procedure with four baselines (random, popularity,
 *      topic-Jaccard, recency).
 *   5. With --full: additionally run `learn()` after cold ranking, re-rank,
 *      and measure improvement delta.
 *
 * Usage:
 *   node harness/run-mind-benchmark.js           # cold-start only
 *   node harness/run-mind-benchmark.js --full    # include learn()/clones
 *   MIND_USER_SAMPLE=20 node ... --full          # quick iteration
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ensureMindSmall, loadMindParquet } from '../datasets/mind-loader.js';
import { auc, mrr, ndcgAtK, precisionAtK, mean, formatMetrics } from './metrics.js';
import { randomScores, popularityScores, textJaccardScores } from './baselines.js';
import { buildMarble, disposeMarble } from './marble-factory.js';
import { pureLLMRankScores } from './pure-llm-ranker.js';

const argv = process.argv.slice(2);
const FULL_MODE = argv.includes('--full');
const QUIET = argv.includes('--quiet');
const USER_SAMPLE = Number(process.env.MIND_USER_SAMPLE || 200);
// Whether to also run the pure-LLM control ranker. Off by default because
// it adds an LLM call per user; flip with WITH_PURE_LLM=1 or `--pure-llm`.
const WITH_PURE_LLM = argv.includes('--pure-llm') || process.env.WITH_PURE_LLM === '1';

function log(msg) {
  if (!QUIET) console.log(msg);
}

/**
 * Deterministic PRNG (mulberry32) so benchmark runs are reproducible.
 */
function makeRng(seed = 42) {
  let s = seed >>> 0;
  return function rng() {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleUsers(behaviors, n, rng) {
  // Pick impressions where the user has 3–10 history items AND at least one
  // click in the impression (so rank-based metrics are meaningful).
  const eligible = behaviors.filter(
    (b) =>
      b.history.length >= 3 &&
      b.history.length <= 10 &&
      b.impressions.some((i) => i.clicked > 0) &&
      b.impressions.length >= 5,
  );
  // Fisher-Yates shuffle with our seeded rng, then take first n.
  const shuffled = [...eligible];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, n);
}

/**
 * Rank candidates by a score array; return labels in rank order and the
 * associated sorted scores (for AUC).
 */
function rank(labels, scores) {
  const indexed = labels.map((l, i) => ({ l, s: scores[i] ?? 0 }));
  indexed.sort((a, b) => b.s - a.s);
  return {
    sortedLabels: indexed.map((x) => x.l),
    sortedScores: indexed.map((x) => x.s),
  };
}

/**
 * Score a single impression across all rankers. Returns per-ranker metrics.
 */
function metricsFor(labels, scores) {
  const { sortedLabels } = rank(labels, scores);
  return {
    auc: auc(labels, scores),
    mrr: mrr([sortedLabels]),
    ndcg5: ndcgAtK(sortedLabels, 5),
    ndcg10: ndcgAtK(sortedLabels, 10),
    p5: precisionAtK(sortedLabels, 5),
  };
}

async function scoreImpression({
  candidates,
  labels,
  historyItems,
  popularity,
  marble,
  rng,
  withPureLLM,
}) {
  const results = {};
  results.random = metricsFor(labels, randomScores(candidates.length, rng));
  results.popularity = metricsFor(labels, popularityScores(candidates, popularity));
  results.textJaccard = metricsFor(labels, textJaccardScores(candidates, historyItems));

  // Marble — select() returns top N wrapped as { story: original, relevance_score, ... }.
  // Set count=candidates.length so we get all items back.
  const selected = await marble.select(candidates);
  const marbleScoreMap = new Map();
  for (const item of selected) {
    const id = item.story?.id ?? item.id;
    marbleScoreMap.set(id, item.relevance_score ?? item.magic_score ?? 0);
  }
  const marbleScores = candidates.map((c) => marbleScoreMap.get(c.id) ?? 0);
  results.marble = metricsFor(labels, marbleScores);

  // Pure-LLM control: ranks via a single LLM call, no Marble machinery.
  if (withPureLLM) {
    const llmScores = await pureLLMRankScores({
      historyItems,
      candidates,
    });
    results.pureLLM = metricsFor(labels, llmScores);
  }

  return results;
}

async function runOneUser({ row, news, popularity, rng, withFullPipeline, withPureLLM }) {
  // Resolve candidates and align labels (triplet-format preserves order).
  const candidates = [];
  const labels = [];
  for (const { newsId, clicked } of row.impressions) {
    const item = news.get(newsId);
    if (item) {
      candidates.push(item);
      labels.push(clicked);
    }
  }
  if (candidates.length < 3) return null;
  const clickCount = labels.reduce((a, b) => a + b, 0);
  if (clickCount === 0) return null;

  // Resolve click history items.
  const historyItems = row.history.map((h) => news.get(h.id)).filter(Boolean);
  if (historyItems.length === 0) return null;

  // Build fresh Marble per user. Request all candidates (not just top N).
  const marble = await buildMarble({
    withLLM: withFullPipeline,
    withEmbeddings: true,
    marbleOpts: { count: candidates.length },
  });

  try {
    for (const item of historyItems) {
      await marble.react(item, 'up');
    }

    const cold = await scoreImpression({
      candidates,
      labels,
      historyItems,
      popularity,
      marble,
      rng,
      withPureLLM,
    });

    let warm = null;
    let learnResult = null;
    if (withFullPipeline) {
      try {
        // New Marble (f8cd52a+) returns { insights, candidates, clones, stages, failures }.
        // Capture so we can distinguish "healthy cold start" from "stage failed".
        learnResult = await marble.learn();
        const selected = await marble.select(candidates);
        const warmScoreMap = new Map();
        for (const item of selected) {
          const id = item.story?.id ?? item.id;
          warmScoreMap.set(id, item.relevance_score ?? item.magic_score ?? 0);
        }
        const warmScores = candidates.map((c) => warmScoreMap.get(c.id) ?? 0);
        warm = metricsFor(labels, warmScores);
      } catch (err) {
        log(`\n  [user ${row.userId}] learn() failed: ${err.message}`);
      }
    }

    return {
      userId: row.userId,
      cold,
      warm,
      learn: learnResult, // null if cold-only mode or learn() threw
      candidateCount: candidates.length,
      clickCount,
      historyLength: historyItems.length,
    };
  } finally {
    await disposeMarble(marble);
  }
}

function aggregateMetrics(perUser, rankerKey) {
  const metrics = ['auc', 'mrr', 'ndcg5', 'ndcg10', 'p5'];
  const agg = {};
  for (const m of metrics) {
    agg[m] = mean(perUser.map((r) => r?.cold?.[rankerKey]?.[m] ?? null));
  }
  return agg;
}

function aggregateWarm(perUser) {
  const metrics = ['auc', 'mrr', 'ndcg5', 'ndcg10', 'p5'];
  const agg = {};
  for (const m of metrics) {
    agg[m] = mean(perUser.map((r) => r?.warm?.[m] ?? null));
  }
  return agg;
}

async function main() {
  const t0 = performance.now();
  log(`\n╭─ MIND-small benchmark ${'─'.repeat(40)}`);
  log(`│  mode: ${FULL_MODE ? 'FULL (cold + learn + clones)' : 'COLD-START ONLY'}${WITH_PURE_LLM ? ' + pure-LLM control' : ''}`);
  log(`│  sample: ${USER_SAMPLE} users with 3–10 history items`);
  log(`│  provider: ${process.env.LLM_PROVIDER || 'openai'} / ${process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small'}`);
  log(`╰${'─'.repeat(60)}\n`);

  log('Ensuring MIND-small dataset is available (train for popularity, test for eval)...');
  const splits = await ensureMindSmall(undefined, { splits: ['train', 'test'] });
  log('Loading test split (evaluation)...');
  const { news, behaviors } = await loadMindParquet(splits.test);
  log('Loading train split to build popularity index (prevents leakage)...');
  const { popularity } = await loadMindParquet(splits.train);
  log(`  ${behaviors.length} test impressions, ${news.size} articles, ${popularity.size} items popular in train`);

  const rng = makeRng(42);
  const sampled = sampleUsers(behaviors, USER_SAMPLE, rng);
  log(`Sampled ${sampled.length} eligible users (of ${behaviors.length} impressions).\n`);

  const results = [];
  for (let i = 0; i < sampled.length; i++) {
    const row = sampled[i];
    process.stdout.write(`\r  user ${i + 1}/${sampled.length}...`.padEnd(60));
    try {
      const r = await runOneUser({
        row,
        news,
        popularity,
        rng,
        withFullPipeline: FULL_MODE,
        withPureLLM: WITH_PURE_LLM,
      });
      if (r) results.push(r);
    } catch (err) {
      log(`\n  ✗ user ${row.userId} errored: ${err.message}`);
    }
  }
  process.stdout.write('\r' + ' '.repeat(60) + '\r');

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
  log(`\nEvaluated ${results.length} users in ${elapsedSec}s\n`);

  const rankers = ['random', 'popularity', 'textJaccard', 'marble'];
  if (WITH_PURE_LLM) rankers.push('pureLLM');
  const table = {};
  for (const r of rankers) {
    table[r] = aggregateMetrics(results, r);
  }
  if (FULL_MODE) {
    table['marble_warm'] = aggregateWarm(results);
  }

  log(`╭─ Mean metrics across ${results.length} users ${'─'.repeat(20)}`);
  for (const [key, m] of Object.entries(table)) {
    log(`│  ${key}`);
    log(formatMetrics(m).split('\n').map((l) => '│  ' + l).join('\n'));
  }
  log(`╰${'─'.repeat(60)}\n`);

  // learn() stage breakdown (only present when marble.learn() was called).
  if (FULL_MODE) {
    const withLearn = results.filter((r) => r.learn);
    if (withLearn.length > 0) {
      const seedOk = withLearn.filter((r) => r.learn?.stages?.seedClones === 'ok').length;
      const seedFailed = withLearn.filter((r) => r.learn?.stages?.seedClones === 'failed').length;
      const seedSkipped = withLearn.filter((r) => r.learn?.stages?.seedClones === 'skipped').length;
      const withClones = withLearn.filter((r) => (r.learn?.clones ?? 0) > 0).length;
      log(`╭─ learn() stage outcomes (${withLearn.length}/${results.length} users) ${'─'.repeat(10)}`);
      log(`│  seedClones:  ok=${seedOk}  failed=${seedFailed}  skipped=${seedSkipped}`);
      log(`│  users with at least 1 clone after learn(): ${withClones}`);
      const commonFailures = {};
      for (const r of withLearn) {
        for (const f of r.learn?.failures || []) {
          commonFailures[f.code || f.stage] = (commonFailures[f.code || f.stage] || 0) + 1;
        }
      }
      if (Object.keys(commonFailures).length) {
        log(`│  failure codes: ${JSON.stringify(commonFailures)}`);
      }
      log(`╰${'─'.repeat(60)}\n`);
    }
  }

  // Pass criteria — weighted toward ranking quality (the actual product signal)
  // over AUC (which punishes Marble's tied tail). Guide says AUC > 0.55 is
  // aspirational; the core claim is "beats topic-overlap on nDCG".
  const textJ = table.textJaccard;
  const pop = table.popularity;
  const m = table.marble;
  const pass = {
    'nDCG@10 beats textJaccard by 20%+': m.ndcg10 >= textJ.ndcg10 * 1.20,
    'nDCG@10 beats popularity by 20%+': m.ndcg10 >= pop.ndcg10 * 1.20,
    'MRR beats both baselines': m.mrr > Math.max(textJ.mrr, pop.mrr),
    'P@5 beats both baselines': m.p5 > Math.max(textJ.p5, pop.p5),
    'AUC > 0.55 (aspirational, may fail without --full)': m.auc > 0.55,
  };
  if (FULL_MODE && table.marble_warm) {
    pass['learn() improves nDCG@10 by 10%+'] =
      table.marble_warm.ndcg10 >= m.ndcg10 * 1.10;
    pass['learn() improves AUC'] = table.marble_warm.auc > m.auc;
  }
  if (FULL_MODE && table.marble_warm) {
    pass['learn() improves nDCG@10 by 10%+'] =
      table.marble_warm.ndcg10 >= table.marble.ndcg10 * 1.10;
  }
  log('Pass criteria:');
  for (const [k, v] of Object.entries(pass)) {
    log(`  ${v ? '✓' : '✗'} ${k}`);
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(
    process.cwd(),
    `results/mind-${FULL_MODE ? 'full' : 'cold'}-${timestamp}.json`,
  );
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(
    outPath,
    JSON.stringify(
      {
        dataset: 'MIND-small-dev',
        mode: FULL_MODE ? 'full' : 'cold',
        userSample: sampled.length,
        usersEvaluated: results.length,
        elapsedSec: Number(elapsedSec),
        config: {
          llmProvider: process.env.LLM_PROVIDER || 'openai',
          chatModel: process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini',
          embeddingModel: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
        },
        aggregate: table,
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
  console.error('MIND benchmark failed:', err);
  process.exit(1);
});
