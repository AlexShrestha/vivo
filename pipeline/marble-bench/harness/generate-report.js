/**
 * Consolidate all JSON result files under results/ into a single summary.
 *
 * Output: results/summary-<timestamp>.json + a human-readable markdown report.
 *
 * Usage:
 *   node harness/generate-report.js
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

const RESULTS_DIR = path.resolve(process.cwd(), 'results');

function log(msg) { console.log(msg); }

async function main() {
  const files = (await fsp.readdir(RESULTS_DIR))
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(RESULTS_DIR, f));

  const byDataset = {};
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(await fsp.readFile(file, 'utf-8'));
    } catch {
      continue;
    }
    if (!data.dataset) continue;
    const key = data.dataset;
    if (!byDataset[key]) byDataset[key] = [];
    byDataset[key].push({ file: path.basename(file), ...data });
    // Keep only the most recent per dataset for the summary view
    byDataset[key].sort((a, b) => (a.file < b.file ? 1 : -1));
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const summary = {
    generatedAt: new Date().toISOString(),
    datasetCount: Object.keys(byDataset).length,
    datasets: {},
  };

  const mdLines = [`# Marble benchmark report`, ``, `Generated: ${new Date().toISOString()}`, ''];

  for (const [dataset, runs] of Object.entries(byDataset)) {
    const latest = runs[0];
    const d = {
      latestFile: latest.file,
      runs: runs.length,
      passCriteria: latest.passCriteria || null,
      config: latest.config || null,
    };
    // Pull out a compact headline metric per dataset type
    if (latest.aggregate?.marble) {
      d.headlineMetric = { marble_ndcg10: latest.aggregate.marble.ndcg10, marble_auc: latest.aggregate.marble.auc };
    } else if (latest.curve) {
      d.headlineMetric = {
        k1_ndcg10: latest.curve.k1?.ndcg10,
        k20_ndcg10: latest.curve.k20?.ndcg10,
      };
    } else if (latest.byCategory) {
      d.headlineMetric = Object.fromEntries(
        Object.entries(latest.byCategory).map(([cat, v]) => [cat, v.aggregate?.k20?.marble?.ndcg10 ?? null]),
      );
    } else if (latest.meanBefore != null) {
      d.headlineMetric = { meanBefore: latest.meanBefore, meanAfter: latest.meanAfter, improvedPct: latest.improvedPct };
    }
    summary.datasets[dataset] = d;

    mdLines.push(`## ${dataset}`);
    mdLines.push('');
    mdLines.push(`Latest: \`${latest.file}\`  Runs: ${runs.length}`);
    mdLines.push('');
    if (latest.passCriteria) {
      mdLines.push(`**Pass criteria:**`);
      for (const [k, v] of Object.entries(latest.passCriteria)) {
        mdLines.push(`- ${v ? '✅' : '❌'} ${k}`);
      }
      mdLines.push('');
    }
    if (d.headlineMetric) {
      mdLines.push(`**Headline:** \`${JSON.stringify(d.headlineMetric)}\``);
      mdLines.push('');
    }
  }

  const jsonPath = path.join(RESULTS_DIR, `summary-${timestamp}.json`);
  const mdPath = path.join(RESULTS_DIR, `summary-${timestamp}.md`);
  await fsp.writeFile(jsonPath, JSON.stringify(summary, null, 2));
  await fsp.writeFile(mdPath, mdLines.join('\n'));
  log(`Wrote ${jsonPath}`);
  log(`Wrote ${mdPath}`);
  log('');
  log(mdLines.join('\n'));
}

main().catch((err) => {
  console.error('Report generation failed:', err);
  process.exit(1);
});
