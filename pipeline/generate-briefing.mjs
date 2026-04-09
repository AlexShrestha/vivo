/**
 * generate-briefing.mjs — Local briefing pipeline (replaces n8n dependency)
 *
 * Reads last-context.json, runs GPT-4o for insights → editorial → script,
 * saves daily insights, and sends the text briefing to Alex via Telegram.
 *
 * Usage:
 *   node generate-briefing.mjs              # full run: gather + generate + send
 *   node generate-briefing.mjs --skip-gather # use existing last-context.json
 *   node generate-briefing.mjs --dry-run     # generate but don't send to Telegram
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aiCall } from '../ai-fallback.js';

// GUARDRAIL: Kill this process after 10 minutes max to prevent zombie processes
const PROCESS_TIMEOUT_MS = 10 * 60 * 1000;
setTimeout(() => {
  console.error('GUARDRAIL: generate-briefing.mjs exceeded 10 minute timeout — exiting to prevent orphan process');
  process.exit(1);
}, PROCESS_TIMEOUT_MS).unref();
import { execSync, spawn } from 'node:child_process';
import sqlite3 from 'sqlite3';
import { evolutionaryStoryRanking, processFeedbackToEvolution } from './marblism-evolution-briefing.mjs';
import { Marblism } from '/Users/aleksandrshrestha/repos/prism/core/index.js';
import { simulateKGReactions } from './simulate-kg-reactions.mjs';
import { MarbleVivo } from '../core/marble-vivo.js';
import { getSharedSessionProcessor } from '../core/shared-session-processor.js';

// Load VIVO configuration for source mix settings
const WORKSPACE = '/Users/aleksandrshrestha/.openclaw/workspace';
const VIVO_CONFIG_PATH = path.join(WORKSPACE, 'configs', 'vivo.json');
const vivoConfig = JSON.parse(fs.readFileSync(VIVO_CONFIG_PATH, 'utf8'));

// Detect user profile from KG insights
function detectUserProfileFromKG(kgData) {
  if (!kgData?.profile_context) return null;

  const { interests_ranked = [], feedback_by_category = {} } = kgData.profile_context;

  // Score each profile based on interests and feedback patterns
  const profileScores = {
    tech_focused: 0,
    local_heavy: 0,
    product_hunter: 0
  };

  // Analyze interests (weight: 0.6)
  interests_ranked.slice(0, 10).forEach((interest, idx) => {
    const score = (10 - idx) / 10; // decay score for lower ranked interests
    const term = interest.topic?.toLowerCase() || '';

    // Tech-focused indicators
    if (term.match(/tech|software|programming|ai|machine learning|startup|developer|engineering|code|api|web development/)) {
      profileScores.tech_focused += score * 0.6;
    }

    // Local-heavy indicators
    if (term.match(/local|community|events|networking|meetup|conference|city|location|travel|restaurant|venue/)) {
      profileScores.local_heavy += score * 0.6;
    }

    // Product-hunter indicators
    if (term.match(/product|tool|app|service|saas|platform|launch|review|shopping|marketplace|business/)) {
      profileScores.product_hunter += score * 0.6;
    }
  });

  // Analyze feedback patterns (weight: 0.4)
  const newsWeight = feedback_by_category.news || 0;
  const eventWeight = feedback_by_category.local_event || 0;
  const productWeight = feedback_by_category.product || 0;

  profileScores.tech_focused += newsWeight * 0.4; // tech people like news
  profileScores.local_heavy += eventWeight * 0.4; // local people like events
  profileScores.product_hunter += productWeight * 0.4; // product hunters like products

  // Select highest scoring profile (minimum threshold: 0.3)
  const maxScore = Math.max(...Object.values(profileScores));
  if (maxScore < 0.3) return null;

  return Object.entries(profileScores)
    .find(([_, score]) => score === maxScore)?.[0] || null;
}

// Get source mix based on user profile or default
function getSourceMix(userProfile = null) {
  const defaultMix = vivoConfig.source_mix?.default || { news: 5, local_event: 3, product: 2 };

  if (userProfile && vivoConfig.source_mix?.user_profiles?.[userProfile]) {
    return vivoConfig.source_mix.user_profiles[userProfile];
  }

  return defaultMix;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const INSIGHTS_DIR = path.join(DATA_DIR, 'daily-insights');
const DB_PATH = path.join(__dirname, '..', 'data', 'jarvis.sqlite3');

const TELEGRAM_BOT_TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const ALEX_CHAT_ID = '968522464';
const VIVO_GROUP_ID = '-5140692522';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// GPU server config — loaded from gpu-server.json, env override available
const GPU_CONFIG_PATH = path.join(__dirname, 'data', 'gpu-server.json');
const GPU_CONFIG = JSON.parse(fs.readFileSync(GPU_CONFIG_PATH, 'utf8'));
const GPU_API_URL = process.env.GPU_API_URL || GPU_CONFIG.server_url;
const GPU_API_KEY = process.env.GPU_API_KEY || GPU_CONFIG.gpu_api_key;
const VOICE_SAMPLE_PATH = path.join(__dirname, '..', '..', 'voice.wav');
const FACE_IMAGE_PATH = path.join(__dirname, '..', '..', 'vivo-face.jpg');

// File cache for voice/face samples
const fileCache = {
  voice: null,
  face_image: null,
  loadedAt: null,
};

function loadFilesCache() {
  if (fileCache.voice && fileCache.face_image) {
    return { voice: fileCache.voice, face_image: fileCache.face_image };
  }

  if (!fs.existsSync(VOICE_SAMPLE_PATH) || !fs.existsSync(FACE_IMAGE_PATH)) {
    return null;
  }

  console.log('  Caching voice/face files...');
  fileCache.voice = fs.readFileSync(VOICE_SAMPLE_PATH);
  fileCache.face_image = fs.readFileSync(FACE_IMAGE_PATH);
  fileCache.loadedAt = Date.now();
  return { voice: fileCache.voice, face_image: fileCache.face_image };
}

// ── Helpers ──────────────────────────────────────────────────────────────

async function callLLM(systemPrompt, userContent, maxTokens = 2000) {
  return await aiCall({ system: systemPrompt, prompt: userContent, maxTokens });
}

function parseJSON(text) {
  try {
    const m = text.match(/[\[{][\s\S]*[\]}]/);
    if (m) return JSON.parse(m[0]);
  } catch {}
  return null;
}

async function sendTelegram(text) {
  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  for (const chat_id of targets) {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id,
        text,
        parse_mode: 'Markdown',
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`Telegram: ${JSON.stringify(data)}`);
  }
}

// ── Pipeline Steps ───────────────────────────────────────────────────────

function isValidUrl(url) {
  try {
    new URL(url);
    return url.startsWith('http://') || url.startsWith('https://');
  } catch {
    return false;
  }
}

async function checkGPUServerHealth() {
  /**
   * Verify GPU server is reachable before attempting video generation.
   * Returns { healthy: bool, reason: string }
   */
  if (!GPU_API_URL) {
    return { healthy: false, reason: 'GPU_API_URL not configured' };
  }

  try {
    const healthRes = await fetch(`${GPU_API_URL}/health`, {
      headers: { 'x-api-key': GPU_API_KEY },
      signal: AbortSignal.timeout(5000),
    });

    if (!healthRes.ok) {
      return { healthy: false, reason: `Health check failed: ${healthRes.status}` };
    }

    const healthData = await healthRes.json();
    return {
      healthy: true,
      reason: `GPU server online: ${healthData.status || 'ok'}`,
      data: healthData
    };
  } catch (err) {
    return {
      healthy: false,
      reason: `GPU server unreachable: ${err.message}`
    };
  }
}

async function step1_extractInsights(context) {
  console.log('  Step 1: Extracting insights (Claude - with URL validation)...');

  // Extract and highlight news signals to make them prominent in the prompt
  const newsSignals = context.sections?.news?.signals || [];
  const newsContext = newsSignals.length > 0
    ? `\n\n=== EXTERNAL NEWS SOURCES (use these!) ===\n${JSON.stringify(newsSignals, null, 2)}\n===\n`
    : '';

  const raw = newsContext + JSON.stringify(context).slice(0, 80000);

  const result = await callLLM(
    `You are an insight extraction engine for VIVO — a hyper-personalized daily briefing that acts like a personal news channel for one person.

VIVO is NOT a task manager. It does NOT tell the person what to do. It tells them what happened in the world that THEY would care about. Think: "your personal CNN" not "your daily standup."

CRITICAL RULES — NEVER VIOLATE THESE:
1. ONLY extract insights from the NEWS SOURCES PROVIDED in the context below (Hacker News, ProductHunt, etc.)
2. NEVER fabricate, synthesize, or invent insights not explicitly in the source data
3. EVERY insight MUST have a source_url pointing to the original article/story
4. If a story lacks a source_url, REJECT IT completely
5. Verify URLs are valid (start with http:// or https://)
6. Do NOT claim sources ("TechCrunch reported", "Bloomberg says") unless that source appears in the data

Given raw context about a person, extract 8-12 VERIFIED insights from the provided news sources.

The person lives in Barcelona, Spain. They run AI/ecommerce businesses (AhaRoll, Prism, VIVO). They value actionable, timely information.

Return JSON array: [{"insight":"...", "source":"hackernews|producthunt|...", "source_url":"https://...", "relevance":"...", "category":"market|tech|local_event|health|culture|opportunity|product_rec|activity", "source_credibility":85, "headline":"short punchy title"}]

MUST INCLUDE THIS MIX (aim for diversity):
- 4-5 News/launches in their space (AI, Shopify, ecommerce, personalization, video generation)
- 1-2 LOCAL to Barcelona: events, exhibitions, meetups, restaurants, seasonal activities happening THIS WEEK that they could actually go do. Think: "there's a Web3 meetup tonight at Betahaus" or "Mercat de Sant Antoni has spring market this weekend"
- 1-2 PRODUCTS worth buying: tools, gadgets, software, services relevant to a founder running AI/ecommerce businesses. Something they'd actually purchase. Include price if available.
- 1-2 Health/wellness, running, or personal growth
- 1 Wildcard: something surprising, delightful, or perspective-shifting

PRIORITIZE:
- Timeliness (happening today/this week > general news)
- Actionability (can they DO something with this?)
- Specificity (concrete > vague)

HARD REJECT (never include these):
- Task status updates ("X emails sent", "Y campaign running")
- Action items or to-dos ("you should do X", "follow up on Y")
- Internal system status ("pipeline working", "bot updated")
- Things the person already knows about their own projects
- Generic productivity advice
- ANYTHING without a verifiable source_url`,
    raw,
  );

  const insights = parseJSON(result) || [{ insight: result, source: 'raw', relevance: 'unparsed', category: 'unknown', source_url: null }];

  // VALIDATION: Reject any insight without a valid source_url
  const validated = insights.filter(i => {
    if (!i.source_url || !isValidUrl(i.source_url)) {
      console.log(`  ⚠ Rejecting insight with invalid/missing URL: "${i.insight?.slice(0, 60)}..."`);
      return false;
    }
    return true;
  });

  if (validated.length === 0) {
    console.log('  ⚠ No insights with valid source_urls. Falling back to raw news signals.');
    const news = context.sections?.news?.signals || [];
    return news.map(s => ({
      insight: `${s.title}${s.url ? ` (Score: ${s.score})` : ''}`,
      source: s.source,
      source_url: s.url,
      relevance: 'high',
      category: 'tech',
      credibility: s.credibility || 70,
      published_at: s.published_at
    })).slice(0, 6);
  }

  return validated;
}

async function loadImplicitEngagementScores() {
  /**
   * Load implicit engagement scores from KG if available.
   * Returns map: story_category → engagement_score (0-1)
   * If KG data unavailable, returns empty map (graceful degradation)
   */
  try {
    const kgPath = path.join(__dirname, 'data', 'kg.json');
    if (!fs.existsSync(kgPath)) return {};
    const kg = JSON.parse(fs.readFileSync(kgPath, 'utf8'));
    const engagementMap = {};
    // Scan for implicit_signals in vivo_feedback by category
    if (kg.vivo_feedback) {
      Object.entries(kg.vivo_feedback).forEach(([date, feedback]) => {
        if (feedback && typeof feedback === 'object') {
          Object.entries(feedback).forEach(([key, story]) => {
            if (story?.implicit_signals?.engagement_score) {
              // Aggregate by category if available
              if (story.category) {
                engagementMap[story.category] = Math.max(
                  engagementMap[story.category] || 0,
                  story.implicit_signals.engagement_score
                );
              }
            }
          });
        }
      });
    }
    if (Object.keys(engagementMap).length > 0) {
      console.log('  ✓ Loaded implicit engagement scores for', Object.keys(engagementMap).length, 'categories');
    }
    return engagementMap;
  } catch (err) {
    // Graceful: KG not available or parse error
    return {};
  }
}

function computeHybridScore(insight, engagementMap, categoryDefaultScore = 0.5) {
  /**
   * Hybrid ranking: (0.4 * engagement) + (0.3 * relevance) + (0.3 * recency)
   * Engagement: from implicit signals (0-1) or default baseline
   * Relevance: from source_credibility (0-100 → 0-1)
   * Recency: based on published_at age (0-1, newer = higher)
   */
  const engagement = (engagementMap[insight.category] ?? categoryDefaultScore) || 0.5;
  const relevance = (insight.source_credibility || 70) / 100;

  // Recency: compute age in hours, then decay (0 hours = 1.0, 168 hours (7 days) = 0.3)
  let recency = 0.7;
  if (insight.published_at) {
    const now = new Date();
    const pubDate = new Date(insight.published_at);
    const hoursOld = (now - pubDate) / (1000 * 60 * 60);
    // Exponential decay: max freshness 1.0 at 0h, decays to ~0.3 at 7 days
    recency = Math.max(0.3, Math.exp(-hoursOld / 48));
  }

  const score = (0.4 * engagement) + (0.3 * relevance) + (0.3 * recency);
  return { score, engagement, relevance, recency };
}

async function step2_editorialDecision(insights, skipMarble = false, context = null) {
  const modeLabel = skipMarble ? 'credibility-based' : 'Marble';
  console.log(`  Step 2: Editorial selection (${modeLabel} curation)...`);

  // Detect user profile from KG insights once at the beginning
  const detectedProfile = detectUserProfileFromKG(context?.sections?.kg_profile?.profile_context);
  if (detectedProfile) {
    console.log(`  🎯 Detected user profile: ${detectedProfile}`);
  }

  // Pre-filter: only include insights with source_urls and check for stale dates
  const validInsights = insights.filter(i => {
    if (!i.source_url) return false;
    // Reject if published_at exists and is stale (older than 7 days)
    if (i.published_at) {
      const now = new Date();
      const publishDate = new Date(i.published_at);
      const ageHours = (now - publishDate) / (1000 * 60 * 60);
      const daysOld = ageHours / 24;
      if (daysOld > 7) {
        console.log(`  ⚠ Filtering stale story (${daysOld.toFixed(1)} days old): "${i.insight?.slice(0, 60)}..."`);
        return false;
      }
    }
    return true;
  });

  if (validInsights.length === 0) {
    console.log('  ⚠ No valid insights with source_urls for editorial decision');
    console.log('  💡 Falling back to generic story selection with original insights');

    // FALLBACK: If all insights failed validation, use original insights as-is
    // This ensures we always have SOMETHING to work with
    if (insights.length > 0) {
      const fallbackStories = insights
        .filter(i => (i.source_credibility || 70) >= 40)  // Lower threshold for fallback
        .slice(0, 10)
        .map((i, idx) => ({
          ...i,
          priority: idx + 1,
          why_selected: 'Selected by generic fallback (no valid insights)',
          fallback_mode: true
        }));

      console.log(`  ✓ Fallback: Using ${fallbackStories.length} stories from original insights`);
      return { selected: fallbackStories, rejected: [] };
    }

    // HARD FAILURE: No insights at all
    console.error('  ❌ CRITICAL: No insights available at all. Pipeline cannot proceed.');
    return { selected: [], rejected: insights, error: 'no_insights_available' };
  }

  try {
    // Skip Marble if requested (fallback to credibility-based ranking)
    if (skipMarble) {
      throw new Error('--skip-marble flag: using fallback credibility-based ranking');
    }

    // Initialize MarbleVivo for Alex with session adaptation
    const sessionProcessor = getSharedSessionProcessor();
    const marble = new MarbleVivo('alex', { sessionProcessor });
    await marble.init();

    // Transform insights to MarbleVivo Story format
    const stories = validInsights.map((insight, index) => {
      // Extract topics from insight content
      const topics = extractTopics(insight.insight, insight.category);

      return {
        id: insight.source_url + '_' + index,
        title: insight.headline || extractTitle(insight.insight),
        summary: insight.insight,
        source: extractSourceName(insight.source_url),
        url: insight.source_url,
        topics,
        published_at: insight.published_at ? insight.published_at : new Date().toISOString(),
        // Keep original insight data for compatibility
        _original_insight: insight
      };
    });

    // Build context for personalization
    const context = {
      active_projects: ['VIVO', 'AhaRoll', 'Prism', 'Superstate'],
      mood_signal: 'building momentum',
      location: 'Barcelona, Spain'
    };

    console.log(`  🧠 Marble processing ${stories.length} stories with category-specific scoring...`);

    // Categorize stories first
    const categorizeStory = (story) => {
      const text = (story.title || story.summary || '').toLowerCase();
      const source = (story.source || '').toLowerCase();
      if (/hackernews|techcrunch|theverge|newsapi|rss|news|tech|ai|crypto|startup|business|launch|funding/i.test(text + source)) return 'news';
      if (/event|meetup|workshop|exhibition|conference|festival|concert|show|activity|barcelona|madrid|spain|this week|tonight|saturday|sunday/i.test(text)) return 'local_event';
      if (/producthunt|product|tool|gadget|service|app|software|device|buy|price|offer|discount/i.test(text + source)) return 'product';
      return 'news';
    };

    // Split stories by category for category-specific scoring
    const categoryBuckets = { news: [], local_event: [], product: [] };
    stories.forEach(story => {
      const cat = categorizeStory(story);
      if (categoryBuckets[cat]) categoryBuckets[cat].push(story);
    });

    // Score each category separately with category-specific weights
    const scoreStoriesByCategory = async (bucket, categoryType) => {
      if (bucket.length === 0) return [];

      const scored = await Promise.all(
        bucket.map(async (story) => {
          try {
            const scoredArray = await marble.select([story], context);
            return scoredArray[0] || { story, magic_score: 0 };
          } catch (e) {
            console.log(`  ⚠ Swarm scoring failed gracefully for story, using default score`);
            return { story, magic_score: 0 };
          }
        })
      );

      // Apply category-specific weighting to Marble scores
      return scored.map(item => {
        let categoryBoost = 1;

        if (categoryType === 'local_event') {
          // Local events: boost temporal relevance and interest match
          categoryBoost = (item.temporal_relevance || 0.5) * 0.5 + (item.interest_match || 0.5) * 0.5;
        } else if (categoryType === 'product') {
          // Products: boost actionability and interest match
          categoryBoost = (item.actionability || 0.5) * 0.5 + (item.interest_match || 0.5) * 0.5;
        } else {
          // News: default weights (relevance + timeliness)
          categoryBoost = (item.interest_match || 0.5) * 0.4 + (item.temporal_relevance || 0.5) * 0.4 + (item.novelty || 0.5) * 0.2;
        }

        return {
          ...item,
          category_type: categoryType,
          category_adjusted_score: item.magic_score * categoryBoost
        };
      }).sort((a, b) => (b.category_adjusted_score || 0) - (a.category_adjusted_score || 0));
    };

    // Score all categories in parallel
    const [newsScored, localScored, productScored] = await Promise.all([
      scoreStoriesByCategory(categoryBuckets.news, 'news'),
      scoreStoriesByCategory(categoryBuckets.local_event, 'local_event'),
      scoreStoriesByCategory(categoryBuckets.product, 'product')
    ]);

    // Select configurable story mix using detected profile
    const targetMix = getSourceMix(detectedProfile);
    if (detectedProfile) {
      console.log(`  🎯 Using profile: ${detectedProfile} (mix: ${targetMix.news} news, ${targetMix.local_event} events, ${targetMix.product} products)`);
    }
    const totalStories = targetMix.news + targetMix.local_event + targetMix.product;

    const localPick = localScored.slice(0, targetMix.local_event);
    const productPick = productScored.slice(0, targetMix.product);
    const newsSlots = totalStories - localPick.length - productPick.length;
    const selectedStories = [
      ...newsScored.slice(0, newsSlots),
      ...localPick,
      ...productPick
    ];

    // Force fallback if no valid scores (Marble failures)
    const allScoresZero = selectedStories.length === 0 || selectedStories.every(s => (s.magic_score || 0) === 0);

    // Fallback if Marble returns no results (cold start or empty KG)
    if (!selectedStories || selectedStories.length === 0 || allScoresZero) {
      console.log('  ⚠ Marble returned no results (cold start?), falling back to credibility-based ranking...');
      const fallbackStories = validInsights
        .filter(i => (i.source_credibility || 70) >= 50)
        .slice(0, 10)
        .map((i, idx) => ({ ...i, priority: idx + 1, why_selected: 'Selected by credibility score' }));

      // Apply category-based mix to fallback stories too
      const categorizeStory = (story) => {
        const explicitCat = (story.category || '').toLowerCase();
        if (/local_event|event|meetup|workshop|exhibition|conference|festival|activity/i.test(explicitCat)) return 'local_event';
        if (/product|product_rec|tool|gadget|service|opportunity/i.test(explicitCat)) return 'product';

        const text = (story.headline || story.insight || '').toLowerCase();
        const source = (story.source || '').toLowerCase();
        if (/hackernews|techcrunch|theverge|newsapi|rss|news|tech|ai|crypto|startup|business/i.test(text + source)) return 'news';
        if (/event|meetup|workshop|barcelona|madrid|spain/i.test(text)) return 'local_event';
        if (/producthunt|product|tool|gadget|service/i.test(text + source)) return 'product';
        return 'news';
      };

      const buckets = { news: [], local_event: [], product: [] };
      fallbackStories.forEach(story => {
        const cat = categorizeStory(story);
        if (buckets[cat]) buckets[cat].push(story);
      });

      // Use same detected profile for fallback mix
      const fallbackMix = getSourceMix(detectedProfile);
      const localFb = buckets.local_event.slice(0, fallbackMix.local_event);
      const productFb = buckets.product.slice(0, fallbackMix.product);
      const fallbackTotal = fallbackMix.news + fallbackMix.local_event + fallbackMix.product;
      const newsFbSlots = fallbackTotal - localFb.length - productFb.length;
      const mixed = [
        ...buckets.news.slice(0, newsFbSlots),
        ...localFb,
        ...productFb
      ];

      const selected = mixed.length >= 5 ? mixed : fallbackStories;
      const rejected = validInsights.filter(insight =>
        !selected.some(s => s.source_url === insight.source_url)
      );
      return { selected, rejected };
    }

    // Transform back to original format with Marble scores
    // Note: Already has exact story mix (5 news + 3 local + 2 products) from category-specific scoring
    const selected = selectedStories.map((scoredStory, index) => {
      const originalInsight = scoredStory.story?._original_insight || scoredStory.story || {};
      // Ensure source_url is preserved — check all possible locations
      const sourceUrl = originalInsight.source_url || scoredStory.story?.url || scoredStory.story?._original_insight?.source_url || scoredStory.url;
      return {
        ...originalInsight,
        _original_insight: scoredStory.story?._original_insight || originalInsight, // preserve for downstream recovery
        source_url: sourceUrl, // MUST be after spread to override any undefined
        priority: index + 1,
        category_type: scoredStory.category_type, // Preserve category from category-specific scoring
        prism_score: scoredStory.relevance_score || scoredStory.magic_score,
        confidence: scoredStory.swarm_score || 0.7,
        interest_match: scoredStory.interest_match || 0.5,
        temporal_relevance: scoredStory.temporal_relevance || 0.5,
        novelty: scoredStory.novelty || 0.5,
        actionability: scoredStory.actionability || 0.5,
        source_trust: scoredStory.source_trust || 0.8,
        arc_position: scoredStory.arc_position || (index + 1),
        topics: (scoredStory.story && scoredStory.story.topics) || [],
        why_selected: scoredStory.why || `Marble score: ${(scoredStory.magic_score || 0).toFixed(3)}`
      };
    });

    // Get decision compression insights for personalized narration
    console.log('  🎯 Generating personalized narration insights...');
    let compressionInsights = {};
    try {
      // Build compression inputs from selected stories
      const compressionInputs = selectedStories.slice(0, 10).map((s, idx) => ({
        id: `story_${idx}`,
        title: s.story._original_insight?.headline || s.story.title || 'Story ' + (idx + 1),
        summary: s.story._original_insight?.insight || s.story.summary || s.story.title || '',
        source: s.story._original_insight?.source || s.story.source || 'briefing',
        timestamp: s.story.published_at || new Date().toISOString()
      }));

      if (compressionInputs.length === 0) {
        throw new Error('No valid stories for compression');
      }

      const compressionResult = await marble.compress({
        inputs: compressionInputs,
        timeframe: 'today',
        useSwarm: true
      });

      // Map compression insights by story index
      if (compressionResult?.critical) {
        compressionResult.critical.forEach((insight, idx) => {
          if (idx < selectedStories.length) {
            compressionInsights[idx] = {
              what_matters: insight.matter || 'Key insight',
              why: insight.why || 'Relevant to your interests',
              what_to_do_next: insight.do_next || 'Review and follow up'
            };
          }
        });
      }

      const insightCount = Object.keys(compressionInsights).length;
      console.log(`  ✨ Generated narration insights for ${insightCount}/${selectedStories.length} stories`);
    } catch (err) {
      console.log(`  ⚠ Decision compression failed gracefully: ${err.message}`);
      // Fallback: create basic narration for all stories based on Marble scores
      selected.forEach((story, idx) => {
        const whyParts = [];
        if (story.interest_match > 0.6) whyParts.push('matches your interests');
        if (story.temporal_relevance > 0.6) whyParts.push('timely and relevant');
        if (story.actionability > 0.6) whyParts.push('actionable opportunity');

        compressionInsights[idx] = {
          what_matters: story.headline || story.insight?.slice(0, 80),
          why: whyParts.length > 0 ? 'This story matters because it ' + whyParts.join(', ') : 'Recommended by Marble',
          what_to_do_next: 'Read the full story to understand implications'
        };
      });
      console.log(`  ℹ Using fallback narration for all ${selected.length} stories`);
    }

    // Enrich selected stories with compression insights
    // Ensure all stories get narration, either from compression or fallback
    const enrichedSelected = selected.map((story, idx) => {
      const narration = compressionInsights[idx];

      if (!narration) {
        // If no compression insight, create a default narration based on Marble scores
        const whyParts = [];
        if ((story.interest_match || 0) > 0.5) whyParts.push('matches your interests');
        if ((story.temporal_relevance || 0) > 0.5) whyParts.push('timely and relevant');
        if ((story.actionability || 0) > 0.5) whyParts.push('actionable');

        return {
          ...story,
          what_matters: story.headline || story.insight?.slice(0, 100),
          why_narration: whyParts.length > 0 ? whyParts.join(', ') : 'Recommended by Marble',
          what_to_do_next: 'Follow up and take action'
        };
      }

      return {
        ...story,
        what_matters: narration.what_matters,
        why_narration: narration.why, // Decision compression why for briefing narration
        what_to_do_next: narration.what_to_do_next
      };
    });

    // Filter for final validation — try to recover source_url from nested objects
    const finalSelected = enrichedSelected.filter(i => {
      if (!i.source_url) {
        // Try to recover URL from any available source
        const recoveredUrl = i.url || i._original_insight?.source_url || i._original_insight?.url;
        if (recoveredUrl) {
          i.source_url = recoveredUrl;
          console.log(`  ℹ Recovered source_url for "${i.headline?.slice(0, 40) || 'story'}"`);
        } else {
          console.log(`  ⚠ Removing selected insight without source_url: "${i.insight?.slice(0, 60)}..."`);
          return false;
        }
      }
      if ((i.source_credibility || 70) < 50) {
        console.log(`  ⚠ Removing low-credibility source: "${i.insight?.slice(0, 60)}..."`);
        return false;
      }
      return true;
    });

    const rejected = validInsights.filter(insight =>
      !finalSelected.some(selectedItem => selectedItem.source_url === insight.source_url)
    );

    console.log(`  ✨ Marble selected ${finalSelected.length} stories`);
    console.log(`  📊 Top story score: ${finalSelected[0]?.prism_score?.toFixed(3) || 'N/A'} | Arc position: ${finalSelected[0]?.arc_position || 'N/A'}`);

    // ── EXACT STORY MIX ENFORCEMENT: Final safety check after enrichment ──
    // Re-categorize and enforce mix on enriched stories (in case filtering changed counts)
    const categorizeFinalStory = (story) => {
      const explicitCat = (story.category || story.category_type || '').toLowerCase();
      if (/local_event|event|meetup|workshop|exhibition|conference|festival|activity/i.test(explicitCat)) {
        return 'local_event';
      }
      if (/product|product_rec|tool|gadget|service|opportunity/i.test(explicitCat)) {
        return 'product';
      }

      const text = (story.headline || story.insight || story.what_matters || '').toLowerCase();
      const source = (story.source || '').toLowerCase();

      if (/hackernews|techcrunch|theverge|newsapi|rss|news|tech|ai|crypto|startup|business|launch|funding/i.test(text + source)) {
        return 'news';
      }
      if (/event|meetup|workshop|exhibition|conference|festival|concert|show|activity|barcelona|madrid|spain|this week|tonight|saturday|sunday/i.test(text)) {
        return 'local_event';
      }
      if (/producthunt|product|tool|gadget|service|app|software|device|buy|price|offer|discount/i.test(text + source)) {
        return 'product';
      }
      return 'news';
    };

    // Split enriched stories by category
    const storyBuckets = { news: [], local_event: [], product: [] };
    finalSelected.forEach(story => {
      const category = categorizeFinalStory(story);
      if (storyBuckets[category]) {
        storyBuckets[category].push(story);
      }
    });

    // Get configurable story mix using detected profile
    const TARGET_MIX = getSourceMix(detectedProfile);
    const mixedSelected = [
      ...storyBuckets.news.slice(0, TARGET_MIX.news),
      ...storyBuckets.local_event.slice(0, TARGET_MIX.local_event),
      ...storyBuckets.product.slice(0, TARGET_MIX.product)
    ];

    // Log category breakdown
    console.log(`  📰 News stories: ${storyBuckets.news.length} (selected ${Math.min(storyBuckets.news.length, TARGET_MIX.news)})`);
    console.log(`  📍 Local events: ${storyBuckets.local_event.length} (selected ${Math.min(storyBuckets.local_event.length, TARGET_MIX.local_event)})`);
    console.log(`  🛍️  Products/services: ${storyBuckets.product.length} (selected ${Math.min(storyBuckets.product.length, TARGET_MIX.product)})`);
    console.log(`  ✅ Final briefing mix: ${mixedSelected.length} stories (target: 10)`);

    // Use mixedSelected if we have enough stories, otherwise fall back to finalSelected
    const briefingStories = mixedSelected.length >= 8 ? mixedSelected : finalSelected.slice(0, 10);

    // Enrich each story with its category
    const briefingWithCategories = briefingStories.map(story => ({
      ...story,
      story_category: categorizeFinalStory(story)
    }));

    // PRISM HYBRID RANKING: Enhance with implicit feedback signals
    const enableHybridRanking = process.env.PRISM_HYBRID === 'true' || process.argv.includes('--hybrid');
    if (enableHybridRanking) {
      console.log('  🔮 Applying Prism hybrid ranking (implicit + explicit feedback)...');
      try {
        const today = new Date().toISOString().slice(0, 10);
        const hybridRanked = await rankStoriesByHybridFeedback(briefingWithCategories, today);

        // Log hybrid scoring insights
        const topStory = hybridRanked[0];
        if (topStory?._scoring) {
          console.log(`  📊 Hybrid ranking applied: implicit=${topStory._scoring.implicit_score?.toFixed(3)}, explicit=${topStory._scoring.explicit_score?.toFixed(3)}, samples=${topStory._scoring.implicit_samples}`);
        }

        return { selected: hybridRanked, rejected };
      } catch (err) {
        console.log('  ⚠ Hybrid ranking failed, using category-based mix only:', err.message);
      }
    }

    return { selected: briefingWithCategories, rejected };

  } catch (error) {
    console.log('  ⚠ Prism selection failed, falling back to simple ranking:', error.message);

    // Fallback to basic selection
    const insightsWithContext = validInsights.map(i => ({
      ...i,
      source_credibility: i.credibility || 70,
    }));

    const selected = insightsWithContext
      .filter(i => (i.source_credibility || 70) >= 50)
      .slice(0, 8)
      .map((i, idx) => ({ ...i, priority: idx + 1 }));

    const rejected = validInsights.filter(insight =>
      !selected.some(s => s.source_url === insight.source_url)
    );

    return { selected, rejected };
  }
}

// Helper functions for Prism integration
function extractTopics(insight, category) {
  const topics = [];
  if (category) topics.push(category);

  // Extract topics from content using simple keyword matching
  const keywords = {
    'AI': ['artificial intelligence', 'machine learning', 'ai', 'gpt', 'llm', 'claude', 'chatgpt'],
    'Shopify': ['shopify', 'ecommerce', 'e-commerce', 'retail'],
    'Health': ['health', 'nutrition', 'diet', 'fitness', 'running', 'carnivore'],
    'Barcelona': ['barcelona', 'spain', 'catalonia', 'bcn'],
    'Startup': ['startup', 'entrepreneur', 'venture', 'funding', 'vc'],
    'Tech': ['technology', 'tech', 'software', 'coding', 'programming']
  };

  const lowerInsight = insight.toLowerCase();
  Object.entries(keywords).forEach(([topic, words]) => {
    if (words.some(word => lowerInsight.includes(word))) {
      topics.push(topic);
    }
  });

  return [...new Set(topics)]; // Remove duplicates
}

function determineValence(insight) {
  const lowerInsight = insight.toLowerCase();
  if (lowerInsight.includes('crisis') || lowerInsight.includes('down') || lowerInsight.includes('warning')) return 'alarming';
  if (lowerInsight.includes('breakthrough') || lowerInsight.includes('success') || lowerInsight.includes('growth')) return 'inspiring';
  if (lowerInsight.includes('funny') || lowerInsight.includes('humor')) return 'fun';
  return 'neutral';
}

function extractTitle(insight) {
  // Extract first sentence as title
  const firstSentence = insight.split('.')[0];
  return firstSentence.length > 100 ? firstSentence.substring(0, 100) + '...' : firstSentence;
}

function extractSourceName(url) {
  try {
    const domain = new URL(url).hostname;
    return domain.replace('www.', '').split('.')[0];
  } catch {
    return 'unknown';
  }
}

function calculateActionability(insight) {
  const actionWords = ['buy', 'sell', 'invest', 'apply', 'register', 'sign up', 'book', 'attend', 'watch', 'read'];
  const lowerInsight = insight.toLowerCase();
  const actionCount = actionWords.filter(word => lowerInsight.includes(word)).length;
  return Math.min(actionCount / 3, 1); // Max score of 1.0
}

// ============================================================================
// PRISM Hybrid Ranking: Implicit + Explicit Feedback Integration
// ============================================================================

/**
 * Load implicit signal history from KG vivo_feedback (last 7 days)
 * Returns signals grouped by story_index for hybrid ranking
 */
async function loadImplicitSignalHistory() {
  const kgPath = path.join(__dirname, '..', 'ops-kg-data.json');
  if (!fs.existsSync(kgPath)) {
    console.log('  ⚠ No KG available for implicit signal history');
    return {};
  }

  try {
    const kg = JSON.parse(fs.readFileSync(kgPath, 'utf8'));
    if (!kg.vivo_feedback) {
      console.log('  📊 No vivo_feedback history in KG');
      return {};
    }

    // Get last 7 days of dates
    const today = new Date();
    const dates = [];
    for (let i = 0; i < 7; i++) {
      const date = new Date(today);
      date.setDate(date.getDate() - i);
      dates.push(date.toISOString().slice(0, 10));
    }

    // Aggregate implicit signals by story index across dates
    const signalsByStory = {};
    let totalSignals = 0;

    for (const date of dates) {
      const feedback = kg.vivo_feedback[date];
      if (!feedback) continue;

      for (const [storyKey, storyData] of Object.entries(feedback)) {
        if (!storyData?.implicit_signals) continue;

        // Extract story index from key (e.g., "story_1" -> 1)
        const match = storyKey.match(/story_(\d+)/);
        if (!match) continue;

        const storyIndex = parseInt(match[1]);
        if (!signalsByStory[storyIndex]) {
          signalsByStory[storyIndex] = [];
        }

        signalsByStory[storyIndex].push({
          date,
          engagement_score: storyData.implicit_signals.engagement_score || 0,
          signal_confidence: storyData.implicit_signals.signal_confidence || 0,
          dwell_time_seconds: storyData.implicit_signals.dwell_time_seconds || 0,
          link_clicks: storyData.implicit_signals.link_clicks || 0,
          forwarded: storyData.implicit_signals.forwarded || 0,
          screenshot_detected: Boolean(storyData.implicit_signals.screenshot_detected)
        });
        totalSignals++;
      }
    }

    console.log(`  📊 Loaded implicit signals for ${Object.keys(signalsByStory).length} stories (${totalSignals} total signals, 7-day history)`);
    return signalsByStory;

  } catch (err) {
    console.log('  ⚠ Error loading implicit signal history from KG:', err.message);
    return {};
  }
}

/**
 * Compute implicit feedback score from historical signals
 * Returns 0-1 score representing predicted user satisfaction
 */
function computeImplicitFeedbackScore(signals) {
  if (!signals || signals.length === 0) return 0.5; // Neutral for new stories

  // Average engagement across observations
  const avgEngagement = signals.reduce((sum, s) => sum + s.engagement_score, 0) / signals.length;

  // Confidence-weighted: high confidence signals > low confidence
  const avgConfidence = signals.reduce((sum, s) => sum + s.signal_confidence, 0) / signals.length;

  // Recency boost: older signals decay exponentially
  const weights = signals.map((s) => {
    const ageInDays = (new Date() - new Date(s.date)) / (1000 * 60 * 60 * 24);
    return Math.exp(-0.2 * ageInDays); // Decay factor: 0.2
  });

  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const weightedEngagement = totalWeight > 0
    ? signals.reduce((sum, s, idx) => sum + s.engagement_score * weights[idx], 0) / totalWeight
    : avgEngagement;

  // Final score combines engagement, confidence, and recency
  return Math.min(Math.max((weightedEngagement * 0.7) + (avgConfidence * 0.3), 0), 1);
}

/**
 * Hybrid ranking: Blend implicit (7-day history) + explicit (today's votes) feedback
 * This is the core PRISM editorial enhancement
 */
async function rankStoriesByHybridFeedback(stories, date) {
  // Load knowledge graph for explicit feedback
  const kgPath = path.join(__dirname, '..', 'ops-kg-data.json');
  let explicitFeedback = {};
  if (fs.existsSync(kgPath)) {
    try {
      const kg = JSON.parse(fs.readFileSync(kgPath, 'utf8'));
      explicitFeedback = kg.vivo_feedback?.[date] || {};
    } catch (err) {
      console.log('  ⚠ Could not load explicit feedback from KG:', err.message);
    }
  }

  // Load 7-day implicit signal history
  const implicitSignalHistory = await loadImplicitSignalHistory();

  for (const story of stories) {
    const storyKey = `story_${story.priority || story.index || 1}`;
    const storyIndex = story.priority || story.index || 1;

    // Explicit feedback (today only)
    const explicit = explicitFeedback[storyKey] || { more: 0, less: 0 };
    const explicitScore = explicit.more / (explicit.more + explicit.less + 1);

    // Implicit feedback (7-day history)
    const implicitSignals = implicitSignalHistory[storyIndex] || [];
    const implicitScore = computeImplicitFeedbackScore(implicitSignals);

    // Blend: Start with implicit (discovery), adjust with explicit (today's reaction)
    // Implicit weight decays as we collect explicit feedback
    const explicitCount = (explicit.more || 0) + (explicit.less || 0);
    const implicitWeight = 1 / (1 + explicitCount * 0.5); // Logistic decay

    story.final_score = (implicitScore * implicitWeight) + (explicitScore * (1 - implicitWeight));

    // Metadata for debugging
    story._scoring = {
      explicit_score: explicitScore,
      implicit_score: implicitScore,
      implicit_weight: implicitWeight,
      implicit_samples: implicitSignals.length,
      explicit_votes: explicitCount
    };
  }

  return stories.sort((a, b) => b.final_score - a.final_score);
}

async function step3_generateScript(editorial) {
  console.log('  Step 3: Writing script (Claude)...');

  const storyCount = editorial.selected?.length || 10;
  const targetSeconds = Math.min(90 + (storyCount * 5), 180); // 90s base + 5s per story, max 3min
  const targetWords = Math.round(targetSeconds * 2.5); // ~2.5 words/second for natural speech

  // Build enriched story context with Marble insights for narration
  const storyContext = editorial.selected.map((story, idx) => ({
    headline: story.headline || story.insight?.slice(0, 100),
    insight: story.insight?.slice(0, 200),
    what_matters: story.what_matters, // From Marble decision compression
    why: story.narration_why, // Why this story matters for the listener
    what_to_do_next: story.what_to_do_next, // Optional next action
    category: story.category,
    source: story.source
  }));

  const result = await callLLM(
    `Write a ${targetSeconds}-second script (${targetWords - 50}-${targetWords + 50} words) for a hyper-personalized daily briefing called VIVO with ${storyCount} stories.

VIVO is like having a friend who reads everything and knows you deeply. They catch you up on what happened in the world that YOU would care about. It's your personal news channel — not a task manager, not a to-do list, not a project status report.

VOICE: Warm, casual, like a friend over coffee. Not a news anchor. Not a boss. Not an assistant.

PERSONALIZED NARRATION APPROACH:
- Each story has a "why" — why it matters for YOU specifically
- Include this reasoning naturally: "This matters because [why]..."
- If there's a "what_to_do_next" suggestion, hint at it subtly: "Worth keeping an eye on..." or "Might be time to..."
- Keep insights conversational, not robotic — weave the reasoning into the flow
- Don't preface with "Marble says" or "AI thinks" — just sound like a friend sharing context

STORY MIX (aim for this balance in the ${storyCount} stories):
- 5-6 news/tech/business stories (world events relevant to the listener)
- 2-3 local Barcelona things to DO this week (events, pop-ups, exhibitions, food spots, outdoor activities — timely and specific with dates/locations)
- 1-2 things worth BUYING (specific products, tools, gadgets, services — with why it's good and rough price. The listener is a tech founder who values quality)

RULES:
- Jump straight into the most interesting thing. No greetings, no "good morning."
- Be weirdly specific — names, numbers, details. That's what makes it feel personal.
- Mix topics naturally. Business insight flows into a Barcelona event flows into a product recommendation.
- Use the "why" insights to explain relevance, not to justify or convince.
- Each story gets 1-2 sentences max (natural pacing).
- Local recommendations should feel like insider tips, not tourist guides.
- Product picks should be things the listener would actually use, not generic "best of" lists.
- End with something warm or curious — not an assignment.
- This will be voice-cloned audio. Write for the ear.
- No bullet points. No headers. Flowing conversational text only.

Output ONLY the script text.`,
    'Enriched insights with personalization context:\n' + JSON.stringify(storyContext, null, 2),
    1500,
  );

  return result.replace(/^["']|["']$/g, '').trim();
}

async function pollJobWithRetry(jobId, maxRetries = 3) {
  const maxWait = 1200000; // 20 min
  const initialPollInterval = 5000; // 5s
  let pollInterval = initialPollInterval;
  const start = Date.now();
  let retryCount = 0;

  while (Date.now() - start < maxWait && retryCount < maxRetries) {
    await new Promise(r => setTimeout(r, pollInterval));
    try {
      const statusRes = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY },
        signal: AbortSignal.timeout(10000),
      });

      if (!statusRes.ok) {
        console.log(`  → Status check failed (${statusRes.status}), will retry...`);
        retryCount++;
        pollInterval = Math.min(pollInterval * 1.5, 30000); // Exponential backoff, max 30s
        continue;
      }

      retryCount = 0; // Reset retry count on successful response
      const status = await statusRes.json();
      const elapsed = Math.round((Date.now() - start) / 1000);

      if (status.status === 'done') {
        console.log(`  → Video done in ${status.elapsed_seconds || elapsed}s`);
        return { status: 'ok', video_url: status.url, elapsed_seconds: status.elapsed_seconds };
      }
      if (status.status === 'error') {
        console.error(`  → Video generation failed: ${(status.error || '').slice(0, 200)}`);
        return null;
      }
      if (status.status === 'processing') {
        console.log(`  → Still processing... (${elapsed}s)`);
        // Increase poll interval gradually
        if (elapsed > 60) pollInterval = Math.min(pollInterval * 1.1, 30000);
      }
    } catch (pollErr) {
      retryCount++;
      console.log(`  → Poll error (retry ${retryCount}/${maxRetries}): ${pollErr.message}`);
      if (retryCount >= maxRetries) {
        console.error(`  → Polling failed after ${maxRetries} retries`);
        return null;
      }
    }
  }

  console.error('  → Video generation timed out after 20 min');
  return null;
}

async function step3b_generateHeroImage(editorial) {
  console.log('  Step 3b: Generating hero background image...');

  if (!GPU_API_URL) {
    console.log('  GPU_API_URL not set — skipping hero image');
    return null;
  }

  try {
    // Generate hero image prompt
    const selected = editorial.selected || [];
    if (!selected.length) {
      console.log('  ⚠ No selected stories, skipping hero image');
      return null;
    }

    const storiesText = selected.map((s, i) => `${i+1}. ${s.headline || s.insight?.slice(0,60)}`).join('\n');

    const heroPromptResult = await callLLM(
      `You are creating a cinematic backdrop image for a daily video briefing.
From the 10 selected stories below, pick the ONE most visually compelling topic.
Write a single cinematic image generation prompt for it.

Requirements:
- Photorealistic, 8k, cinematic lighting, wide aspect ratio (16:9)
- Relevant to the chosen story topic
- No text, no faces, no logos in the image
- Moody, atmospheric — suitable as a video backdrop behind a talking head
- Think: Bloomberg/CNBC studio backdrop meets cinematic B-roll

Return JSON: {"chosen_story_index": 0, "headline": "...", "prompt": "..."}`,
      `Stories:\n${storiesText}`,
      800
    );

    const heroPrompt = parseJSON(heroPromptResult);
    if (!heroPrompt || !heroPrompt.prompt) {
      console.log('  ⚠ Hero prompt generation failed');
      return null;
    }

    console.log(`  → Chosen: "${heroPrompt.headline}"`);

    // Submit image generation
    const payload = {
      prompt: heroPrompt.prompt,
      width: 1920,
      height: 1080,
      steps: 25,
      guidance: 3.5,
    };

    const res = await fetch(`${GPU_API_URL}/generate-image`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': GPU_API_KEY,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });

    if (!res.ok && res.status !== 202) {
      const errText = await res.text();
      console.error(`  GPU /generate-image failed ${res.status}: ${errText.slice(0, 300)}`);
      return null;
    }

    const submitResult = await res.json();
    const jobId = submitResult?.job_id;
    if (!jobId) {
      console.error('  No job_id returned');
      return null;
    }

    console.log(`  → Image job ${jobId} submitted`);

    // Poll for completion (max 5 min)
    const start = Date.now();
    let pollInterval = 5000;

    while (Date.now() - start < 300000) {
      await new Promise(r => setTimeout(r, pollInterval));

      try {
        const statusRes = await fetch(`${GPU_API_URL}/status/${jobId}`, {
          headers: { 'x-api-key': GPU_API_KEY },
          signal: AbortSignal.timeout(10000),
        });

        if (!statusRes.ok) continue;

        const status = await statusRes.json();
        const elapsed = Math.round((Date.now() - start) / 1000);

        if (status.status === 'done' || status.status === 'ok') {
          console.log(`  → Image ready in ${status.elapsed_seconds || elapsed}s: ${(status.url || '').slice(0, 80)}...`);
          return { hero_image_url: status.url, hero_headline: heroPrompt.headline };
        }

        if (status.status === 'error') {
          console.error(`  → Generation failed: ${(status.error || '').slice(0, 200)}`);
          return null;
        }

        if (status.status === 'processing') {
          console.log(`  → Processing... (${elapsed}s)`);
          if (elapsed > 60) pollInterval = Math.min(pollInterval * 1.1, 30000);
        }
      } catch (err) {
        console.log(`  → Poll error: ${err.message}`);
      }
    }

    console.error('  → Image generation timed out');
    return null;
  } catch (err) {
    console.error(`  Hero image error: ${err.message}`);
    return null;
  }
}

// ── Step 3c: Generate per-story images ─────────────────────────────────────

function scoreImageQuality(buffer, index) {
  let score = 0;
  const details = [];
  const issues = [];

  // 1. File size scoring
  const sizeKB = buffer.length / 1024;
  if (sizeKB > 800) {
    score += 100;
    details.push(`${sizeKB.toFixed(0)}KB`);
  } else if (sizeKB > 400) {
    score += 75;
    details.push(`${sizeKB.toFixed(0)}KB`);
  } else if (sizeKB > 200) {
    score += 50;
    details.push(`${sizeKB.toFixed(0)}KB`);
  } else {
    score += 25;
    details.push(`${sizeKB.toFixed(0)}KB`);
  }

  // 2. Format detection
  const isPNG = buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  const isJPEG = buffer.slice(0, 3).equals(Buffer.from([0xFF, 0xD8, 0xFF]));

  if (isPNG) {
    score += 40;
    details.push('PNG');
    if (buffer.includes(Buffer.from('IDAT'))) score += 20;
  } else if (isJPEG) {
    score += 35;
    details.push('JPEG');
    if (buffer.includes(Buffer.from('JFIF')) || buffer.includes(Buffer.from('Exif'))) score += 15;
  } else {
    score += 10;
    details.push('unknown');
  }

  // 3. Corruption detection
  if (isPNG && buffer.includes(Buffer.from('IEND'))) {
    score += 25;
  } else if (isJPEG && buffer.slice(-2).equals(Buffer.from([0xFF, 0xD9]))) {
    score += 25;
  }

  // 4. Content diversity
  const sample = buffer.slice(Math.floor(buffer.length * 0.1), Math.floor(buffer.length * 0.9));
  const uniqueBytes = new Set(sample).size;
  const diversity = uniqueBytes / Math.min(sample.length, 1000);
  if (diversity > 0.7) {
    score += 30;
    details.push('detailed');
  } else if (diversity > 0.4) {
    score += 15;
    details.push('medium');
  } else {
    score += 5;
    details.push('simple');
  }

  return { score: Math.max(0, score), details: details.join(', '), issues };
}

async function pollImageGeneration(jobId, storyHeadline) {
  const start = Date.now();
  let interval = 5000; // Start with 5s for faster detection
  let pollCount = 0;
  const maxWaitTime = 2 * 60 * 1000; // 2 min timeout per image (was 10 min)

  while (Date.now() - start < maxWaitTime) {
    await new Promise(r => setTimeout(r, interval));
    pollCount++;

    try {
      const sr = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });
      const st = await sr.json();

      const elapsed = Math.round((Date.now() - start) / 1000);
      const progress = st.progress ? ` (${st.progress}%)` : '';
      console.log(`    [${elapsed}s] Poll #${pollCount}: ${st.status || 'processing'}${progress}`);

      if (st.status === 'done' || st.status === 'ok') {
        console.log(`    ✅ Image generated in ${elapsed}s`);
        if (st.images && Array.isArray(st.images) && st.images.length > 0) {
          return { images: st.images, jobId };
        } else {
          const url = st.url || `${GPU_API_URL}/download/${jobId}`;
          return { images: [url], jobId };
        }
      }

      if (st.status === 'error') {
        console.log(`    ✗ Image generation error`);
        return null;
      }

      // Adaptive backoff: faster for first 90s, then slower
      if (elapsed < 90) {
        interval = Math.min(interval * 1.2, 10000);
      } else {
        interval = Math.min(interval * 1.4, 20000);
      }
    } catch (err) {
      console.log(`    Poll #${pollCount} failed: ${err.message}, retrying...`);
    }
  }
  console.log(`    ✗ Image generation timed out after ${Math.round((Date.now() - start) / 1000)}s`);
  return null;
}

async function selectBestImageFromCandidates(imageUrls, jobId) {
  const candidates = [];

  for (let i = 0; i < imageUrls.length; i++) {
    try {
      const url = imageUrls[i].url || imageUrls[i];
      const dr = await fetch(url, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(30000),
      });
      const buf = Buffer.from(await dr.arrayBuffer());

      // Simple quality scoring
      const score = scoreImageQuality(buf, i);

      candidates.push({
        buffer: buf,
        score: score.score,
        size: buf.length,
        index: i,
        details: score.details
      });
    } catch (err) {
      console.log(`    Failed to download candidate ${i}: ${err.message}`);
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  const imagePath = path.join(DATA_DIR, `story-image-${jobId}.png`);
  fs.writeFileSync(imagePath, best.buffer);
  console.log(`    Saved: ${imagePath} (${(best.buffer.length / 1024).toFixed(0)}KB, score: ${best.score.toFixed(2)})`);

  return imagePath;
}

async function step3c_generatePerStoryImages(editorial) {
  console.log('  Step 3c: Generating per-story images...');

  if (!editorial.selected || editorial.selected.length === 0) {
    console.log('  No selected stories for image generation');
    return [];
  }

  const storyImages = [];
  const maxTotalImageTime = 4 * 60 * 1000; // 4 min total for all images
  const imageStartTime = Date.now();

  // Submit all image generation jobs in parallel
  const jobPromises = editorial.selected.map(async (story, index) => {
    try {
      const headline = story.headline || story.insight?.slice(0, 60) || 'Story';
      const summary = story.insight || story.summary || headline;

      // Extract visual context from Marble insights
      const topics = story.topics || [];
      const whatMatters = story.what_matters || summary;
      const marbleInsight = story.why_narration || story.why_selected || 'Key insight for the day';

      const visualContext = {
        headline,
        summary: summary.slice(0, 200),
        topics,
        what_matters: whatMatters,
        marble_insight: marbleInsight
      };

      // Build Marble-driven image prompt combining insight + topics + context
      const imagePrompt = [
        marbleInsight,
        topics.length > 0 ? `Topics: ${topics.join(', ')}` : null,
        `Context: ${whatMatters.slice(0, 100)}`
      ].filter(Boolean).join(' | ');

      console.log(`  Submitting image job for story ${index + 1}: "${headline.slice(0, 40)}..."`);

      // Use GPU /generate-image endpoint with image prompt + dimensions
      const res = await fetch(`${GPU_API_URL}/generate-image`, {
        method: 'POST',
        headers: {
          'x-api-key': GPU_API_KEY,
          'ngrok-skip-browser-warning': 'true',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: imagePrompt,
          width: 1080,
          height: 1920,
          steps: 30,
          guidance: 7.5,
          seed: index
        }),
        signal: AbortSignal.timeout(30000),
      });

      const body = await res.json();
      if (!body.job_id) {
        console.log(`  Story ${index + 1} image generation failed, continuing...`);
        return null;
      }

      console.log(`  Story ${index + 1} job: ${body.job_id}`);
      return { storyIndex: index, jobId: body.job_id, headline };
    } catch (err) {
      console.log(`  Story ${index + 1} submission failed: ${err.message}`);
      return null;
    }
  });

  const jobs = await Promise.all(jobPromises);
  const validJobs = jobs.filter(j => j !== null);

  if (validJobs.length === 0) {
    console.log('  No image jobs submitted successfully');
    return [];
  }

  // Poll all jobs in parallel
  const pollPromises = validJobs.map(job =>
    pollImageGeneration(job.jobId, job.headline)
      .then(result => result ? { ...job, result } : null)
  );

  const polledJobs = await Promise.all(pollPromises);
  const elapsedTotal = Date.now() - imageStartTime;
  console.log(`  Image polling completed in ${Math.round(elapsedTotal / 1000)}s`);

  // Abort image selection if over total time limit
  if (elapsedTotal > maxTotalImageTime * 0.95) {
    console.log(`  ⚠ Skipping image selection (over time budget: ${Math.round(elapsedTotal / 1000)}s)`);
    return [];
  }

  // Select best image for each story
  for (const job of polledJobs) {
    if (!job || !job.result) continue;

    try {
      const imagePath = await selectBestImageFromCandidates(job.result.images, job.jobId);
      if (imagePath) {
        storyImages[job.storyIndex] = {
          path: imagePath,
          headline: job.headline,
          jobId: job.jobId
        };
      }
    } catch (err) {
      console.log(`  Failed to select image for story ${job.storyIndex + 1}: ${err.message}`);
    }
  }

  console.log(`  ✓ Generated images for ${storyImages.filter(Boolean).length}/${editorial.selected.length} stories`);
  return storyImages;
}

async function step4_generateVideoPerStory(script, editorial, heroImageData) {
  /**
   * Per-story TTS generation fix: Split long scripts into per-story segments,
   * generate TTS for each, then concatenate to avoid Spark-TTS truncation.
   * With retry logic and adaptive segment sizing.
   */
  console.log('  Step 4: Generating video with per-story TTS concatenation...');

  if (!GPU_API_URL) {
    console.log('  GPU_API_URL not set — skipping video generation');
    return null;
  }

  // Check GPU server health before proceeding
  const gpuHealth = await checkGPUServerHealth();
  if (!gpuHealth.healthy) {
    console.log(`  ⚠ GPU server issue: ${gpuHealth.reason} — skipping video generation`);
    return null;
  }
  console.log(`  ✓ ${gpuHealth.reason}`);

  const files = loadFilesCache();
  if (!files) {
    console.log(`  Voice/face samples not found — skipping video`);
    return null;
  }

  try {
    // Split script into per-story segments
    const storyCount = editorial?.selected?.length || 10;
    console.log(`  ⚙️  splitScriptPerStory() invoked: storyCount=${storyCount}`);
    const segments = splitScriptPerStory(script, storyCount);
    console.log(`  ✓ splitScriptPerStory() produced ${segments.length} segments from ${script.split(/\s+/).length} words`);

    const videoUrls = [];
    let failedCount = 0;

    if (segments.length === 0) {
      console.log(`  ❌ No segments produced, reverting to monolithic fallback`);
      return await submitVideoJob(script, files, heroImageData);
    }

    console.log(`  → Generating videos for ${segments.length} per-story segments...`);
    for (let i = 0; i < segments.length; i++) {
      const segmentScript = segments[i];
      const wordCount = segmentScript.split(/\s+/).length;
      const estimatedDuration = wordCount / 2.5;

      console.log(`  → Story ${i + 1}/${segments.length}: ${wordCount} words (~${estimatedDuration.toFixed(0)}s)`);

      let retries = 0;
      let segmentVideo = null;

      while (retries < 2 && !segmentVideo?.video_url) {
        try {
          segmentVideo = await submitVideoJob(segmentScript, files, heroImageData);
          if (segmentVideo?.video_url) {
            console.log(`    ✓ Generated (duration: ${segmentVideo.duration || 'unknown'}s)`);
            videoUrls.push(segmentVideo.video_url);
          } else if (retries === 0) {
            console.log(`    ⚠ Generation returned no URL, retrying...`);
            retries++;
          } else {
            console.log(`    ❌ Story ${i + 1} failed after ${retries + 1} attempts`);
            failedCount++;
          }
        } catch (segErr) {
          if (retries === 0) {
            console.log(`    ⚠ Error (${segErr.message.slice(0, 50)}), retrying...`);
            retries++;
          } else {
            console.log(`    ❌ Story ${i + 1} failed: ${segErr.message.slice(0, 100)}`);
            failedCount++;
          }
        }
      }
    }

    console.log(`\n  → Video generation summary: ${videoUrls.length}/${segments.length} successful`);

    if (videoUrls.length === 0) {
      console.log(`  ⚠️ Per-story generation produced 0 videos (${failedCount} failures), reverting to monolithic single-clip fallback`);
      console.log(`  🔄 Fallback: submitting full script as single video job (monolithic mode)`);
      return await submitVideoJob(script, files, heroImageData);
    }

    // Concatenate videos
    if (videoUrls.length > 1) {
      console.log(`  → Concatenating ${videoUrls.length} video segments...`);
      return await concatenateVideos(videoUrls);
    } else if (videoUrls.length === 1) {
      return { status: 'ok', video_url: videoUrls[0] };
    } else {
      console.log(`  ⚠ Unexpected state: no videos to concatenate`);
      return null;
    }
  } catch (err) {
    console.error(`  ❌ Per-story generation error: ${err.message}`);
    console.log(`  🔄 Fallback: reverting to monolithic single-clip video generation`);
    return await step4_generateVideo(script, heroImageData);
  }
}

function splitScriptPerStory(script, count) {
  /**
   * Split script into per-story segments by sentence boundaries.
   * Tries to find natural story breaks.
   */
  const sentences = script.match(/[^.!?]+[.!?]+/g) || [script];
  const wordsPerSegment = Math.ceil(script.split(/\s+/).length / count);
  const segments = [];
  let currentSegment = '';

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if ((currentSegment + ' ' + trimmed).split(/\s+/).length <= wordsPerSegment) {
      currentSegment += ' ' + trimmed;
    } else {
      if (currentSegment) segments.push(currentSegment.trim());
      currentSegment = trimmed;
    }
  }
  if (currentSegment) segments.push(currentSegment.trim());

  return segments.length > 0 ? segments : [script];
}

async function submitVideoJob(script, files, heroImageData) {
  /**
   * Submit a single video generation job to the GPU server.
   * Returns { status, video_url, elapsed_seconds } on success.
   */
  try {
    const formData = new FormData();
    formData.append('script', script);
    formData.append('voice_sample', new Blob([files.voice]), 'voice.wav');
    formData.append('face_sample', new Blob([files.face_image]), 'face.jpg');

    // Use /briefing endpoint — produces correct face identity
    // /briefing-with-background produces wrong face + 512x512
    const res = await fetch(`${GPU_API_URL}/briefing`, {
      method: 'POST',
      headers: { 'x-api-key': GPU_API_KEY },
      body: formData,
      signal: AbortSignal.timeout(60000),
    });

    if (!res.ok && res.status !== 202) {
      throw new Error(`GPU server error ${res.status}`);
    }

    const submitResult = await res.json();
    const jobId = submitResult?.job_id;
    if (!jobId) throw new Error('No job_id returned');

    return await pollJobWithRetry(jobId);
  } catch (err) {
    throw new Error(`Video job submission failed: ${err.message}`);
  }
}

async function concatenateVideos(videoUrls) {
  /**
   * Concatenate multiple video segments into one.
   * Uses ffmpeg to join videos seamlessly.
   * Returns combined video URL or local path with duration validation.
   */
  if (videoUrls.length <= 1) {
    return videoUrls.length === 1 ? { status: 'ok', video_url: videoUrls[0] } : null;
  }

  try {
    const concatDir = path.join(DATA_DIR, 'concat-jobs', Date.now().toString());
    fs.mkdirSync(concatDir, { recursive: true });

    // Download all videos with duration tracking
    console.log(`  → Downloading ${videoUrls.length} segments...`);
    const localPaths = [];
    let totalExpectedDuration = 0;

    for (let i = 0; i < videoUrls.length; i++) {
      const res = await fetch(videoUrls[i]);
      if (!res.ok) throw new Error(`Failed to download segment ${i + 1}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      const segmentPath = path.join(concatDir, `segment-${i}.mp4`);
      fs.writeFileSync(segmentPath, buffer);
      localPaths.push(segmentPath);

      // Try to get segment duration
      try {
        const durationOutput = execSync(
          `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${segmentPath}"`,
          { encoding: 'utf8', timeout: 5000 }
        ).trim();
        const duration = parseFloat(durationOutput);
        if (!isNaN(duration)) {
          totalExpectedDuration += duration;
          console.log(`    Segment ${i + 1}: ${duration.toFixed(1)}s`);
        }
      } catch (_) {
        // ffprobe failed, continue anyway
      }
    }

    // Create concat demuxer file
    const concatFile = path.join(concatDir, 'concat.txt');
    const concatContent = localPaths.map(p => `file '${p}'`).join('\n');
    fs.writeFileSync(concatFile, concatContent);

    // Concatenate with ffmpeg
    console.log(`  → Running ffmpeg concat (expecting ~${totalExpectedDuration.toFixed(0)}s output)...`);
    const outputPath = path.join(concatDir, 'combined.mp4');
    const ffmpegStart = Date.now();

    execSync(`ffmpeg -f concat -safe 0 -i "${concatFile}" -c copy -y "${outputPath}" 2>&1 | tail -5`, {
      stdio: 'inherit',
      timeout: 30000,
    });

    const ffmpegDuration = ((Date.now() - ffmpegStart) / 1000).toFixed(1);

    if (!fs.existsSync(outputPath)) {
      throw new Error('ffmpeg concat produced no output');
    }

    // Verify final duration
    let finalDuration = 0;
    try {
      const finalOutput = execSync(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${outputPath}"`,
        { encoding: 'utf8', timeout: 5000 }
      ).trim();
      finalDuration = parseFloat(finalOutput);
    } catch (_) {}

    const outputStats = fs.statSync(outputPath);
    console.log(`  ✓ Concatenation complete in ${ffmpegDuration}s`);
    console.log(`    Output: ${(outputStats.size / 1024 / 1024).toFixed(1)}MB, ${finalDuration.toFixed(1)}s duration`);

    if (finalDuration < 60) {
      console.log(`  ⚠️  Warning: Output is ${finalDuration.toFixed(0)}s but requires ≥60s for QA validation`);
    }

    return {
      status: 'ok',
      video_url: outputPath,
      local_path: outputPath,
      segment_count: videoUrls.length,
      total_duration: finalDuration,
      ffmpeg_time_seconds: parseFloat(ffmpegDuration),
    };
  } catch (err) {
    console.error(`  Video concatenation failed: ${err.message}`);
    return null;
  }
}

async function step4_generateVideo(script, heroImageData) {
  console.log('  Step 4: Generating video on GPU server...');

  if (!GPU_API_URL) {
    console.log('  GPU_API_URL not set — skipping video generation');
    return null;
  }

  // Load cached files
  const files = loadFilesCache();
  if (!files) {
    console.log(`  Voice/face samples not found — skipping video`);
    return null;
  }

  try {
    // Build multipart form data
    const formData = new FormData();
    formData.append('script', script);
    formData.append('voice_sample', new Blob([files.voice]), 'voice.wav');
    formData.append('face_sample', new Blob([files.face_image]), 'face.jpg');

    // Use /briefing endpoint — correct face identity
    const endpoint = '/briefing';
    console.log(`  Submitting to ${GPU_API_URL}${endpoint}...`);
    const res = await fetch(`${GPU_API_URL}${endpoint}`, {
      method: 'POST',
      headers: { 'x-api-key': GPU_API_KEY },
      body: formData,
      signal: AbortSignal.timeout(60000),
    });

    if (!res.ok && res.status !== 202) {
      const errText = await res.text();
      console.error(`  GPU server error ${res.status}: ${errText.slice(0, 300)}`);
      return null;
    }

    const submitResult = await res.json();
    const jobId = submitResult?.job_id;
    if (!jobId) {
      console.error('  No job_id returned from GPU server');
      return null;
    }

    console.log(`  → Job submitted: ${jobId}`);
    return await pollJobWithRetry(jobId);
  } catch (err) {
    console.error(`  Video generation failed: ${err.message}`);
    return null;
  }
}

async function sendTelegramStoryImages(storyImages, editorial) {
  // Send per-story images as carousel or media group
  if (!storyImages || storyImages.length === 0) return;

  console.log(`  Sending ${storyImages.filter(Boolean).length} story images to Telegram...`);

  for (let i = 0; i < editorial.selected.length; i++) {
    const img = storyImages[i];
    if (!img || !fs.existsSync(img.path)) continue;

    const story = editorial.selected[i];
    const imageBuffer = fs.readFileSync(img.path);
    const caption = `📸 ${story.headline || img.headline}`;

    const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
    for (const chat_id of targets) {
      try {
        const form = new FormData();
        form.append('chat_id', chat_id);
        form.append('photo', new Blob([imageBuffer]), `story-${i + 1}.png`);
        form.append('caption', caption);

        const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
          method: 'POST',
          body: form,
        });
        const data = await res.json();
        if (!data.ok) {
          console.log(`  ⚠ Story ${i + 1} image send failed: ${JSON.stringify(data)}`);
        }
      } catch (err) {
        console.log(`  ⚠ Story ${i + 1} image send error: ${err.message}`);
      }
    }
  }
}

async function sendTelegramVideo(videoUrl) {
  // Download video then send as document
  const videoRes = await fetch(videoUrl);
  if (!videoRes.ok) {
    console.error(`  Failed to download video: ${videoRes.status}`);
    return null;
  }
  const videoBuffer = Buffer.from(await videoRes.arrayBuffer());
  const tmpPath = path.join(DATA_DIR, 'latest-briefing.mp4');
  fs.writeFileSync(tmpPath, videoBuffer);
  console.log(`  Downloaded video: ${(videoBuffer.length / 1024 / 1024).toFixed(1)}MB`);

  // Send via Telegram sendVideo
  const form = new FormData();
  form.append('chat_id', ALEX_CHAT_ID);
  form.append('video', new Blob([videoBuffer]), 'vivo-briefing.mp4');
  form.append('caption', `🎬 VIVO — ${new Date().toISOString().slice(0, 10)}`);

  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  let lastData = null;
  for (const chat_id of targets) {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
      method: 'POST',
      body: (() => {
        const f = new FormData();
        f.append('chat_id', chat_id);
        f.append('caption', 'VIVO Daily');
        f.append('video', new Blob([videoBuffer]), 'vivo-briefing.mp4');
        return f;
      })(),
    });
    const data = await res.json();
    lastData = data;
    if (!data.ok) console.error(`  Telegram sendVideo failed:`, JSON.stringify(data));
  }
  return lastData;
}

// ── Main ─────────────────────────────────────────────────────────────────

// ── QA Validation (before Telegram delivery) ─────────────────────────────

async function step5_validateVideoQA(videoPath) {
  console.log('  Step 5: Running QA validation...');

  return new Promise((resolve) => {
    const qaProcess = spawn('node', [path.join(__dirname, 'vivo-qa-subagent.mjs'), videoPath]);
    let output = '';

    qaProcess.stdout.on('data', (data) => {
      output += data.toString();
      process.stdout.write(data);
    });

    qaProcess.stderr.on('data', (data) => {
      output += data.toString();
      process.stderr.write(data);
    });

    qaProcess.on('close', (code) => {
      resolve({
        passed: code === 0,
        code,
        output,
      });
    });
  });
}

function logQAResult(today, passed, details) {
  const qaLogDir = path.join(DATA_DIR, 'qa-logs');
  fs.mkdirSync(qaLogDir, { recursive: true });
  const qaLogPath = path.join(qaLogDir, `${today}.json`);

  fs.writeFileSync(qaLogPath, JSON.stringify({
    date: today,
    timestamp: new Date().toISOString(),
    passed,
    details,
  }, null, 2));

  return qaLogPath;
}

function getQAPassRate() {
  const qaLogDir = path.join(DATA_DIR, 'qa-logs');
  if (!fs.existsSync(qaLogDir)) return { total: 0, passed: 0, rate: 0 };

  const files = fs.readdirSync(qaLogDir).filter(f => f.endsWith('.json'));
  let passCount = 0;

  files.forEach(f => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(qaLogDir, f), 'utf8'));
      if (data.passed) passCount++;
    } catch (_) {}
  });

  const rate = files.length > 0 ? (passCount / files.length * 100).toFixed(1) : 0;
  return { total: files.length, passed: passCount, rate };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const skipGather = process.argv.includes('--skip-gather');
  const dryRun = process.argv.includes('--dry-run');
  const skipQA = process.argv.includes('--skip-qa');
  const skipMarble = process.argv.includes('--skip-marble');
  const today = new Date().toISOString().slice(0, 10);

  console.log(`\nVIVO Briefing Pipeline — ${today}`);
  console.log('─'.repeat(40));

  // Step 0: Gather context (unless --skip-gather)
  if (!skipGather) {
    console.log('  Step 0: Gathering context...');
    try {
      execSync('node gather-context.mjs --local-only', { cwd: __dirname, stdio: 'inherit', timeout: 30000 });
    } catch (err) {
      console.error('  Context gathering failed:', err.message);
    }
  }

  // Load context
  const contextPath = path.join(DATA_DIR, 'last-context.json');
  if (!fs.existsSync(contextPath)) {
    console.error('No context file found. Run gather-context.mjs first.');
    process.exit(1);
  }
  const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  console.log(`  Context loaded: ${(JSON.stringify(context).length / 1024).toFixed(1)}KB`);

  // Pipeline
  const insights = await step1_extractInsights(context);
  console.log(`  → ${insights.length} insights extracted`);

  const editorial = await step2_editorialDecision(insights, skipMarble, context);
  console.log(`  → ${editorial.selected?.length || 0} selected, ${editorial.rejected?.length || 0} rejected`);

  // CRITICAL ERROR CHECK: If no stories selected and no fallback error, alert Alex
  if (!editorial.selected || editorial.selected.length === 0) {
    const errorMsg = editorial.error ? `VIVO Pipeline Error: ${editorial.error}` : 'VIVO Pipeline: No stories selected (empty insights)';
    console.error(`\n⚠️  ${errorMsg}\n`);
    console.error(`   Insights extracted: ${insights.length}`);
    console.error(`   Selected: ${editorial.selected?.length || 0}`);
    console.error(`   Context available: news=${context.sections?.news?.signals?.length || 0} signals`);

    try {
      const alertText = `⚠️ *VIVO Pipeline Alert* — ${today}\n\n${errorMsg}\n\nInsights: ${insights.length}\nSelected: 0\nNews signals: ${context.sections?.news?.signals?.length || 0}\n\nCheck: briefing/last-context.json`;
      await sendTelegram(alertText);
      console.log('  ✓ Alert sent to Alex');
    } catch (err) {
      console.error('  Failed to send alert:', err.message);
    }

    process.exit(1);
  }

  // Step 2.5: KG Reaction Simulation (Betta Swarm) — optional quality gate
  const enableKGReactions = process.env.VIVO_KG_REACTIONS === 'true' || process.argv.includes('--kg-reactions');
  let validatedEditorial = editorial;
  if (enableKGReactions) {
    const cloneProfilePath = path.join(DATA_DIR, 'clone-profiles.json');
    try {
      validatedEditorial = await simulateKGReactions(editorial.selected, editorial.rejected, cloneProfilePath);
      console.log(`  → Quality gate: ${validatedEditorial.selected?.length || 0} passed, ${validatedEditorial.rejected?.length || 0} failed`);
    } catch (err) {
      console.log(`  ⚠ KG reaction simulation failed (${err.message}), using Prism scores only`);
      validatedEditorial = editorial;
    }
  }

  // Generate per-story images (Step 3c)
  let storyImages = [];
  if (!dryRun && !process.argv.includes('--no-story-images')) {
    storyImages = await step3c_generatePerStoryImages(validatedEditorial);
  }

  // Generate hero background image (Step 3b)
  let heroImageData = null;
  if (!dryRun && !process.argv.includes('--no-hero-image')) {
    heroImageData = await step3b_generateHeroImage(validatedEditorial);
    if (heroImageData) {
      console.log(`  ✓ Hero image generated`);
    }
  }

  const script = await step3_generateScript(validatedEditorial);
  const wordCount = script.split(/\s+/).length;
  console.log(`  → Script: ${wordCount} words (~${Math.round(wordCount / 2.5)}s)`);

  // Save daily insights
  fs.mkdirSync(INSIGHTS_DIR, { recursive: true });
  const insightsPath = path.join(INSIGHTS_DIR, `${today}.json`);
  fs.writeFileSync(insightsPath, JSON.stringify({
    date: today,
    generated_at: new Date().toISOString(),
    insights,
    editorial: validatedEditorial,
    script,
    word_count: wordCount,
    hero_image: heroImageData,
  }, null, 2));
  console.log(`  Saved: ${insightsPath}`);

  // Generate video (if GPU server is available)
  const skipVideo = process.argv.includes('--text-only');
  let videoResult = null;
  let qaPassedForVideo = false;

  if (!dryRun && !skipVideo) {
    // Use per-story generation to avoid Spark-TTS truncation on long scripts
    // Explicitly enable per-story by default; opt-out only with VIVO_PER_STORY=false
    const usePerStory = process.env.VIVO_PER_STORY !== 'false';
    console.log(`  🎬 Video generation: ${usePerStory ? 'per-story' : 'monolithic'} mode`);

    if (usePerStory) {
      console.log(`  → Activating splitScriptPerStory() for ${validatedEditorial?.selected?.length || 10} stories...`);
      videoResult = await step4_generateVideoPerStory(script, validatedEditorial, heroImageData);
    } else {
      console.log(`  → Using monolithic single-clip generation`);
      videoResult = await step4_generateVideo(script, heroImageData);
    }
  }

  // QA validation for video (if generated and not skipped)
  if (!dryRun && !skipQA && videoResult?.status === 'ok' && videoResult?.video_url) {
    const videoPath = path.join(DATA_DIR, 'latest-briefing.mp4');
    if (fs.existsSync(videoPath)) {
      const qaResult = await step5_validateVideoQA(videoPath);
      qaPassedForVideo = qaResult.passed;
      logQAResult(today, qaResult.passed, { code: qaResult.code, output: qaResult.output });

      if (!qaResult.passed) {
        console.log(`\n  ⚠️  QA validation failed — blocking Telegram video delivery (text fallback will be sent)`);
        videoResult = null; // Force text-only delivery
      } else {
        console.log(`\n  ✅ QA validation passed`);
      }
    }
  } else if (!dryRun && videoResult?.status === 'ok' && videoResult?.video_url && skipQA) {
    console.log('  [Skipping QA validation]');
    logQAResult(today, null, { skipped: true });
  }

  // Send via Telegram
  if (dryRun) {
    console.log('\n  [DRY RUN] Would send:\n');
    console.log(script);
  } else if (videoResult?.status === 'ok' && videoResult?.video_url && qaPassedForVideo) {
    console.log('  Sending video to Telegram...');
    await sendTelegramVideo(videoResult.video_url);
    // Send per-story images
    await sendTelegramStoryImages(storyImages, editorial);
    // Also send text as caption/fallback
    const telegramText = `🎙 *VIVO — ${today}*\n\n${script}`;
    await sendTelegram(telegramText);
    console.log('  ✅ Video + images + text delivered to Alex');
  } else {
    console.log('  Sending text briefing to Telegram (no video)...');
    // Send per-story images
    await sendTelegramStoryImages(storyImages, editorial);
    const telegramText = `🎙 *VIVO — ${today}*\n\n${script}`;
    await sendTelegram(telegramText);
    console.log('  ✅ Images + text delivered to Alex');
  }

  // Report QA pass rate
  const qaStats = getQAPassRate();
  if (qaStats.total > 0) {
    console.log(`\n  📊 QA Pass Rate: ${qaStats.passed}/${qaStats.total} (${qaStats.rate}%)`);
  }

  // Send per-story reactions (if we have selected insights)
  if (!dryRun && editorial.selected?.length > 0) {
    console.log('\n  📨 Sending per-story reactions...');
    try {
      const sendStoryPath = path.join(__dirname, 'send-story-reactions.mjs');
      execSync(`node "${sendStoryPath}" "${today}"`, { stdio: 'inherit', cwd: __dirname });
      console.log('  ✅ Story reactions sent (👍 More / 👎 Less buttons)');
    } catch (err) {
      console.error(`  ⚠ Story reactions failed: ${err.message}`);
    }
  }

  // Process feedback from previous day for evolution engine
  if (!dryRun) {
    console.log('\n  🧬 Processing feedback for evolution...');
    try {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      await processFeedbackToEvolution(yesterday);
      console.log('  ✅ Evolution feedback processed');
    } catch (err) {
      console.log(`  ⚠ Evolution feedback failed: ${err.message}`);
    }
  }

  console.log('\nDone.');
}

main().catch(err => {
  console.error('Pipeline failed:', err);
  process.exit(1);
});
