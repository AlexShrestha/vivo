# Marble feedback — issues found while building the benchmark suite

This is a list of things I observed in the Marble codebase that made the
benchmark harness harder to build or that affected benchmark results.
**No edits were made to the Marble repo** — this is feedback for you to fix
at the source.

Marble commit inspected: `3f8c9d0` (HEAD of `main` at `/Users/skela/Documents/GitHub/marble/`).

## Hard blockers

### 1. Local ONNX embeddings have been removed but the docs still list them as default

- **Where**: `core/embeddings.js` factory (`createEmbeddingsProvider`), `.env.example` lines 3–9.
- **What**: `.env.example` documents `EMBEDDINGS_PROVIDER=local` as the default (`local — runs all-MiniLM-L6-v2 ONNX model on-device, no API key needed`). In practice, setting `EMBEDDINGS_PROVIDER=local` logs `[embeddings] Provider init failed (Local ONNX embeddings have been removed from Marble. Set OPENAI_API_KEY and use EMBEDDINGS_PROVIDER=openai (default).) — using NullEmbeddings. Embedding-based scoring will be skipped.` and then silently uses `NullEmbeddings`.
- **Impact**: Users who copy `.env.example` unchanged get zero semantic scoring. The warning is a single line mid-run, easy to miss.
- **Suggested fix (pick one)**:
  - Restore the local ONNX provider (downloads `all-MiniLM-L6-v2` via `transformers.js` or similar on first use), OR
  - Update `.env.example` to set `EMBEDDINGS_PROVIDER=openai` as the default and document that `OPENAI_API_KEY` is required for semantic scoring to work at all, OR
  - Change the fallback from `NullEmbeddings` to a loud hard error so users notice immediately.

### 2. `select()` changes the shape of items — not documented

- **Where**: `core/index.js:83–138` (the `select()` method).
- **What**: Input is an array of items `{ id, title, story, topics, ... }`. Output is an array of wrappers `{ story: originalItem, relevance_score, magic_score, interest_match, ... }`. The JSDoc just says `"Top items, arc-ordered"`, no mention of the shape change.
- **Impact**: My harness initially did `selected.map(s => s.id)` and got `undefined` everywhere. Took a debug round-trip to notice.
- **Suggested fix**: Document the return shape in the JSDoc, ideally with an example. Consider either (a) returning the original item with `_score` fields tacked on (less surprising), or (b) always wrapping consistently with a clear name (`item.source` is ambiguous with the dataset `source`; `item.candidate` would read better than `item.story`).

## Behavioral issues that shaped benchmark results

### 3. Scorer returns near-tied scores when `item.topics` is empty

- **Where**: `core/scorer.js` — the `interest_match` / `entity_affinity` paths; possibly `core/lightweight-scorer.js`.
- **What**: When items have `topics: []`, the scorer returns values clustered around a single constant (e.g. `0.1269` across an entire candidate set, with one outlier at `0.1296`). Semantic/embedding scoring does not rescue it because the KG doesn't build secondary nodes from topic-less reactions.
- **Impact**: This is the single biggest reason Marble's MIND AUC sits near 0.5 — the top-K is ranked well (MRR/nDCG high) but the tail is tied, and AUC punishes ties across the entire list. It also forced my harness to synthesize "topics" from tokenized title text for the MIND benchmark (the mteb/mind_small HF mirror doesn't ship categories).
- **Suggested fix**:
  - When a candidate has no topics, fall back to pure embedding-similarity scoring against the user's reacted items (not just entity_affinity).
  - Or: auto-extract topics from `item.story` / `item.title` via a cheap keyword extractor inside `react()` and `select()` when topics are absent.

### 4. Progressive learning is flat-to-decreasing without `learn()`

- **Where**: `core/scorer.js`, `core/kg.js` — whatever updates the affinity state from `react()`.
- **What**: On MovieLens 100K, measuring nDCG@10 at K ∈ {1,3,5,10,20} reacted-history items **without** calling `learn()`:
  ```
  K=1  → 0.6467
  K=3  → 0.6385
  K=5  → 0.5982
  K=10 → 0.5969
  K=20 → 0.5703
  ```
  More history → slightly *worse* cold-score ranking. The validation guide's pass criterion is `nDCG@10(K=10) ≥ 1.5 × nDCG@10(K=1)` — that's failing by a wide margin.
- **Impact**: The "Day N > Day 1" claim requires `learn()` to run. Either `learn()` is load-bearing for the claim (and should be documented as such — "reaction replay alone is not progressive"), or the scorer's aggregation of many reactions is introducing noise faster than signal.
- **Suggested fix**: Decide which, then either document or fix. If `learn()` is mandatory, the demo pipelines should show it being called every N reactions. If it's a bug, suspect candidates are (a) affinity weights being divided by reaction count (washing out), or (b) keyword affinities from disparate history items interfering (a user who clicked sci-fi once then crime once doesn't get both signals — they get a muddled average).

### 5. Rate-limit handling for OpenAI embeddings falls back silently

- **Where**: `core/scorer.js` — whatever calls `this.embeddings.embed()` in the `preference_alignment` path.
- **What**: When OpenAI's embeddings API returns 429 (the 5000 RPM limit is easy to hit in a benchmark), the scorer logs `[scorer] preference alignment embedding failed (… 429 …), using topic fallback` once per affected candidate and degrades to topic-only scoring. No retry with backoff.
- **Impact**: Large runs silently degrade to topic-matching. The warning mixes with other logs and is easy to miss. My MovieLens 80-user run filled the log with these; half the scores were probably topic-only.
- **Suggested fix**: Add exponential backoff retry (e.g., 3 tries, honoring `retry-after-ms` headers) before falling back. My harness's embedding wrapper does this — you could port the logic.

## Low-severity / polish

### 6. No native support for OpenAI-compatible providers other than DeepSeek

- **Where**: `core/llm-provider.js` — the `createLLMClient()` switch.
- **What**: Hardcoded providers: `anthropic`, `openai`, `deepseek`. To use Kimi/Moonshot, I'd have to hijack the DeepSeek path by setting `DEEPSEEK_BASE_URL=https://api.moonshot.ai/v1` and `DEEPSEEK_API_KEY=<kimi-key>`. Works, but confusing.
- **Suggested fix**: Add a generic `openai-compatible` provider that reads `LLM_BASE_URL` + `LLM_API_KEY`, or expose `OPENAI_BASE_URL` override on the existing `openai` provider (the npm `openai` SDK already supports `baseURL`).

### 7. `[Marble] No LLM provider configured` warning fires on every `new Marble()`

- **Where**: `core/index.js:58–60`.
- **What**: The warning logs for every new instance. In a benchmark that creates one Marble per user (200 for MIND), stderr gets 200 identical warnings.
- **Suggested fix**: Use a module-level `warned` flag so it logs at most once per process. Or accept a `silent: true` constructor option.

### 8. MIND dataset URL in the validation guide is dead

- **Where**: Not in Marble code — in the validation guide markdown (`GOALS.md` or wherever it lives).
- **What**: `https://mind201910small.blob.core.windows.net/release/MINDsmall_train.zip` returns HTTP 409 `Public access is not permitted on this storage account.` The original Azure hosting was access-restricted in 2024.
- **Working mirrors**:
  - HuggingFace `mteb/mind_small` — triplet format (history / positives / negatives per row), no category metadata. This is what my harness uses.
  - HuggingFace `sproos/mindsmall-sw` is Swahili-only (not useful).
- **Suggested fix**: Update the validation guide with current download instructions. Either point at `mteb/mind_small` (and accept the loss of category metadata) or document how to request MIND access from Microsoft Research directly.

### 9. Amazon dataset URLs in the validation guide are dead

- **Where**: Validation guide.
- **What**: `https://jmcauley.ucsd.edu/data/amazon_v2/categoryFiles/*` all return 404.
- **Working mirror**: HuggingFace `McAuley-Lab/Amazon-Reviews-2023`. Files at `benchmark/5core/rating_only/<Category>.csv` (ratings) and `raw/meta_categories/meta_<Category>.jsonl` (metadata). Category sizes range from `Gift_Cards` (1MB) to `Home_and_Kitchen` (1.6GB).
- **Suggested fix**: Update the guide with current URLs and note that the 2023 version has different column names (e.g., `parent_asin` instead of `asin`).

### 10. Last.fm dataset primary URL is dead

- **Where**: Validation guide.
- **What**: `http://ocelma.net/MusicRecommendationDataset/lastfm-dataset-1K.tar.gz` and the MTG UPF mirror both 403/404.
- **Working mirror**: GitHub release `eifuentes/lastfm-dataset-1K v1.0` has the data as parquet (50-user subset: 24MB; full 1K: 877MB). Timestamps are stored as JS `Date.toString()` strings (e.g. `"Fri May 04 2006 19:08:57 GMT+0200"`), not ISO.
- **Suggested fix**: Update the guide; note the timestamp format if anyone tries to parse.

## Not issues — behavior worth documenting

### 11. `select()` returns top `count`, not all candidates

Obvious in hindsight but mentioning because my harness needs AUC across the full list. Set `count: candidates.length` when you want every item scored. Consider whether `score(items)` (returns all, scored) would be a cleaner public method than asking callers to inflate `count`.

### 12. Replaying history as `react('up')` without LLM leaves KG topic-thin

Without an LLM attached, `react()` only stores the literal `item.topics` array. The `TopicInsightEngine` that extracts entities/topics from text only runs when `llm` is set (see `core/index.js:73–77`). This means cold-start benchmarks (no LLM) only work well if items already have rich `topics`.

---

## Summary: priorities for Marble team

| # | Issue | Severity | Effort |
|---|---|---|---|
| 1 | Local ONNX removed, docs still say it's default | **High** | S (update docs) or M (restore ONNX) |
| 2 | `select()` return shape undocumented | Medium | XS (docstring) |
| 3 | Scorer ties when topics are empty | **High** | M |
| 4 | Non-progressive curve without `learn()` | **High** | M (investigate) |
| 5 | Silent fallback on 429 | Medium | S |
| 6 | No generic OpenAI-compatible provider | Low | S |
| 7 | Warning spam on repeated `new Marble()` | Low | XS |

If you only do three, I'd do #1, #3, #4 — they're the ones that affect whether the validation numbers look good.
