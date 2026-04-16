# Marble validation benchmarks

Six datasets from the validation guide, each testing a specific Marble claim.
Lives in the `vivo` repo (`pipeline/marble-bench/`) but targets the sibling
Marble repo (`../../../marble/` by default, override via `MARBLE_PATH`).

## Quick start

```bash
cd pipeline/marble-bench
cp .env.example .env                       # fill in OPENAI_API_KEY
npm install
npm run smoke                              # verify LLM + embeddings + Marble wire up
npm run mind                               # Priority 1 — MIND cold-start
```

## Environment

| Var | Default | Purpose |
|---|---|---|
| `LLM_PROVIDER` | `openai` | `openai` (gpt-4o-mini) or `kimi` (Moonshot) |
| `KIMI_API_KEY` | — | Used when `LLM_PROVIDER=kimi` |
| `KIMI_BASE_URL` | `https://api.moonshot.ai/v1` | Override for Moonshot CN, etc. |
| `KIMI_MODEL` | `kimi-k2.5` | Moonshot model name |
| `OPENAI_API_KEY` | — | **Required** for embeddings + fallback LLM |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | Embedding model |
| `OPENAI_CHAT_MODEL` | `gpt-4o-mini` | Chat model when `LLM_PROVIDER=openai` |
| `MARBLE_PATH` | `../../../marble` | Path to the Marble repo |
| `MIND_USER_SAMPLE` | `200` | Users sampled for MIND |
| `MOVIELENS_MIN_RATINGS` | `50` | Min ratings per user |
| `MOVIELENS_USER_CAP` | `100` | Cap on users evaluated |
| `AMAZON_CATEGORIES` | `Books,Electronics,Clothing_Shoes_and_Jewelry` | Comma-separated |
| `AMAZON_USER_CAP` | `30` | Cap on users per category |
| `YELP_DATASET_DIR` | — | Path to extracted Yelp Open Dataset (registration required) |
| `LASTFM_USER_CAP` | `15` | Cap on drifters evaluated |
| `CONVERSATION_EXPORT_PATH` | — | Path to your ChatGPT/Claude export JSON |

## Scripts

| Script | What it does | Typical wall time |
|---|---|---|
| `npm run smoke` | Verifies Kimi/OpenAI chat, OpenAI embeddings, Marble init | 10s |
| `npm run mind` | MIND cold-start, 4 rankers (random, popularity, textJaccard, marble) | 5–40 min |
| `npm run mind:full` | Same as above + `marble.learn()` for warm comparison | 1–3 h |
| `npm run movielens` | Progressive nDCG curve K ∈ {1,3,5,10,20} | 5–30 min |
| `npm run chatgpt` | `ingestConversations()` → 20-node CSV for human eval | 5–20 min |
| `npm run amazon` | 3-category domain transfer | 15 min – 2 h |
| `npm run yelp` | City-scoped cold-start vs stars / reviewCount baselines | 2–5 min |
| `npm run lastfm` | Year-1 → Year-2 drift + `learn()` improvement | 30 min – 2 h |
| `npm run report` | Consolidate `results/*.json` into a summary | 1s |

## What each benchmark validates

### MIND-small (`harness/run-mind-benchmark.js`)
- Cold-start news ranking on real Microsoft click data.
- Layers: L0 (KG) + L1 (scorer); with `--full`, also L1.5/L2/L3.
- Pass: Marble's nDCG@10 beats textJaccard + popularity baselines by 20%+;
  MRR and P@5 beat both baselines; AUC > 0.55 (aspirational).
- Data source: mteb/mind_small HuggingFace mirror (original Azure URLs 410).

### MovieLens 100K (`harness/run-movielens-progressive.js`)
- "Day N > Day 1" learning curve.
- Uses first K chronological ratings as history, tests on last 20%.
- Pass: nDCG@10(K=10) ≥ 1.5× nDCG@10(K=1); curve non-decreasing; nDCG@10(K=20) ≥ 0.35.
- Note: without `marble.learn()`, the curve reflects cold-score behavior only.

### Conversation ingestion (`harness/run-conversation-ingestion.js`)
- `marble.ingestConversations(export.json)` — the unique moat.
- Requires your ChatGPT / Claude export JSON.
- Samples 20 extracted nodes into a CSV; you rate 1–5 offline.
- Pass: mean ≥ 3.5/5 AND ≥70% of rows ≥ 3.

### Amazon 5-core (`harness/run-amazon-benchmark.js`)
- Domain transfer: does Marble work on e-commerce?
- Books / Electronics / Clothing — same harness, different metadata.
- Pass: Marble beats popularity on nDCG@10 in all 3 categories; final nDCG@10 within 25% across categories.

### Yelp (`harness/run-yelp-benchmark.js`)
- Spatial/categorical cold-start with synthetic user prefs.
- Ranks 50 businesses in a target city against `{priceRange, categories}` prefs.
- Compares vs star_rating and reviewCount baselines.
- Pass: Marble's top-10 has higher priceMatch×catMatch than stars baseline; avg stars within 0.5.
- **Requires manual dataset download** (registration).

### Last.fm 1K (`harness/run-lastfm-benchmark.js`)
- Temporal drift: year-1 → year-2 taste shift detection.
- Finds users with <50% top-20 overlap between adjacent years.
- Measures nDCG@10 before/after `marble.learn()`.
- Pass: ≥60% of drifters improve; mean nDCG@10 after ≥ 1.10× before.

## Notes

- `.env` is gitignored. Never commit keys.
- `data/` and `results/` are gitignored (dataset raw files + per-run JSON).
- The original MIND Azure blob URLs were access-restricted in 2024 — the loader
  now uses the HuggingFace mirror `mteb/mind_small`, which stores the data in
  triplet form (history / positives / negatives per impression) rather than
  raw `behaviors.tsv` + `news.tsv`. Because this format drops category
  metadata, the loader derives "topics" from title keywords as a proxy.
- Kimi keys have been unreliable through the usual endpoints — default
  `LLM_PROVIDER=openai` (gpt-4o-mini) works and costs cents per run. Swap to
  `LLM_PROVIDER=kimi` when you have a working key.
