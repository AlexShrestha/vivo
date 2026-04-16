/**
 * Yelp benchmark — Priority 5.
 *
 * Tests Marble on a spatial/categorical domain. Validates entity_affinity:
 * does it pick up price-range + category preferences without explicit
 * engagement history?
 *
 * Procedure:
 *   1. Load businesses in a target city (default Las Vegas).
 *   2. Build a synthetic user profile from YELP_USER_PREFS env var, default:
 *      { priceRange: 2, categories: ['italian', 'thai'] }
 *      We "react up" to a handful of top-matching businesses, "react down"
 *      to mismatches, as the cold-start seed.
 *   3. Rank 50 random businesses in the city with Marble.
 *   4. Compare against two baselines:
 *        star_rating — highest stars first
 *        distance    — no geodata in the open dataset, so we use reviewCount
 *                      as a "popularity/visibility" proxy
 *
 * Pass criteria:
 *   - Marble's top 10 have higher mean (category-match × price-match) than star_rating baseline
 *   - Marble's top 10 avg stars are within 0.5 of star_rating baseline (not pathologically worse)
 *
 * Usage:
 *   YELP_DATASET_DIR=/path/to/yelp node harness/run-yelp-benchmark.js
 *   YELP_CITY='Toronto' YELP_USER_PREFS='{"priceRange":3,"categories":["sushi","ramen"]}' \
 *     node harness/run-yelp-benchmark.js
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { loadYelpCity } from '../datasets/yelp-loader.js';
import { buildMarble, disposeMarble } from './marble-factory.js';
import { mean } from './metrics.js';

const CITY = process.env.YELP_CITY || 'Las Vegas';
const USER_PREFS = JSON.parse(
  process.env.YELP_USER_PREFS || '{"priceRange":2,"categories":["italian","thai"]}',
);
const SAMPLE_SIZE = Number(process.env.YELP_SAMPLE_SIZE || 50);

function log(msg) { console.log(msg); }

function makeRng(seed = 98765) {
  let s = seed >>> 0;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function priceMatch(biz, targetRange) {
  if (biz.priceRange == null) return 0;
  const diff = Math.abs(biz.priceRange - targetRange);
  return Math.max(0, 1 - diff * 0.33);
}

function categoryMatch(biz, targetCats) {
  const bizCats = new Set(biz.topics || []);
  let hit = 0;
  for (const c of targetCats) {
    if (bizCats.has(c.toLowerCase())) hit++;
  }
  return targetCats.length === 0 ? 0 : hit / targetCats.length;
}

function preferenceScore(biz, prefs) {
  return 0.5 * priceMatch(biz, prefs.priceRange) + 0.5 * categoryMatch(biz, prefs.categories);
}

async function main() {
  log(`\n╭─ Yelp benchmark ${'─'.repeat(50)}`);
  log(`│  city: ${CITY}`);
  log(`│  user prefs: ${JSON.stringify(USER_PREFS)}`);
  log(`│  sample: ${SAMPLE_SIZE} businesses`);
  log(`╰${'─'.repeat(60)}\n`);

  const { businesses } = await loadYelpCity(CITY);
  const bizList = [...businesses.values()];
  if (bizList.length < SAMPLE_SIZE + 10) {
    console.error(`Not enough businesses (${bizList.length}) in ${CITY}. Try another city.`);
    process.exit(1);
  }

  const rng = makeRng(98765);

  // Cold-start seed: react up to a few businesses with high pref match, down to a few with low match
  const withScores = bizList.map((b) => ({ biz: b, score: preferenceScore(b, USER_PREFS) }));
  withScores.sort((a, b) => b.score - a.score);
  const seedUp = withScores.slice(0, 5).map((x) => x.biz);
  const seedDown = withScores.slice(-5).map((x) => x.biz);

  // Rank a random sample (excluding seeds)
  const seedIds = new Set([...seedUp, ...seedDown].map((b) => b.id));
  const pool = bizList.filter((b) => !seedIds.has(b.id));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const sample = pool.slice(0, SAMPLE_SIZE);

  const marble = await buildMarble({
    withLLM: false,
    withEmbeddings: true,
    marbleOpts: { count: sample.length },
  });

  try {
    log('Seeding KG with cold-start reactions...');
    for (const b of seedUp) await marble.react(b, 'up');
    for (const b of seedDown) await marble.react(b, 'down');

    log('Ranking sample with Marble...');
    const selected = await marble.select(sample);

    // Rank order for Marble, stars, reviewCount
    const byMarble = selected.map((s) => s.story ?? s);
    const byStars = [...sample].sort((a, b) => b.stars - a.stars);
    const byReviews = [...sample].sort((a, b) => b.reviewCount - a.reviewCount);

    const topK = 10;
    function summarize(ordered, label) {
      const top = ordered.slice(0, topK);
      return {
        label,
        meanPrefScore: mean(top.map((b) => preferenceScore(b, USER_PREFS))),
        meanPriceMatch: mean(top.map((b) => priceMatch(b, USER_PREFS.priceRange))),
        meanCatMatch: mean(top.map((b) => categoryMatch(b, USER_PREFS.categories))),
        meanStars: mean(top.map((b) => b.stars)),
      };
    }
    const marbleSummary = summarize(byMarble, 'marble');
    const starsSummary = summarize(byStars, 'stars');
    const reviewsSummary = summarize(byReviews, 'reviewCount');

    log(`\n╭─ Top-${topK} summary (per ranker) ${'─'.repeat(25)}`);
    for (const s of [marbleSummary, starsSummary, reviewsSummary]) {
      log(`│  ${s.label.padEnd(12)} prefScore=${s.meanPrefScore.toFixed(3)}  priceMatch=${s.meanPriceMatch.toFixed(3)}  catMatch=${s.meanCatMatch.toFixed(3)}  avgStars=${s.meanStars.toFixed(2)}`);
    }
    log(`╰${'─'.repeat(60)}\n`);

    const pass = {
      'Marble top-10 prefScore > stars-baseline': marbleSummary.meanPrefScore > starsSummary.meanPrefScore,
      'Marble top-10 catMatch > stars-baseline': marbleSummary.meanCatMatch > starsSummary.meanCatMatch,
      'Marble top-10 avgStars within 0.5 of stars-baseline': Math.abs(marbleSummary.meanStars - starsSummary.meanStars) <= 0.5,
    };
    log('Pass criteria:');
    for (const [k, v] of Object.entries(pass)) log(`  ${v ? '✓' : '✗'} ${k}`);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = path.resolve(process.cwd(), `results/yelp-${timestamp}.json`);
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(
      outPath,
      JSON.stringify(
        {
          dataset: 'Yelp Open Dataset',
          city: CITY,
          userPrefs: USER_PREFS,
          topK,
          summaries: [marbleSummary, starsSummary, reviewsSummary],
          passCriteria: pass,
          marbleTopK: byMarble.slice(0, topK).map((b) => ({ id: b.id, title: b.title, stars: b.stars, priceRange: b.priceRange, topics: b.topics })),
        },
        null,
        2,
      ),
    );
    log(`\nResults written to ${outPath}`);
  } finally {
    await disposeMarble(marble);
  }
}

main().catch((err) => {
  console.error('Yelp benchmark failed:', err);
  if (err.message?.includes('YELP_DATASET_DIR')) {
    console.error('\nTo run Yelp:');
    console.error('  1. Register and download at https://business.yelp.com/data/resources/open-dataset/');
    console.error('  2. Extract the tgz (it contains yelp_academic_dataset_*.json files)');
    console.error('  3. Set YELP_DATASET_DIR=/path/to/extracted/dir in .env');
  }
  process.exit(1);
});
