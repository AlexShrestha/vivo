/**
 * Conversation ingestion benchmark — Priority 3.
 *
 * Tests Marble.ingestConversations() — the unique moat. Runs the miner over a
 * user-supplied ChatGPT/Claude export, extracts all belief/preference/identity
 * nodes, samples 20 at random, and emits a CSV you rate offline 1–5.
 *
 * Pass criteria (evaluated by you after rating):
 *   - Average accuracy ≥ 3.5 / 5
 *   - ≥ 70% recognizable beliefs/prefs
 *   - No hallucinated facts
 *
 * Usage:
 *   CONVERSATION_EXPORT_PATH=/path/to/conversations.json \
 *     node harness/run-conversation-ingestion.js
 *   node harness/run-conversation-ingestion.js --input ./my-export.json --sample 20
 */

import 'dotenv/config';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { buildMarble, disposeMarble } from './marble-factory.js';

const argv = process.argv.slice(2);
function getArg(name, fallback = null) {
  const idx = argv.indexOf(name);
  if (idx === -1) return fallback;
  return argv[idx + 1] ?? null;
}

const INPUT = getArg('--input') || process.env.CONVERSATION_EXPORT_PATH;
const SAMPLE = Number(getArg('--sample', '20'));

function log(msg) { console.log(msg); }

function makeRng(seed = 777) {
  let s = seed >>> 0;
  return function rng() {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Walk the KG (after ingestion) and collect belief/preference/identity nodes.
 * Marble's KG schema uses typed node lists; we defensively probe several
 * common shapes so this works across KG revisions.
 */
function collectExtractedNodes(kg) {
  const out = [];
  const pushAll = (arr, type) => {
    if (!Array.isArray(arr)) return;
    for (const node of arr) {
      out.push({
        type,
        text: node.statement || node.title || node.value || node.name || node.text || JSON.stringify(node).slice(0, 200),
        confidence: node.confidence ?? node.strength ?? node.affinity ?? null,
        source: node.source || node.evidence || null,
        raw: node,
      });
    }
  };

  const user = kg.user || {};
  pushAll(user.beliefs, 'belief');
  pushAll(user.preferences, 'preference');
  pushAll(user.identities, 'identity');
  pushAll(user.opinions, 'opinion');
  pushAll(user.entities, 'entity');

  // Some schemas use top-level node tables.
  if (kg.beliefs) pushAll(Object.values(kg.beliefs), 'belief');
  if (kg.preferences) pushAll(Object.values(kg.preferences), 'preference');
  if (kg.identities) pushAll(Object.values(kg.identities), 'identity');

  return out;
}

async function main() {
  if (!INPUT) {
    console.error('Provide --input path/to/export.json or set CONVERSATION_EXPORT_PATH.');
    console.error('Supported: ChatGPT export (conversations.json) or generic [{role, content}] arrays.');
    process.exit(1);
  }
  const exportPath = path.resolve(INPUT);
  try {
    await fsp.access(exportPath);
  } catch {
    console.error(`File not found: ${exportPath}`);
    process.exit(1);
  }

  log(`\n╭─ Conversation ingestion benchmark ${'─'.repeat(30)}`);
  log(`│  input: ${exportPath}`);
  log(`│  sample: ${SAMPLE} extracted nodes for human evaluation`);
  log(`╰${'─'.repeat(60)}\n`);

  const t0 = performance.now();

  const storage = path.resolve(process.cwd(), `data/conv-kg-${Date.now()}.json`);
  const marble = await buildMarble({
    withLLM: true,
    withEmbeddings: true,
    storage,
  });

  log('Running Marble.ingestConversations()...');
  let ingestStats = null;
  try {
    ingestStats = await marble.ingestConversations(exportPath, {
      onProgress: (p) => {
        if (p && typeof p === 'object') {
          process.stdout.write(`\r  ${p.stage || ''} ${p.processed ?? ''}/${p.total ?? ''}`.padEnd(60));
        }
      },
    });
    process.stdout.write('\r' + ' '.repeat(60) + '\r');
  } catch (err) {
    log(`ingestConversations() threw: ${err.message}`);
    log(err.stack?.split('\n').slice(0, 6).join('\n'));
    process.exit(1);
  }

  log(`\nIngestion stats: ${JSON.stringify(ingestStats)}\n`);

  const nodes = collectExtractedNodes(marble.kg);
  log(`Collected ${nodes.length} belief/preference/identity nodes from the KG.\n`);
  if (nodes.length === 0) {
    log('No nodes extracted — Marble.ingestConversations might not have populated beliefs/prefs/identities on this export format.');
  }

  const rng = makeRng(777);
  const shuffled = [...nodes];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const sample = shuffled.slice(0, SAMPLE);

  // Human-evaluation CSV
  const lines = ['idx,type,confidence,text,rating_1_to_5,notes'];
  sample.forEach((n, i) => {
    const safeText = `"${(n.text || '').replace(/"/g, '""').slice(0, 300)}"`;
    lines.push(`${i + 1},${n.type},${n.confidence ?? ''},${safeText},,`);
  });

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const csvPath = path.resolve(process.cwd(), `results/conversation-ingestion-${timestamp}.csv`);
  const jsonPath = path.resolve(process.cwd(), `results/conversation-ingestion-${timestamp}.json`);
  await fsp.mkdir(path.dirname(csvPath), { recursive: true });
  await fsp.writeFile(csvPath, lines.join('\n'));
  await fsp.writeFile(
    jsonPath,
    JSON.stringify(
      {
        input: exportPath,
        elapsedSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
        ingestStats,
        totalExtracted: nodes.length,
        sample,
      },
      null,
      2,
    ),
  );

  log(`╭─ Next steps ${'─'.repeat(44)}`);
  log(`│  1. Open: ${csvPath}`);
  log(`│  2. Rate each row 1–5 in the rating_1_to_5 column:`);
  log(`│       5 = exact match — I recognize this about me`);
  log(`│       4 = close — mostly accurate, minor distortion`);
  log(`│       3 = partial — gets the domain but oversimplifies`);
  log(`│       2 = wrong direction`);
  log(`│       1 = hallucinated or not about me`);
  log(`│  3. Pass if average ≥ 3.5 AND ≥70% of rows are ≥3`);
  log(`╰${'─'.repeat(60)}`);
  log(`\nAlso saved: ${jsonPath}`);

  await disposeMarble(marble);
}

main().catch((err) => {
  console.error('Conversation benchmark failed:', err);
  process.exit(1);
});
