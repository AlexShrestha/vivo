/**
 * Builds a configured Marble instance for the harness. Dynamically imports from
 * the sibling Marble repo (path controlled by MARBLE_PATH env var) so this
 * works from anywhere in the vivo tree.
 *
 * All benchmarks should go through this so the wiring (LLM, embeddings, storage)
 * stays consistent.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ── OpenCode Zen routing ─────────────────────────────────────────────────────
// As of marble commit 9c69de5, Marble natively supports LLM_PROVIDER=
// openai-compatible with LLM_BASE_URL + LLM_API_KEY + MARBLE_LLM_MODEL.
// No more env-remap hacks needed — the harness just sets those and Marble
// routes through the Zen endpoint cleanly for both its internal chat client
// (seedClones, breedStrongClones, investigate) and for any other code paths
// that use createLLMClient().
//
// The harness's own createLLM() still points at Zen directly for the llm
// function we pass to the Marble constructor; both paths go to the same
// endpoint and share the same key.

import { createLLM, createOpenAIEmbeddings } from './llm-clients.js';

// Memoize providers so the embedding cache and client state are shared across
// all Marble instances built within a single benchmark run. Per-user Marble
// instances still get fresh KGs — only the provider plumbing is shared.
let _sharedLLM = null;
let _sharedEmbeddings = null;

export function resetSharedProviders() {
  _sharedLLM = null;
  _sharedEmbeddings = null;
}

export function getSharedLLM() {
  if (!_sharedLLM) _sharedLLM = createLLM();
  return _sharedLLM;
}

export function getSharedEmbeddings() {
  if (!_sharedEmbeddings) _sharedEmbeddings = createOpenAIEmbeddings();
  return _sharedEmbeddings;
}

/**
 * Resolve the Marble repo path, preferring MARBLE_PATH env var.
 * @param {string} [cwd=process.cwd()]
 */
export function resolveMarblePath(cwd = process.cwd()) {
  const rel = process.env.MARBLE_PATH || '../../../marble';
  return path.resolve(cwd, rel);
}

/**
 * Dynamically import Marble's core/index.js and return the exported class.
 */
export async function loadMarbleClass() {
  const marbleRoot = resolveMarblePath();
  const entry = path.join(marbleRoot, 'core', 'index.js');
  const mod = await import(pathToFileURL(entry).href);
  if (!mod.Marble) {
    throw new Error(
      `Failed to load Marble class from ${entry}. Check MARBLE_PATH in .env (resolved to ${marbleRoot}).`,
    );
  }
  return mod.Marble;
}

/**
 * Create a Marble instance wired with Kimi LLM + OpenAI embeddings.
 *
 * @param {Object} [opts]
 * @param {string} [opts.storage] - KG persistence path. Default: benchmark-scoped tmp file.
 * @param {boolean} [opts.withLLM=true] - Whether to attach the Kimi LLM. Set false for cold-start-only runs.
 * @param {boolean} [opts.withEmbeddings=true] - Whether to attach OpenAI embeddings.
 * @param {Object} [opts.marbleOpts] - Extra options forwarded to the Marble constructor.
 * @returns {Promise<InstanceType<any>>} Initialized Marble instance (init() already awaited).
 */
export async function buildMarble({
  storage,
  withLLM = true,
  withEmbeddings = true,
  marbleOpts = {},
} = {}) {
  const Marble = await loadMarbleClass();

  const llm = withLLM ? getSharedLLM() : null;
  // Let Marble build its own embeddings singleton from EMBEDDINGS_PROVIDER +
  // OPENAI_API_KEY. The singleton exposes `findMostSimilar(text, others, k)`
  // which the scorer needs; our thin harness wrapper only has `embed()`.
  // As of the OOTB-pass-2 fixes, Marble's singleton also has built-in
  // retry/backoff and respects OPENAI_EMBEDDINGS_* split-provider env vars,
  // so we don't lose anything by deferring to it.
  const embeddings = null;
  void withEmbeddings;

  const kgPath = storage
    ?? path.resolve(
      process.cwd(),
      `data/bench-kg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
    );

  const marble = new Marble({
    storage: kgPath,
    llm,
    embeddings,
    ...marbleOpts,
  });

  await marble.init();
  return marble;
}

/**
 * Drop the on-disk KG file. Benchmarks create fresh state per user; this keeps
 * /data/ from filling with stale KGs.
 * @param {InstanceType<any>} marble
 */
export async function disposeMarble(marble) {
  try {
    const storage = marble?.kg?.path;
    if (storage) {
      const fs = await import('node:fs/promises');
      await fs.rm(storage, { force: true });
    }
  } catch {
    // best-effort cleanup
  }
}
