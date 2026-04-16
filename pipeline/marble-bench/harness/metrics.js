/**
 * Standard IR metrics. Inputs are always (relevance_labels, scores) pairs or
 * (sorted_labels_by_score) for rank-based metrics.
 *
 * All functions handle edge cases (empty inputs, all-zero labels) without throwing.
 */

/**
 * AUC via the rank-sum identity (Mann–Whitney U). Stable with ties: a tie between
 * a positive and a negative contributes 0.5.
 *
 * @param {number[]} labels - Binary labels aligned with `scores` (1 = relevant).
 * @param {number[]} scores - Ranking scores; higher is better.
 * @returns {number} AUC in [0, 1]. Returns 0.5 if all labels are the same class.
 */
export function auc(labels, scores) {
  if (labels.length !== scores.length) {
    throw new Error(`auc: labels (${labels.length}) and scores (${scores.length}) length mismatch`);
  }
  const n = labels.length;
  if (n === 0) return 0.5;

  const pos = [];
  const neg = [];
  for (let i = 0; i < n; i++) {
    if (labels[i] > 0) pos.push(scores[i]);
    else neg.push(scores[i]);
  }
  if (pos.length === 0 || neg.length === 0) return 0.5;

  // Sort all scores and assign average ranks (1-indexed). Ties share the mean of
  // their rank block.
  const indexed = scores.map((s, i) => ({ s, i })).sort((a, b) => a.s - b.s);
  const ranks = new Array(n);
  let j = 0;
  while (j < n) {
    let k = j;
    while (k + 1 < n && indexed[k + 1].s === indexed[j].s) k++;
    const avgRank = (j + k + 2) / 2; // (j+1 ... k+1) averaged
    for (let t = j; t <= k; t++) ranks[indexed[t].i] = avgRank;
    j = k + 1;
  }

  let rankSumPos = 0;
  for (let i = 0; i < n; i++) if (labels[i] > 0) rankSumPos += ranks[i];
  const u = rankSumPos - (pos.length * (pos.length + 1)) / 2;
  return u / (pos.length * neg.length);
}

/**
 * Mean Reciprocal Rank. For each query in `rankedLabelLists`, find the rank of
 * the first 1 and compute 1/rank; average across queries.
 *
 * @param {Array<number[]>} rankedLabelLists - Each inner array is labels sorted
 *   by model score (descending). 1 = relevant, 0 = not.
 * @returns {number} MRR in [0, 1].
 */
export function mrr(rankedLabelLists) {
  if (rankedLabelLists.length === 0) return 0;
  let sum = 0;
  let counted = 0;
  for (const labels of rankedLabelLists) {
    const idx = labels.findIndex((l) => l > 0);
    if (idx === -1) continue; // no relevant item — skip rather than penalize (per MIND convention)
    sum += 1 / (idx + 1);
    counted++;
  }
  return counted === 0 ? 0 : sum / counted;
}

/**
 * Normalized Discounted Cumulative Gain at K. Uses the standard gain = label,
 * discount = 1/log2(rank+1) formulation.
 *
 * @param {number[]} sortedLabels - Labels in model-predicted order (descending score).
 * @param {number} k - Cutoff. Capped at sortedLabels.length.
 * @returns {number} nDCG@k in [0, 1]. Returns 0 if no relevant items exist.
 */
export function ndcgAtK(sortedLabels, k) {
  const cutoff = Math.min(k, sortedLabels.length);
  if (cutoff === 0) return 0;

  let dcg = 0;
  for (let i = 0; i < cutoff; i++) {
    dcg += sortedLabels[i] / Math.log2(i + 2);
  }

  const idealOrder = [...sortedLabels].sort((a, b) => b - a);
  let idcg = 0;
  for (let i = 0; i < cutoff; i++) {
    idcg += idealOrder[i] / Math.log2(i + 2);
  }

  return idcg === 0 ? 0 : dcg / idcg;
}

/**
 * @param {number[]} sortedLabels
 * @param {number} k
 */
export function precisionAtK(sortedLabels, k) {
  const cutoff = Math.min(k, sortedLabels.length);
  if (cutoff === 0) return 0;
  let hits = 0;
  for (let i = 0; i < cutoff; i++) if (sortedLabels[i] > 0) hits++;
  return hits / cutoff;
}

/**
 * @param {number[]} sortedLabels
 * @param {number} k
 */
export function recallAtK(sortedLabels, k) {
  const totalRelevant = sortedLabels.reduce((acc, l) => acc + (l > 0 ? 1 : 0), 0);
  if (totalRelevant === 0) return 0;
  const cutoff = Math.min(k, sortedLabels.length);
  let hits = 0;
  for (let i = 0; i < cutoff; i++) if (sortedLabels[i] > 0) hits++;
  return hits / totalRelevant;
}

/**
 * Mean of a numeric array, skipping NaNs and nulls.
 * @param {Array<number|null>} values
 */
export function mean(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (clean.length === 0) return 0;
  return clean.reduce((a, b) => a + b, 0) / clean.length;
}

/**
 * Pretty-print a metrics object as aligned key: value lines.
 * @param {Object<string, number>} metrics
 * @param {number} [decimals=4]
 */
export function formatMetrics(metrics, decimals = 4) {
  const keys = Object.keys(metrics);
  const width = Math.max(...keys.map((k) => k.length));
  return keys.map((k) => `  ${k.padEnd(width)} : ${metrics[k].toFixed(decimals)}`).join('\n');
}
