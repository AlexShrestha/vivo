#!/usr/bin/env node
/**
 * run-vivo-e2e.mjs — End-to-end Vivo pipeline using new API spec
 *
 * Flow:
 *   1. Build dynamic source list from Marble KG
 *   2. Gather news/Reddit/RSS signals
 *   3. Score + select via Marble (investigative committee)
 *   4. POST selected stories to Vivo API (/add-story)
 *   5. Poll /check-story until ready_to_publish
 *   6. Notify Vivo group on Telegram
 *
 * Usage:
 *   node run-vivo-e2e.mjs             # full run
 *   node run-vivo-e2e.mjs --dry-run   # gather + score, don't post to API
 *   node run-vivo-e2e.mjs --count 5   # post 5 stories (default: 10)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, '..');

const isDryRun = process.argv.includes('--dry-run');
const countArg = process.argv.indexOf('--count');
const STORY_COUNT = countArg > -1 ? parseInt(process.argv[countArg + 1]) : 10;

// ── Config ───────────────────────────────────────────────────────────────

const MARBLE_KG_PATH = path.resolve(__dirname, '../../../../repos/marble/data/kg/alex.json');
const VIVO_API_URL = process.env.VIVO_API_URL || 'http://193.153.1.210:13451';
const VIVO_API_KEY = process.env.VIVO_API_KEY;
const VIVO_FACTORY_ID = process.env.VIVO_FACTORY_ID;
const VIVO_AUDIENCE_ID = process.env.VIVO_AUDIENCE_ID;
const VIVO_INSTANCE_ID = process.env.VIVO_INSTANCE_ID;
const TELEGRAM_BOT_TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const VIVO_GROUP_ID = '-5140692522';

// ── Imports ──────────────────────────────────────────────────────────────

import { buildSourcesFromKGFile } from './kg-source-selector.mjs';
import { selectStoriesWithMarble } from './marble-editorial.mjs';
import SourcesManager from '../adapters/sources/index.js';

// ── Telegram helper ──────────────────────────────────────────────────────

async function tgSend(text, parseMode = '') {
  try {
    const params = new URLSearchParams({ chat_id: VIVO_GROUP_ID, text });
    if (parseMode) params.set('parse_mode', parseMode);
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage?${params}`);
    const data = await res.json();
    if (!data.ok) console.warn('Telegram send failed:', data.description);
  } catch (err) {
    console.warn('Telegram error:', err.message);
  }
}

// ── News Gathering ───────────────────────────────────────────────────────

function isStaleOrFuture(publishedAt) {
  if (!publishedAt) return false;
  const ageHours = (Date.now() - new Date(publishedAt)) / 3600000;
  return ageHours > 168 || ageHours < 0; // older than 7 days or future
}

async function gatherSignals(sources) {
  const sm = new SourcesManager({ newsapi: { apiKey: process.env.NEWSAPI_KEY } });
  const signals = [];

  console.log(`  Fetching HackerNews...`);
  try {
    const hn = await sm.fetchFromSource('hn', { maxItems: 15 });
    for (const s of hn?.items || []) {
      if (!isStaleOrFuture(s.publishedAt)) {
        signals.push({ title: s.title, url: s.link, source: 'hackernews', score: s.metadata?.score || 0 });
      }
    }
  } catch (e) { console.warn('  HN failed:', e.message); }

  console.log(`  Fetching Reddit (${sources.subreddits.slice(0, 5).join(', ')}...)...`);
  try {
    const reddit = await sm.fetchFromSource('reddit_trending', {
      subreddits: sources.subreddits,
      maxTrends: 20,
    });
    for (const p of reddit?.trends || []) {
      signals.push({
        title: p.title,
        url: p.url,
        source: `reddit:${p.subreddit || 'reddit'}`,
        score: p.upvotes || 0,
        metadata: { subreddit: p.subreddit, comments: p.comments },
      });
    }
  } catch (e) { console.warn('  Reddit failed:', e.message); }

  console.log(`  Fetching RSS (${sources.rssFeeds.length} feeds)...`);
  try {
    const rss = await sm.fetchFromSource('rss', { feeds: sources.rssFeeds, maxItems: 15 });
    for (const fr of rss?.results || []) {
      for (const a of fr?.items || []) {
        if (!isStaleOrFuture(a.publishedAt)) {
          signals.push({ title: a.title, url: a.link, source: 'rss', score: 70 });
        }
      }
    }
  } catch (e) { console.warn('  RSS failed:', e.message); }

  console.log(`  Fetching ProductHunt...`);
  try {
    const ph = await sm.fetchFromSource('producthunt', { maxItems: 5 });
    for (const p of ph?.items || []) {
      signals.push({ title: p.title, url: p.link, source: 'producthunt', score: p.metadata?.upvotes || 0, story_type: 'product' });
    }
  } catch (e) { console.warn('  PH failed:', e.message); }

  console.log(`  Gathered ${signals.length} raw signals`);
  return signals;
}

// ── Convert signals to Marble-ready insights ─────────────────────────────

function signalsToInsights(signals) {
  return signals.map(s => ({
    headline: s.title,
    insight: s.title,
    summary: s.title,
    source_url: s.url,
    source_type: s.source,
    published_at: s.published_at || new Date().toISOString(),
    credibility_score: 65,
    story_type: s.story_type || 'news',
    topics: [],
    metadata: s.metadata || {},
  }));
}

// ── Vivo API ─────────────────────────────────────────────────────────────

async function postStory(story) {
  if (!VIVO_API_KEY) throw new Error('VIVO_API_KEY not set');
  if (!VIVO_FACTORY_ID || !VIVO_AUDIENCE_ID || !VIVO_INSTANCE_ID) {
    throw new Error('VIVO_FACTORY_ID / VIVO_AUDIENCE_ID / VIVO_INSTANCE_ID not set');
  }

  const res = await fetch(`${VIVO_API_URL}/add-story`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': VIVO_API_KEY, 'x-actor-id': 'charlie' },
    body: JSON.stringify({
      factory_id: VIVO_FACTORY_ID,
      audience_id: VIVO_AUDIENCE_ID,
      instance_id: VIVO_INSTANCE_ID,
      title: story.headline,
      story_text: story.insight || story.headline,
      summary: story.summary || '',
      primary_source_url: story.source_url || null,
      source_kind: 'kg_selected',
      metadata: {
        marble_score: story.magic_score,
        selection_reason: story.selection_reason,
        topics: story.topics,
        source_type: story.source_type,
      },
    }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`/add-story ${res.status}: ${t.slice(0, 150)}`);
  }
  return res.json();
}

async function pollStory(storyId, timeoutMs = 600000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${VIVO_API_URL}/check-story/${storyId}`, {
      headers: { 'x-api-key': VIVO_API_KEY },
    });
    const data = await res.json();
    if (data.status === 'ready_to_publish' || data.status === 'published') return data;
    if (data.status === 'error') throw new Error(`Story ${storyId} errored in pipeline`);
    await new Promise(r => setTimeout(r, 15000));
  }
  throw new Error(`Story ${storyId} timed out`);
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main() {
  console.log('=== Vivo E2E Pipeline ===');
  const startTime = Date.now();

  // 1. Build dynamic source list from KG
  console.log('\n[1/5] Building KG-driven source list...');
  const sources = buildSourcesFromKGFile(MARBLE_KG_PATH);
  console.log(`  Subreddits: ${sources.subreddits.join(', ')}`);
  console.log(`  RSS feeds: ${sources.rssFeeds.length} feeds`);

  // 2. Gather signals
  console.log('\n[2/5] Gathering signals...');
  const rawSignals = await gatherSignals(sources);

  if (rawSignals.length === 0) {
    console.error('No signals gathered — aborting');
    process.exit(1);
  }

  // 3. Score with Marble
  console.log('\n[3/5] Scoring with Marble...');
  const insights = signalsToInsights(rawSignals);
  let selected;
  try {
    const result = await selectStoriesWithMarble(insights, 'alex');
    selected = result.selected.slice(0, STORY_COUNT);
    console.log(`  Selected ${selected.length} stories (from ${insights.length} candidates)`);
  } catch (err) {
    console.warn(`  Marble scoring failed (${err.message}) — using top ${STORY_COUNT} by position`);
    selected = insights.slice(0, STORY_COUNT);
  }

  // Save selection for debugging
  const selectionPath = path.join(__dirname, 'data', `vivo-e2e-selection-${new Date().toISOString().slice(0, 10)}.json`);
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  fs.writeFileSync(selectionPath, JSON.stringify({ selected, generated_at: new Date().toISOString() }, null, 2));
  console.log(`  Saved to ${selectionPath}`);

  if (isDryRun) {
    console.log('\n-- DRY RUN: skipping API posts --');
    console.log('Selected stories:');
    selected.forEach((s, i) => console.log(`  ${i + 1}. ${s.headline}`));
    return;
  }

  // 4. Post to Vivo API
  console.log('\n[4/5] Posting stories to Vivo API...');

  if (!VIVO_API_KEY) {
    console.error('VIVO_API_KEY not set. Set it and re-run.');
    console.log('\nSelected stories (not posted):');
    selected.forEach((s, i) => console.log(`  ${i + 1}. ${s.headline}`));
    return;
  }

  const postedStories = [];
  for (const story of selected) {
    try {
      const created = await postStory(story);
      postedStories.push({ id: created.id, title: created.title, status: 'created' });
      console.log(`  ✓ ${created.title.slice(0, 60)} [${created.id}]`);
    } catch (err) {
      console.error(`  ✗ ${story.headline?.slice(0, 50)}: ${err.message}`);
    }
  }

  console.log(`\n  Posted ${postedStories.length}/${selected.length} stories`);

  // Notify Vivo group
  await tgSend(`Vivo pipeline: ${postedStories.length} stories posted, processing...`);

  // 5. Poll for completion (just the first story as a pipeline health check)
  if (postedStories.length > 0) {
    console.log('\n[5/5] Polling first story for pipeline health...');
    try {
      const first = postedStories[0];
      const result = await pollStory(first.id, 120000); // 2 min timeout for health check
      console.log(`  Story "${first.title.slice(0, 50)}" status: ${result.status}`);
      await tgSend(`Story ready: "${first.title.slice(0, 50)}" — ${result.status}`);
    } catch (err) {
      console.warn(`  Poll timed out or errored: ${err.message}`);
      console.log('  (Stories are still processing in background)');
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n=== Done in ${elapsed}s ===`);
}

main().catch(err => {
  console.error('Pipeline failed:', err);
  process.exit(1);
});
