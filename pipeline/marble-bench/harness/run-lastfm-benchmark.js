/**
 * Last.fm 1K temporal drift benchmark — Priority 6.
 *
 * Tests whether Marble detects and adapts to user taste shifts over time.
 *
 * Procedure:
 *   1. Load listens (cap to manage memory). For each user, aggregate per-year
 *      artist play counts.
 *   2. Identify "drifting users": those whose top-20 artists in year t vs t+1
 *      have <50% overlap.
 *   3. For up to N drifters:
 *        a. Train KG on year 1 listens (react 'up' to top-20 artists).
 *        b. Score year 2's top-20 artists (label=1) mixed with year 1 top-20
 *           that disappeared in year 2 (label=0).
 *        c. Record nDCG@10 "before" (frozen year-1 model).
 *        d. Call marble.learn() to trigger L1.5/L2/L3 evolution.
 *        e. Also "react up" to a few year-2 artists to simulate fresh engagement.
 *        f. Score again — nDCG@10 "after".
 *   4. Pass if `after` nDCG@10 is higher than `before` for most drifters.
 *
 * Pass criteria:
 *   - Drift detected (majority of drifter users see improvement): ≥ 60%
 *   - Mean nDCG@10 after ≥ 1.10 × before
 *
 * Usage:
 *   node harness/run-lastfm-benchmark.js
 *   LASTFM_USER_CAP=30 LASTFM_LINE_CAP=2000000 node harness/run-lastfm-benchmark.js
 *
 * Note: this is LLM-hungry — each call to learn() can hit the LLM many times.
 * Keep user cap small (≤30) unless you have budget.
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { ensureLastfm, loadLastfmParquet } from '../datasets/lastfm-loader.js';
import { tokenize } from './baselines.js';
import { ndcgAtK, mrr, precisionAtK, mean } from './metrics.js';
import { buildMarble, disposeMarble } from './marble-factory.js';
import { pureLLMRankScores } from './pure-llm-ranker.js';

const argvL = process.argv.slice(2);
const WITH_PURE_LLM = argvL.includes('--pure-llm') || process.env.WITH_PURE_LLM === '1';

const USER_CAP = Number(process.env.LASTFM_USER_CAP || 15);
const LINE_CAP = Number(process.env.LASTFM_LINE_CAP || 1_500_000);
const TOP_N = 20;
const DRIFT_THRESHOLD = 0.5; // top-20 overlap < 50% counts as drift

function log(msg) { console.log(msg); }

function overlap(setA, setB) {
  let hit = 0;
  for (const x of setA) if (setB.has(x)) hit++;
  return setA.size === 0 ? 0 : hit / setA.size;
}

function topN(artistCounts, n) {
  return [...artistCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k]) => k);
}

async function main() {
  log(`\n╭─ Last.fm temporal drift benchmark ${'─'.repeat(30)}`);
  log(`│  user cap: ${USER_CAP}, line cap: ${LINE_CAP.toLocaleString()}`);
  log(`│  top-N per year: ${TOP_N}, drift threshold: overlap < ${DRIFT_THRESHOLD}`);
  log(`╰${'─'.repeat(60)}\n`);

  const parquetPath = await ensureLastfm();
  log('Parsing listens...');
  const { byUser, artistNames } = await loadLastfmParquet(parquetPath, { userCap: USER_CAP * 5 });
  log(`  ${byUser.size} users, ${artistNames.size} unique artists\n`);

  // Find drifters: users with two adjacent years that have sufficient listens
  // AND low overlap between their top-20 artists.
  const drifters = [];
  for (const [userId, yearMap] of byUser) {
    const years = [...yearMap.keys()].sort();
    for (let i = 1; i < years.length; i++) {
      const y1 = years[i - 1], y2 = years[i];
      if (yearMap.get(y1).size < 30 || yearMap.get(y2).size < 30) continue;
      const top1 = new Set(topN(yearMap.get(y1), TOP_N));
      const top2 = new Set(topN(yearMap.get(y2), TOP_N));
      const ov = overlap(top1, top2);
      if (ov < DRIFT_THRESHOLD) {
        drifters.push({ userId, y1, y2, overlap: ov, top1, top2 });
        break;
      }
    }
    if (drifters.length >= USER_CAP) break;
  }
  log(`Found ${drifters.length} drifters.\n`);

  const results = [];
  for (let i = 0; i < drifters.length; i++) {
    const d = drifters[i];
    process.stdout.write(`\r  user ${i + 1}/${drifters.length} (${d.userId} ${d.y1}→${d.y2}, overlap=${d.overlap.toFixed(2)})...`.padEnd(80));

    try {
      // Build items from artist keys
      const makeItem = (key) => ({
        id: 'a' + key,
        title: artistNames.get(key) || key,
        story: artistNames.get(key) || key,
        topics: tokenize(artistNames.get(key) || key).slice(0, 3),
        source: 'lastfm',
      });

      const y1Items = [...d.top1].map(makeItem);
      const y2Items = [...d.top2].map(makeItem);
      // Candidate set: year 2 top-20 (positive if still in y2 set) + y1-only dropouts (negative)
      const y1OnlyItems = y1Items.filter((it) => !d.top2.has(it.id.slice(1)));
      const candidates = [...y2Items, ...y1OnlyItems];
      const labels = candidates.map((c) => (d.top2.has(c.id.slice(1)) ? 1 : 0));
      if (labels.reduce((a, b) => a + b, 0) === 0) continue;

      // Train on year 1
      const marble = await buildMarble({
        withLLM: true, // learn() requires LLM
        withEmbeddings: true,
        marbleOpts: { count: candidates.length },
      });
      try {
        for (const item of y1Items) await marble.react(item, 'up');

        // "Before" scoring — fresh KG, year-1 only
        const before = await marble.select(candidates);
        const scoreMap = new Map();
        for (const s of before) {
          const id = s.story?.id ?? s.id;
          scoreMap.set(id, s.relevance_score ?? s.magic_score ?? 0);
        }
        const beforeScores = candidates.map((c) => scoreMap.get(c.id) ?? 0);
        const beforeSorted = labels
          .map((l, idx) => ({ l, s: beforeScores[idx] }))
          .sort((a, b) => b.s - a.s)
          .map((x) => x.l);
        const beforeNdcg = ndcgAtK(beforeSorted, 10);

        // Simulate some year-2 engagement
        for (const item of y2Items.slice(0, 3)) await marble.react(item, 'up');

        // Trigger clone evolution + inference
        try { await marble.learn(); }
        catch (err) { log(`\n    ! learn() failed: ${err.message}`); }

        const after = await marble.select(candidates);
        const afterMap = new Map();
        for (const s of after) {
          const id = s.story?.id ?? s.id;
          afterMap.set(id, s.relevance_score ?? s.magic_score ?? 0);
        }
        const afterScores = candidates.map((c) => afterMap.get(c.id) ?? 0);
        const afterSorted = labels
          .map((l, idx) => ({ l, s: afterScores[idx] }))
          .sort((a, b) => b.s - a.s)
          .map((x) => x.l);
        const afterNdcg = ndcgAtK(afterSorted, 10);

        // Pure-LLM control: no Marble, just ask the LLM to rank y2 candidates
        // given the year-1 listening history.
        let pureLLMNdcg = null;
        if (WITH_PURE_LLM) {
          const llmScores = await pureLLMRankScores({
            historyItems: y1Items,
            candidates,
          });
          const llmSorted = labels
            .map((l, idx) => ({ l, s: llmScores[idx] ?? 0 }))
            .sort((a, b) => b.s - a.s)
            .map((x) => x.l);
          pureLLMNdcg = ndcgAtK(llmSorted, 10);
        }

        results.push({
          userId: d.userId,
          years: [d.y1, d.y2],
          overlap: d.overlap,
          beforeNdcg,
          afterNdcg,
          delta: afterNdcg - beforeNdcg,
          pureLLMNdcg,
          cloneCount: marble.kg.getActiveClones?.().length ?? 0,
        });
      } finally {
        await disposeMarble(marble);
      }
    } catch (err) {
      log(`\n  ! ${d.userId} errored: ${err.message}`);
    }
  }
  process.stdout.write('\r' + ' '.repeat(80) + '\r');

  const meanBefore = mean(results.map((r) => r.beforeNdcg));
  const meanAfter = mean(results.map((r) => r.afterNdcg));
  const improved = results.filter((r) => r.afterNdcg > r.beforeNdcg).length;
  const improvedPct = results.length ? improved / results.length : 0;

  log(`╭─ Temporal drift results (${results.length} users) ${'─'.repeat(15)}`);
  log(`│  mean nDCG@10 before learn(): ${meanBefore.toFixed(4)}`);
  log(`│  mean nDCG@10 after  learn(): ${meanAfter.toFixed(4)}`);
  log(`│  improved: ${improved}/${results.length} (${(improvedPct * 100).toFixed(1)}%)`);
  if (WITH_PURE_LLM) {
    const meanPure = mean(results.map((r) => r.pureLLMNdcg).filter((x) => x != null));
    log(`│  mean nDCG@10 pure-LLM control: ${meanPure.toFixed(4)}`);
  }
  log(`╰${'─'.repeat(60)}\n`);

  const pass = {
    '≥60% of drifters improve after learn()': improvedPct >= 0.6,
    'Mean nDCG@10 after ≥ 1.10 × before': meanBefore === 0 ? false : meanAfter >= meanBefore * 1.10,
  };
  log('Pass criteria:');
  for (const [k, v] of Object.entries(pass)) log(`  ${v ? '✓' : '✗'} ${k}`);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(process.cwd(), `results/lastfm-${timestamp}.json`);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(
    outPath,
    JSON.stringify(
      {
        dataset: 'Last.fm 1K',
        usersEvaluated: results.length,
        meanBefore,
        meanAfter,
        improvedPct,
        perUser: results,
        passCriteria: pass,
      },
      null,
      2,
    ),
  );
  log(`\nResults written to ${outPath}`);
}

main().catch((err) => {
  console.error('Last.fm benchmark failed:', err);
  process.exit(1);
});
