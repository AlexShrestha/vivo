import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const VAULT_URL = 'http://localhost:4876';
const REGISTRY_PATH = join(__dirname, 'source-registry.json');

function loadRegistry() {
  const raw = readFileSync(REGISTRY_PATH, 'utf-8');
  return JSON.parse(raw);
}

function mapTagsToSources(interestTags, registry) {
  const seen = new Set();
  const results = [];

  for (const tag of interestTags) {
    const normalizedTag = tag.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    // Try exact match first, then partial match
    const matchKey = Object.keys(registry).find(
      k => k === normalizedTag || normalizedTag.includes(k) || k.includes(normalizedTag)
    );
    if (!matchKey) continue;

    for (const source of registry[matchKey]) {
      if (!seen.has(source.url)) {
        seen.add(source.url);
        results.push({ ...source, topic_tag: matchKey });
      }
    }
  }

  return results;
}

function getFallbackSources(registry) {
  const fallbackTags = ['tech', 'ai', 'business', 'health', 'productivity'];
  const seen = new Set();
  const results = [];

  for (const tag of fallbackTags) {
    const sources = registry[tag] ?? [];
    for (const source of sources) {
      if (!seen.has(source.url) && results.length < 5) {
        seen.add(source.url);
        results.push({ ...source, topic_tag: tag });
      }
    }
    if (results.length >= 5) break;
  }

  return results;
}

export async function selectSourcesForUser(userId) {
  const registry = loadRegistry();

  let interestTags = [];
  try {
    const qs = userId ? `?user_id=${encodeURIComponent(userId)}` : '';
    const response = await fetch(`${VAULT_URL}/vivo/editorial-context${qs}`, {
      signal: AbortSignal.timeout(5000)
    });

    if (!response.ok) {
      throw new Error(`Vault returned status ${response.status}`);
    }

    const payload = await response.json();
    if (!payload.ok || !payload.data?.interests_ranked) {
      throw new Error('Invalid vault response');
    }

    interestTags = payload.data.interests_ranked.map(item => item.topic);
    console.log(`[kgSourceSelector] Got ${interestTags.length} interest tags from vault:`, interestTags);
  } catch (err) {
    console.warn(`[kgSourceSelector] Vault unreachable or error (${err.message}), using fallback sources`);
    const fallback = getFallbackSources(registry);
    console.log('[kgSourceSelector] Fallback sources:', fallback.map(s => `${s.name} [${s.topic_tag}]`));
    return fallback;
  }

  const sources = mapTagsToSources(interestTags, registry);

  if (sources.length === 0) {
    console.warn('[kgSourceSelector] No sources matched interest tags, using fallback');
    return getFallbackSources(registry);
  }

  console.log(`[kgSourceSelector] Selected ${sources.length} sources for user ${userId}:`);
  sources.forEach(s => console.log(`  - ${s.name} [${s.topic_tag}] ${s.url}`));
  return sources;
}

// Test run when executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const testUserId = process.argv[2] || 'local';
  console.log(`\n=== kgSourceSelector test run (userId: ${testUserId}) ===\n`);
  selectSourcesForUser(testUserId)
    .then(sources => {
      console.log(`\nResult: ${sources.length} sources`);
      console.log(JSON.stringify(sources, null, 2));
    })
    .catch(err => {
      console.error('Error:', err);
      process.exit(1);
    });
}
