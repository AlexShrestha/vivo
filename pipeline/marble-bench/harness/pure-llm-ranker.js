/**
 * Pure-LLM ranker — control baseline for "does Marble actually add value over
 * just asking the LLM directly?".
 *
 * Given a user's history items and a list of candidates, asks the LLM to rank
 * the candidates by likelihood the user will engage. Returns a score array
 * (higher = better) compatible with the existing metrics.
 *
 * No KG, no embeddings, no clones — just one LLM call per impression.
 */

import { createLLM } from './llm-clients.js';

let _shared = null;

/**
 * Get a memoized LLM function for ranking. Honors LLM_PROVIDER env.
 */
function getRankerLLM() {
  if (!_shared) _shared = createLLM();
  return _shared;
}

/**
 * Truncate a title/story to keep prompts bounded.
 * @param {string} s
 * @param {number} max
 */
function trim(s, max = 120) {
  if (!s) return '';
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

/**
 * Try to parse the first JSON array from text. Returns null on failure.
 * Tolerant of code-fenced output (```json ... ```).
 * @param {string} text
 */
function extractIndexArray(text) {
  if (!text) return null;
  const match = text.match(/\[[\s\S]*?\]/);
  if (!match) return null;
  try {
    const arr = JSON.parse(match[0]);
    if (!Array.isArray(arr)) return null;
    return arr.map(Number).filter((n) => Number.isFinite(n));
  } catch {
    return null;
  }
}

/**
 * Ask the LLM to rank candidates. Returns a score array aligned with
 * `candidates` (same order, higher = more likely click).
 *
 * @param {Object} args
 * @param {Array<{title?: string, story?: string}>} args.historyItems
 * @param {Array<{title?: string, story?: string}>} args.candidates
 * @param {(prompt: string, opts?: Object) => Promise<string>} [args.llm]
 *   Optional override; defaults to the shared provider from createLLM().
 * @param {number} [args.maxTokens=2048]
 * @returns {Promise<number[]>} Score array, length === candidates.length.
 *   Returns all-zeros if the LLM response can't be parsed.
 */
export async function pureLLMRankScores({
  historyItems,
  candidates,
  llm = null,
  maxTokens = 2048,
}) {
  const fn = llm || getRankerLLM();

  const histText = historyItems.length
    ? historyItems.map((h, i) => `${i + 1}. ${trim(h.title || h.story)}`).join('\n')
    : '(no history)';

  const candText = candidates.map((c, i) => `${i + 1}. ${trim(c.title || c.story)}`).join('\n');

  const prompt = `You are ranking content for a user based on their history.

User's history (items they engaged with positively):
${histText}

Candidates to rank:
${candText}

Rank the ${candidates.length} candidates from most likely to least likely the user will engage with, given their history. Return ONLY a JSON array of candidate numbers (1-${candidates.length}) in ranked order — most likely first.

Example for 5 candidates: [3,1,5,2,4]

Return ONLY the JSON array. No explanation, no code fences.`;

  let text;
  try {
    text = await fn(prompt, { maxTokens });
  } catch {
    // LLM failure → return zero scores; metric will be ~random
    return new Array(candidates.length).fill(0);
  }

  const indices = extractIndexArray(text);
  if (!indices || indices.length === 0) {
    return new Array(candidates.length).fill(0);
  }

  // Translate ranked-index list to score array.
  // Position 0 in indices = best, position last = worst.
  // Score for candidate i = (n - rank_position) when present, else 0.
  const n = candidates.length;
  const scores = new Array(n).fill(0);
  for (let rank = 0; rank < indices.length; rank++) {
    const idx = indices[rank] - 1; // 1-based → 0-based
    if (idx >= 0 && idx < n) {
      // If duplicates, only the first occurrence wins (don't overwrite higher score)
      if (scores[idx] === 0) scores[idx] = n - rank;
    }
  }
  return scores;
}
