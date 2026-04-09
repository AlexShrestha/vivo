/**
 * marble-editorial.mjs — Drop-in replacement for n8n editorial webhook
 *
 * Uses Marble InvestigativeCommittee (via CuriosityLoop) for personalized
 * story ranking. Vault data source: http://localhost:4876
 *
 * Replaces the old weight-based MarbleScorer/Marblism approach.
 */

import { InvestigativeCommittee } from '../../../../repos/marble/core/investigative-committee.js';
import { CuriosityLoop } from '../../../../repos/marble/core/curiosity-loop.js';
import { KnowledgeGraph } from '../../../../repos/marble/core/kg.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MARBLE_KG_PATH = new URL('../../../../repos/marble/data/kg/alex.json', import.meta.url).pathname;
const VAULT_BASE_URL = 'http://localhost:4876';

// Load vivo config for profile-based source mix
const VIVO_CONFIG_PATH = path.join(__dirname, '..', '..', 'configs', 'vivo.json');
let vivoConfig = {};
try {
  vivoConfig = JSON.parse(fs.readFileSync(VIVO_CONFIG_PATH, 'utf8'));
} catch {
  // Config not available, use defaults
}

/**
 * Search the vivo-user-profile-vault for a given query string.
 * Returns an array of result strings (empty on failure or vault offline).
 *
 * @param {string} query
 * @returns {Promise<string[]>}
 */
async function vaultSearch(query) {
  try {
    const res = await fetch(`${VAULT_BASE_URL}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: query })
    });
    if (!res.ok) return [];
    const envelope = await res.json();
    const answer = envelope?.data?.answer ?? envelope?.answer ?? '';
    return answer ? [answer] : [];
  } catch {
    return [];
  }
}

/**
 * Get source mix for a given user profile (or default).
 */
function getSourceMix(userProfile = null) {
  const defaultMix = vivoConfig.source_mix?.default || { news: 5, local_event: 3, product: 2 };
  if (userProfile && vivoConfig.source_mix?.user_profiles?.[userProfile]) {
    return vivoConfig.source_mix.user_profiles[userProfile];
  }
  return defaultMix;
}

/**
 * Select and rank stories using Marble InvestigativeCommittee + user KG.
 * Enforces story mix based on user profile (or default: 5 news + 3 events + 2 products).
 *
 * @param {Array} insights  - Raw insights from gather-context
 * @param {string} userId   - User ID for KG lookup (default: 'alex')
 * @param {Object} context  - Optional context (calendar, projects, mood, userProfile)
 * @returns {Object} { selected: rankedStories[], rejected: rejectedStories[] }
 */
export async function selectStoriesWithMarble(insights, userId = 'alex', context = {}) {
  const userProfile = context.userProfile || null;
  const profileMix = getSourceMix(userProfile);
  const mixByType = { news: profileMix.news, event: profileMix.local_event, product: profileMix.product };

  console.log('  📊 Marble editorial selection starting (InvestigativeCommittee)...');

  // Pre-filter: only include insights with valid source_urls and recent dates
  const validInsights = insights.filter(insight => {
    if (!insight.source_url || !insight.source_url.startsWith('http')) return false;
    if (insight.published_at) {
      const publishedDate = new Date(insight.published_at);
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      if (publishedDate < sevenDaysAgo) return false;
    }
    return true;
  });

  if (validInsights.length === 0) {
    console.log('  ⚠ No valid insights with source_urls for Marble editorial');
    return { selected: [], rejected: insights };
  }

  try {
    // Load user KnowledgeGraph
    const userKG = new KnowledgeGraph(MARBLE_KG_PATH);
    await userKG.load();

    // Initialize InvestigativeCommittee (LLM unused here — noop)
    const noopLLM = async () => '[]';
    const committee = new InvestigativeCommittee(userKG, noopLLM);

    // Build CuriosityLoop wrapping the committee
    const curiosityLoop = new CuriosityLoop(userKG, noopLLM);

    // Register vivo-user-profile-vault as a Marble data source
    curiosityLoop.registerDataSource(
      'vivo-user-profile-vault',
      async (query) => vaultSearch(query)
    );

    // Separate insights by story type
    const newsByType = {};
    validInsights.forEach(insight => {
      const storyType = insight.story_type || extractStoryType(insight.source_url);
      if (!newsByType[storyType]) newsByType[storyType] = [];
      newsByType[storyType].push(insight);
    });

    const mixLabel = `${mixByType.news} news + ${mixByType.event} events + ${mixByType.product} products`;
    console.log(`  → Categories: news=${(newsByType.news || []).length}, events=${(newsByType.event || []).length}, products=${(newsByType.product || []).length}`);
    console.log(`  → Using mix: ${mixLabel} [profile: ${userProfile || 'default'}]`);

    const selectedByType = {};
    const rejectedByType = {};

    for (const [storyType, typeInsights] of Object.entries(newsByType)) {
      const targetCount = mixByType[storyType] || 0;
      if (targetCount === 0 || typeInsights.length === 0) {
        rejectedByType[storyType] = typeInsights;
        selectedByType[storyType] = [];
        continue;
      }

      // Convert insights to stories format
      const stories = typeInsights.map((insight, index) => ({
        id: `${storyType}_${Date.now()}_${index}`,
        title: insight.headline || insight.insight?.slice(0, 100) || 'Untitled',
        summary: insight.insight || insight.summary || '',
        topics: extractTopics(insight),
        source: extractSource(insight.source_url),
        published_at: insight.published_at || new Date().toISOString(),
        url: insight.source_url,
        category: storyType,
        _originalInsight: insight
      }));

      console.log(`  → Scoring ${stories.length} ${storyType} stories against KG...`);

      // Score each story against the user KG via committee.scoreAgainstKG
      const scoredStories = stories.map(story => ({
        story,
        score: committee.scoreAgainstKG(story, userKG)
      }));

      // Rank by score descending
      scoredStories.sort((a, b) => b.score - a.score);

      const topN = scoredStories.slice(0, targetCount);
      const bottomN = scoredStories.slice(targetCount);

      selectedByType[storyType] = topN.map(({ story, score }) => ({
        ...story._originalInsight,
        marble_score: score,
        selection_reason: `KG relevance: ${score.toFixed(3)} (matched topics: ${story.topics.join(', ')})`,
        marble_story_id: story.id
      }));

      rejectedByType[storyType] = bottomN.map(({ story }) => story._originalInsight);

      if (topN.length > 0) {
        console.log(`  → Selected ${topN.length}/${targetCount} ${storyType}s (top score: ${topN[0].score.toFixed(3)}, title: ${topN[0].story.title.slice(0, 50)})`);
      }
    }

    const selected = [
      ...(selectedByType.news || []),
      ...(selectedByType.event || []),
      ...(selectedByType.product || [])
    ];

    const rejected = [
      ...(rejectedByType.news || []),
      ...(rejectedByType.event || []),
      ...(rejectedByType.product || []),
      ...insights.filter(i => !validInsights.includes(i))
    ];

    console.log(`  ✓ Marble editorial: ${selected.length} selected (${selectedByType.news?.length || 0} news, ${selectedByType.event?.length || 0} events, ${selectedByType.product?.length || 0} products), ${rejected.length} rejected`);
    return { selected, rejected };

  } catch (error) {
    console.error(`  ❌ Marble editorial failed: ${error.message}`);
    console.error(`  Falling back to unscored category-enforced selection...`);

    const byType = {};
    validInsights.forEach(insight => {
      const storyType = insight.story_type || extractStoryType(insight.source_url);
      if (!byType[storyType]) byType[storyType] = [];
      byType[storyType].push(insight);
    });

    const fallbackSelected = [
      ...(byType.news || []).slice(0, mixByType.news),
      ...(byType.event || []).slice(0, mixByType.event),
      ...(byType.product || []).slice(0, mixByType.product)
    ];

    return {
      selected: fallbackSelected,
      rejected: validInsights.filter(i => !fallbackSelected.includes(i))
        .concat(insights.filter(i => !validInsights.includes(i)))
    };
  }
}

/**
 * Test: score 3 dummy stories and return a ranked array with scores.
 * Demonstrates InvestigativeCommittee + KG scoring pipeline end-to-end.
 *
 * @returns {Promise<Array<{ rank: number, title: string, score: number, topics: string[] }>>}
 */
export async function testScoring() {
  const dummyInsights = [
    {
      headline: 'OpenAI releases GPT-5 with breakthrough capabilities',
      insight: 'New AI model achieves state-of-the-art on all benchmarks using machine learning',
      source_url: 'https://techcrunch.com/openai-gpt5',
      published_at: new Date().toISOString(),
      story_type: 'news'
    },
    {
      headline: 'Local tech meetup this Friday — founders and developers welcome',
      insight: 'Community networking event for startup founders, engineers, and developers in SF',
      source_url: 'https://meetup.com/sf-tech-founders',
      published_at: new Date().toISOString(),
      story_type: 'event'
    },
    {
      headline: 'ReviewBot: AI-powered code review automation tool launches',
      insight: 'New productivity platform integrates with GitHub to automate code review workflows',
      source_url: 'https://producthunt.com/posts/reviewbot',
      published_at: new Date().toISOString(),
      story_type: 'product'
    }
  ];

  const { selected, rejected } = await selectStoriesWithMarble(dummyInsights, 'alex', {});

  const allScored = [
    ...selected.map(s => ({ ...s, _ranked: true })),
    ...rejected.map(s => ({ ...s, _ranked: false }))
  ];

  return allScored
    .sort((a, b) => (b.marble_score || 0) - (a.marble_score || 0))
    .map((s, i) => ({
      rank: i + 1,
      title: s.headline || 'Untitled',
      score: s.marble_score ?? 0,
      topics: extractTopics(s),
      selected: s._ranked
    }));
}

// ── Helper functions ──────────────────────────────────────────────────────────

function extractStoryType(sourceUrl) {
  if (!sourceUrl) return 'news';
  const url = sourceUrl.toLowerCase();
  if (url.includes('eventbrite') || url.includes('meetup') || url.includes('event')) return 'event';
  if (url.includes('product') || url.includes('hunt') || url.includes('tool')) return 'product';
  return 'news';
}

function extractTopics(insight) {
  const text = `${insight.headline || ''} ${insight.insight || ''} ${insight.summary || ''}`.toLowerCase();
  const topics = [];

  const topicPatterns = {
    'AI': /\b(ai|artificial intelligence|machine learning|llm|gpt|claude|openai|anthropic)\b/i,
    'startups': /\b(startup|vc|funding|investment|seed|series|venture)\b/i,
    'tech': /\b(tech|technology|software|hardware|mobile|web|app)\b/i,
    'crypto': /\b(crypto|bitcoin|ethereum|blockchain|web3|defi|nft)\b/i,
    'business': /\b(business|company|ceo|revenue|profit|market|growth)\b/i,
    'productivity': /\b(productivity|efficiency|workflow|automation|tools)\b/i,
    'creator': /\b(creator|content|influencer|youtube|tiktok|instagram)\b/i
  };

  for (const [topic, pattern] of Object.entries(topicPatterns)) {
    if (pattern.test(text)) topics.push(topic);
  }

  return topics.length > 0 ? topics : ['general'];
}

function extractSource(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    const hostname = url.hostname.replace(/^www\./, '');

    const sourceMap = {
      'techcrunch.com': 'TechCrunch',
      'hackernews.com': 'Hacker News',
      'ycombinator.com': 'Hacker News',
      'reddit.com': 'Reddit',
      'twitter.com': 'Twitter',
      'x.com': 'Twitter',
      'linkedin.com': 'LinkedIn',
      'medium.com': 'Medium',
      'substack.com': 'Substack',
      'github.com': 'GitHub'
    };

    return sourceMap[hostname] || hostname;
  } catch {
    return 'unknown';
  }
}
