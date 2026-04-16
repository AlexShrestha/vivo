/**
 * Thin wrappers around LLM + embeddings providers.
 *
 * - Kimi / Moonshot exposes an OpenAI-compatible /v1/chat/completions endpoint,
 *   so we use the `openai` npm SDK with baseURL overridden to
 *   https://api.moonshot.ai/v1. See
 *   https://platform.moonshot.ai/docs/guide/migrating-from-openai-to-kimi.
 * - OpenAI chat is the fallback LLM when Kimi is unavailable.
 * - Embeddings always go to OpenAI — Moonshot does not publish an
 *   OpenAI-compatible embeddings endpoint.
 *
 * Exports:
 *   createKimiLLM()          → async (prompt: string) => string
 *   createOpenAILLM()        → async (prompt: string) => string
 *   createLLM()              → picks Kimi or OpenAI based on env
 *   createOpenAIEmbeddings() → { embed(texts: string[]) => number[][], dimension: number }
 */

import OpenAI from 'openai';

// Capture the real OpenAI key at module load. marble-factory.js may rewrite
// process.env.OPENAI_API_KEY later to hijack Marble's internal openai client
// (pointing it at OpenCode Zen). Embeddings still need to hit real OpenAI, so
// we stash the original here before any remap happens.
const REAL_OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REAL_OPENAI_BASE_URL = undefined; // Always hit api.openai.com for embeddings.

const EMBEDDING_DIMS = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
};

/**
 * Build a Marble-compatible async LLM function backed by Kimi/Moonshot.
 *
 * Marble's constructor accepts `{ llm: async (prompt) => string }`. We match
 * that signature exactly so the harness can plug this in.
 *
 * @param {Object} [opts]
 * @param {string} [opts.apiKey=process.env.KIMI_API_KEY]
 * @param {string} [opts.baseURL=process.env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1']
 * @param {string} [opts.model=process.env.KIMI_MODEL || 'kimi-k2.5']
 * @param {number} [opts.callDelayMs] - Optional throttle between calls.
 * @returns {(prompt: string, opts?: {maxTokens?: number, temperature?: number}) => Promise<string>}
 */
export function createKimiLLM({
  apiKey = process.env.KIMI_API_KEY,
  baseURL = process.env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1',
  model = process.env.KIMI_MODEL || 'kimi-k2.5',
  callDelayMs = Number(process.env.LLM_CALL_DELAY_MS || 0),
} = {}) {
  if (!apiKey) {
    throw new Error('createKimiLLM: KIMI_API_KEY is not set. Add it to .env.');
  }

  const client = new OpenAI({ apiKey, baseURL });
  let lastCall = 0;

  return async function kimiLLM(prompt, callOpts = {}) {
    if (callDelayMs > 0) {
      const wait = callDelayMs - (Date.now() - lastCall);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    lastCall = Date.now();

    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: callOpts.maxTokens ?? 1024,
      // Kimi rejects temperature=0 with n>1, but with n=1 it's fine.
      temperature: callOpts.temperature ?? 0.2,
    });

    const text = response?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') {
      throw new Error(`Kimi returned no text content: ${JSON.stringify(response).slice(0, 400)}`);
    }
    return text;
  };
}

/**
 * Build a Marble-compatible async LLM function backed by OpenAI chat completions.
 * Used as a fallback when Kimi is unavailable.
 *
 * @param {Object} [opts]
 * @param {string} [opts.apiKey=process.env.OPENAI_API_KEY]
 * @param {string} [opts.model=process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini']
 * @param {number} [opts.callDelayMs]
 */
export function createOpenAILLM({
  apiKey = REAL_OPENAI_API_KEY,
  model = process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini',
  callDelayMs = Number(process.env.LLM_CALL_DELAY_MS || 0),
} = {}) {
  if (!apiKey) {
    throw new Error('createOpenAILLM: OPENAI_API_KEY is not set. Add it to .env.');
  }

  const client = new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1' });
  let lastCall = 0;

  return async function openaiLLM(prompt, callOpts = {}) {
    if (callDelayMs > 0) {
      const wait = callDelayMs - (Date.now() - lastCall);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    lastCall = Date.now();

    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: callOpts.maxTokens ?? 1024,
      temperature: callOpts.temperature ?? 0.2,
    });

    const text = response?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') {
      throw new Error(`OpenAI returned no text content: ${JSON.stringify(response).slice(0, 400)}`);
    }
    return text;
  };
}

/**
 * OpenCode Zen (opencode.ai/zen/v1) — OpenAI-compatible proxy that fronts
 * many models including Kimi K2.5. Keys begin with `sk-` and are issued at
 * https://opencode.ai/auth. Billing is per-token against the workspace wallet.
 *
 * This is the path the user asked for to run Kimi via their opencode key.
 *
 * @param {Object} [opts]
 * @param {string} [opts.apiKey=process.env.OPENCODE_API_KEY]
 * @param {string} [opts.baseURL='https://opencode.ai/zen/v1']
 * @param {string} [opts.model=process.env.OPENCODE_MODEL || 'kimi-k2.5']
 * @param {number} [opts.callDelayMs]
 */
export function createOpencodeLLM({
  apiKey = process.env.OPENCODE_API_KEY || process.env.OPENCODE_ZEN_API_KEY,
  baseURL = process.env.OPENCODE_BASE_URL || 'https://opencode.ai/zen/v1',
  model = process.env.OPENCODE_MODEL || 'kimi-k2.5',
  callDelayMs = Number(process.env.LLM_CALL_DELAY_MS || 0),
} = {}) {
  if (!apiKey) {
    throw new Error('createOpencodeLLM: OPENCODE_API_KEY is not set. Add it to .env.');
  }

  const client = new OpenAI({ apiKey, baseURL });
  let lastCall = 0;

  return async function opencodeLLM(prompt, callOpts = {}) {
    if (callDelayMs > 0) {
      const wait = callDelayMs - (Date.now() - lastCall);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    lastCall = Date.now();

    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: callOpts.maxTokens ?? 1024,
      temperature: callOpts.temperature ?? 0.2,
    });

    const text = response?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') {
      throw new Error(`Opencode returned no text content: ${JSON.stringify(response).slice(0, 400)}`);
    }
    return text;
  };
}

/**
 * Pick an LLM provider based on env var LLM_PROVIDER.
 *
 * Supported values:
 *   'openai'    — gpt-4o-mini (default)
 *   'kimi'      — Moonshot direct (api.moonshot.ai); requires direct Moonshot key
 *   'opencode'  — OpenCode Zen proxy; exposes Kimi + many others via opencode.ai key
 *
 * @param {Object} [opts] Forwarded to the chosen constructor.
 */
export function createLLM(opts = {}) {
  // marble-factory.js may have rewritten LLM_PROVIDER to 'deepseek' under the
  // hood to make Marble's internal createLLMClient() work. Prefer the shadow
  // _USER_LLM_PROVIDER if set so we honor the user's original choice.
  const provider = (process.env._USER_LLM_PROVIDER || process.env.LLM_PROVIDER || 'openai').toLowerCase();
  if (provider === 'kimi' || provider === 'moonshot') return createKimiLLM(opts);
  if (provider === 'openai') return createOpenAILLM(opts);
  if (provider === 'opencode' || provider === 'zen') return createOpencodeLLM(opts);
  if (provider === 'deepseek') {
    // Ride the DeepSeek env vars (which marble-factory.js may have populated
    // from OPENCODE_*). Uses the same OpenAI-compatible client shape.
    return createOpencodeLLM({
      apiKey: opts.apiKey || process.env.DEEPSEEK_API_KEY,
      baseURL: opts.baseURL || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      model: opts.model || process.env.MARBLE_LLM_MODEL || 'deepseek-chat',
    });
  }
  throw new Error(`Unknown LLM_PROVIDER=${provider}. Use 'openai', 'kimi', 'opencode', or 'deepseek'.`);
}

/**
 * Build an embeddings provider compatible with Marble's `embeddings` option.
 *
 * Marble's scorer calls `embeddings.embed([text])` and expects a
 * Promise<number[][]>. We also expose `.dimension` for downstream callers.
 *
 * @param {Object} [opts]
 * @param {string} [opts.apiKey=process.env.OPENAI_API_KEY]
 * @param {string} [opts.model=process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small']
 * @param {number} [opts.batchSize=64]
 */
export function createOpenAIEmbeddings({
  apiKey = REAL_OPENAI_API_KEY,
  model = process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
  batchSize = 64,
} = {}) {
  if (!apiKey) {
    throw new Error('createOpenAIEmbeddings: OPENAI_API_KEY is not set. Add it to .env.');
  }

  // Force-hit api.openai.com even if marble-factory.js has rewritten
  // OPENAI_BASE_URL to route Marble's internal chat client through Kimi.
  const client = new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1' });
  const dimension = EMBEDDING_DIMS[model] ?? 1536;

  // In-process LRU-ish cache: text → vector. Bounded to 50k entries. Critical
  // for benchmarks that re-embed the same item across K values / users.
  const cache = new Map();
  const CACHE_MAX = 50000;

  async function createWithRetry(input, attempt = 0) {
    try {
      return await client.embeddings.create({ model, input });
    } catch (err) {
      const status = err?.status ?? err?.response?.status;
      if ((status === 429 || status === 500 || status === 503) && attempt < 6) {
        // Prefer server-provided retry-after, else exponential backoff.
        const hintMs = Number(err?.headers?.['retry-after-ms']);
        const wait = Number.isFinite(hintMs) && hintMs > 0
          ? hintMs
          : Math.min(30_000, 500 * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, wait));
        return createWithRetry(input, attempt + 1);
      }
      throw err;
    }
  }

  return {
    dimension,
    model,
    /**
     * @param {string[]} texts
     * @returns {Promise<number[][]>}
     */
    async embed(texts) {
      if (!Array.isArray(texts) || texts.length === 0) return [];
      const out = new Array(texts.length);
      const missingIdx = [];
      const missingTexts = [];
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i] && texts[i].trim().length > 0 ? texts[i] : ' ';
        const hit = cache.get(t);
        if (hit) {
          out[i] = hit;
        } else {
          missingIdx.push(i);
          missingTexts.push(t);
        }
      }
      for (let start = 0; start < missingTexts.length; start += batchSize) {
        const batch = missingTexts.slice(start, start + batchSize);
        const response = await createWithRetry(batch);
        for (let i = 0; i < batch.length; i++) {
          const vec = response.data[i].embedding;
          const idx = missingIdx[start + i];
          out[idx] = vec;
          if (cache.size >= CACHE_MAX) {
            // Drop first key (insertion order) — crude LRU approximation.
            const firstKey = cache.keys().next().value;
            cache.delete(firstKey);
          }
          cache.set(batch[i], vec);
        }
      }
      return out;
    },
  };
}
