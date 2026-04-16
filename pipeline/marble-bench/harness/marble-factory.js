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
  // Always pass our cached/retry-hardened OpenAI embeddings wrapper when
  // embeddings are requested. Marble's internal "local" ONNX provider was
  // removed in recent Marble versions — falling through to NullEmbeddings
  // silently disables semantic scoring. Our wrapper caches embeddings across
  // users within a run and retries on 429.
  const embeddings = withEmbeddings ? getSharedEmbeddings() : null;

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
