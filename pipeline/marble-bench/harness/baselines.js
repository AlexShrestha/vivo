/**
 * Baseline rankers. Each returns a score array (one per candidate) — higher
 * means more relevant. Harnesses rank candidates by descending score, then
 * feed the resulting label order to metrics.
 *
 * Baselines included:
 *   random      — coin flip per candidate
 *   popularity  — global click/rating count
 *   recency     — newer items ranked higher
 *   topicJaccard — Jaccard overlap between user history categories and candidate categories
 */

/**
 * @param {number} n Number of candidates
 * @param {() => number} [rng=Math.random]
 */
export function randomScores(n, rng = Math.random) {
  return Array.from({ length: n }, () => rng());
}

/**
 * @param {Array<{id: string}>} candidates
 * @param {Map<string, number>} popularityCounts - itemId → count
 */
export function popularityScores(candidates, popularityCounts) {
  return candidates.map((c) => popularityCounts.get(c.id) ?? 0);
}

/**
 * @param {Array<{timestamp?: number, publishedAt?: number}>} candidates
 */
export function recencyScores(candidates) {
  return candidates.map((c) => c.timestamp ?? c.publishedAt ?? 0);
}

/**
 * Jaccard overlap between two sets of category strings.
 * @param {Iterable<string>} a
 * @param {Iterable<string>} b
 */
export function jaccard(a, b) {
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Score candidates by category-Jaccard overlap against a user's history.
 *
 * @param {Array<{categories?: string[]}>} candidates
 * @param {string[]} userHistoryCategories - Flat list of categories the user has engaged with.
 */
export function topicJaccardScores(candidates, userHistoryCategories) {
  const userSet = new Set(userHistoryCategories);
  return candidates.map((c) => jaccard(userSet, c.categories ?? []));
}

/**
 * Tokenize a title/abstract into lowercase word tokens, stripping punctuation
 * and stopwords. Used for the text-Jaccard baseline on the MIND triplet data
 * (which doesn't carry category metadata).
 * @param {string} text
 */
export function tokenize(text) {
  if (!text) return [];
  const stop = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at',
    'for', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be',
    'been', 'being', 'it', 'this', 'that', 'these', 'those', 'has', 'have',
    'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'can',
    'may', 'might', 'must', 's', 't', 'i', 'we', 'you', 'he', 'she', 'they',
    'his', 'her', 'its', 'their', 'our', 'my', 'your', 'just', 'so', 'than',
    'then', 'out', 'up', 'down', 'over', 'about', 'into', 'like',
  ]);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stop.has(t));
}

/**
 * Text-Jaccard: tokenize each candidate's text and compute Jaccard against
 * the union of tokens from the user's history. Replaces category-Jaccard
 * for datasets (like MIND-HF) that don't ship categories.
 *
 * @param {Array<{story?: string, title?: string}>} candidates
 * @param {Array<{story?: string, title?: string}>} historyItems
 */
export function textJaccardScores(candidates, historyItems) {
  const userTokens = new Set();
  for (const h of historyItems) {
    for (const t of tokenize(h.story || h.title || '')) userTokens.add(t);
  }
  return candidates.map((c) => jaccard(userTokens, tokenize(c.story || c.title || '')));
}
