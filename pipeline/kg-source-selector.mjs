/**
 * kg-source-selector.mjs
 *
 * Takes a KG profile from vivo-user-profile-vault and returns
 * a dynamic source config — subreddits + RSS feeds — derived
 * from the user's actual interest graph.
 *
 * No hardcoded interests. If the KG says the user cares about
 * ultra running and logistics, those are the sources that fire.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REGISTRY_PATH = path.join(__dirname, 'sources-registry.json');

function loadRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  } catch (err) {
    console.warn('[kg-source-selector] Registry not found, using defaults:', err.message);
    return { tags: {}, _defaults: { subreddits: ['technology', 'startups'], rss: [] } };
  }
}

/**
 * Extract interest tags from the KG profile payload.
 * Handles multiple possible shapes from vivo-user-profile-vault.
 */
function extractTags(kgProfile) {
  if (!kgProfile) return [];

  const tags = new Set();
  const ctx = kgProfile.profile_context || kgProfile.data || kgProfile;

  // Direct interest array
  if (Array.isArray(ctx.interests)) {
    for (const i of ctx.interests) {
      const tag = typeof i === 'string' ? i : i.tag || i.name || i.topic;
      if (tag) tags.add(tag.toLowerCase().replace(/[^a-z0-9_]/g, ''));
    }
  }

  // Domain/topic arrays (alternate shapes)
  if (Array.isArray(ctx.domains)) {
    for (const d of ctx.domains) tags.add(d.toLowerCase());
  }

  if (Array.isArray(ctx.topics)) {
    for (const t of ctx.topics) tags.add(t.toLowerCase());
  }

  // KG belief nodes (e.g. from new Marble architecture)
  if (Array.isArray(ctx.beliefs)) {
    for (const b of ctx.beliefs) {
      if (b.topic) tags.add(b.topic.toLowerCase());
      if (b.category) tags.add(b.category.toLowerCase());
    }
  }

  // Identity nodes
  if (Array.isArray(ctx.identities)) {
    for (const id of ctx.identities) {
      if (id.role) tags.add(id.role.toLowerCase());
      if (id.archetype) tags.add(id.archetype.toLowerCase());
    }
  }

  // Preference nodes
  if (Array.isArray(ctx.preferences)) {
    for (const p of ctx.preferences) {
      if (p.domain) tags.add(p.domain.toLowerCase());
    }
  }

  // Venture/project keywords (Alex-specific fallback)
  if (ctx.ventures || ctx.projects) {
    const ventures = ctx.ventures || ctx.projects || [];
    for (const v of (Array.isArray(ventures) ? ventures : [ventures])) {
      const name = typeof v === 'string' ? v : v.name || '';
      if (name.toLowerCase().includes('shopify') || name.toLowerCase().includes('aharoll')) {
        tags.add('shopify');
        tags.add('ecommerce');
      }
      if (name.toLowerCase().includes('logistic') || name.toLowerCase().includes('rail')) {
        tags.add('logistics');
        tags.add('china');
      }
      if (name.toLowerCase().includes('ios') || name.toLowerCase().includes('boo')) {
        tags.add('ios');
      }
    }
  }

  return [...tags];
}

/**
 * Build the source config for a given KG profile.
 * Returns { subreddits: string[], rssFeeds: string[] }
 */
export function buildSourceConfig(kgProfile) {
  const registry = loadRegistry();
  const tags = extractTags(kgProfile);

  console.log('[kg-source-selector] KG tags detected:', tags.length > 0 ? tags.join(', ') : 'none — using defaults');

  const subreddits = new Set();
  const rssFeeds = new Set();

  if (tags.length === 0) {
    // No KG data → fall back to defaults
    for (const s of registry._defaults.subreddits) subreddits.add(s);
    for (const r of registry._defaults.rss) rssFeeds.add(r);
    return { subreddits: [...subreddits], rssFeeds: [...rssFeeds], tags: [] };
  }

  for (const tag of tags) {
    const entry = registry.tags[tag];
    if (entry) {
      for (const s of (entry.subreddits || [])) subreddits.add(s);
      for (const r of (entry.rss || [])) rssFeeds.add(r);
    }
  }

  // Always include a few defaults so no user gets zero news
  for (const s of registry._defaults.subreddits) subreddits.add(s);

  // Cap to avoid overwhelming the pipeline
  const subredditList = [...subreddits].slice(0, 15);
  const rssFeedList = [...rssFeeds].slice(0, 10);

  console.log(`[kg-source-selector] Selected ${subredditList.length} subreddits, ${rssFeedList.length} RSS feeds`);

  return { subreddits: subredditList, rssFeeds: rssFeedList, tags };
}

// Map Marble KG topic strings to registry tag keys
const MARBLE_TOPIC_TO_TAG = [
  { pattern: /llm|generative ai|language model/i, tags: ['ai'] },
  { pattern: /ai agent|orchestration/i, tags: ['ai', 'startups'] },
  { pattern: /entrepreneur|indie hack/i, tags: ['startups', 'saas'] },
  { pattern: /revenue|monetis/i, tags: ['saas', 'startups'] },
  { pattern: /saas|product build/i, tags: ['saas', 'product'] },
  { pattern: /growth market/i, tags: ['startups'] },
  { pattern: /shopify|e.?commerce/i, tags: ['shopify', 'ecommerce'] },
  { pattern: /cold email|outreach/i, tags: ['startups'] },
  { pattern: /coach|psychology/i, tags: ['health'] },
  { pattern: /fitness|biohack/i, tags: ['fitness', 'health'] },
  { pattern: /logistic|trade/i, tags: ['logistics', 'china'] },
  { pattern: /crypto|web3|blockchain/i, tags: ['crypto'] },
  { pattern: /ios|swift|mobile/i, tags: ['ios'] },
];

/**
 * Build source config from a Marble KG file (alex.json format)
 * @param {string} kgPath - Absolute path to Marble KG JSON file
 * @param {Object} options
 * @param {number} options.minWeight - Min interest weight (default 0.4)
 */
export function buildSourcesFromKGFile(kgPath, options = {}) {
  const { minWeight = 0.4 } = options;
  try {
    const kg = JSON.parse(fs.readFileSync(kgPath, 'utf8'));
    const interests = kg?.user?.interests || [];

    const registry = loadRegistry();
    const subreddits = new Set();
    const rssFeeds = new Set();
    const activeTags = new Set();

    for (const interest of interests) {
      if ((interest.weight || 0) < minWeight) continue;
      const topic = interest.topic || '';

      // Map to registry tags
      for (const { pattern, tags } of MARBLE_TOPIC_TO_TAG) {
        if (pattern.test(topic)) {
          for (const tag of tags) {
            activeTags.add(tag);
            const entry = registry.tags[tag];
            if (entry) {
              for (const s of (entry.subreddits || [])) subreddits.add(s);
              for (const r of (entry.rss || [])) rssFeeds.add(r);
            }
          }
        }
      }
    }

    // Always add defaults
    for (const s of (registry._defaults?.subreddits || [])) subreddits.add(s);

    const subredditList = [...subreddits].slice(0, 15);
    const rssFeedList = [...rssFeeds].slice(0, 10);

    console.log(`[kg-source-selector] Marble KG → tags: [${[...activeTags].join(', ')}]`);
    console.log(`[kg-source-selector] ${subredditList.length} subreddits, ${rssFeedList.length} RSS feeds`);

    return { subreddits: subredditList, rssFeeds: rssFeedList, tags: [...activeTags] };
  } catch (err) {
    console.warn('[kg-source-selector] Failed to load Marble KG:', err.message);
    return { subreddits: ['technology', 'startups'], rssFeeds: ['https://techcrunch.com/feed/'], tags: [] };
  }
}

export default buildSourceConfig;
