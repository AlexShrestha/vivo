/**
 * Smoke test: verifies the full stack is reachable before spending time on
 * dataset downloads and benchmark runs.
 *
 *   1. Kimi chat completion round-trip.
 *   2. OpenAI embeddings round-trip.
 *   3. Marble class loads and initializes with both providers attached.
 *
 * Run:  node harness/smoke-test.js
 */

import 'dotenv/config';
import { createLLM, createOpenAIEmbeddings } from './llm-clients.js';
import { buildMarble, disposeMarble, resolveMarblePath } from './marble-factory.js';

function banner(title) {
  const line = '─'.repeat(Math.max(4, 60 - title.length));
  console.log(`\n─── ${title} ${line}`);
}

async function run() {
  let failed = 0;

  const provider = (process.env.LLM_PROVIDER || 'openai').toLowerCase();
  banner(`1. LLM chat (provider=${provider})`);
  try {
    const llm = createLLM();
    const text = await llm('Reply with exactly the word: PONG');
    console.log(`  ${provider} responded:`, JSON.stringify(text.slice(0, 200)));
    if (!text.toUpperCase().includes('PONG')) {
      console.warn('  (warning) Response did not contain "PONG" — model may be chatty, not a failure.');
    }
    console.log(`  ✓ ${provider} reachable`);
  } catch (err) {
    console.error(`  ✗ ${provider} failed:`, err.message);
    failed++;
  }

  banner('2. OpenAI embeddings');
  try {
    const emb = createOpenAIEmbeddings();
    const vectors = await emb.embed(['hello world', 'the quick brown fox']);
    const dims = vectors.map((v) => v.length);
    console.log(`  Embedded 2 strings → dims ${dims.join(', ')} (expected ${emb.dimension})`);
    if (dims.some((d) => d !== emb.dimension)) {
      throw new Error(`Dimension mismatch: got ${dims.join(',')} expected ${emb.dimension}`);
    }
    console.log('  ✓ OpenAI embeddings reachable');
  } catch (err) {
    console.error('  ✗ OpenAI embeddings failed:', err.message);
    failed++;
  }

  banner('3. Marble init');
  try {
    console.log('  Marble path:', resolveMarblePath());
    const marble = await buildMarble({ withLLM: true, withEmbeddings: true });
    console.log('  ✓ Marble initialized (ready =', marble.ready, ')');
    await disposeMarble(marble);
  } catch (err) {
    console.error('  ✗ Marble init failed:', err.message);
    console.error(err.stack?.split('\n').slice(1, 5).join('\n'));
    failed++;
  }

  banner('Summary');
  if (failed === 0) {
    console.log('  All 3 checks passed. Ready to run benchmarks.');
    process.exit(0);
  } else {
    console.error(`  ${failed}/3 checks failed. Fix the above before running benchmarks.`);
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Unhandled error in smoke test:', err);
  process.exit(1);
});
