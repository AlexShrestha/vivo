# Marble benchmark results — first-run summary

Run date: 2026-04-16
Branch: `marble-bench` (in `vivo/`)
LLM provider: OpenAI `gpt-4o-mini` (Kimi key returned 401 on all Moonshot endpoints — fallback per your earlier choice)
Embeddings: OpenAI `text-embedding-3-small` (with caching + 429 retry in the harness wrapper)

## TL;DR

4 of 6 benchmarks ran end-to-end. 2 require resources I don't have (your ChatGPT export for #3, your Yelp ToS-gated download for #5).

- **MIND-small (Priority 1): strong pass on product metrics, fails AUC**  — Marble's nDCG@10 is 46% higher than textJaccard and popularity baselines; MRR and P@5 clearly beat both. AUC sits near 0.5 because Marble gives near-tied scores in the tail (see issue #3 in MARBLE_FEEDBACK.md).
- **MovieLens-100K (Priority 2): fails the "Day N > Day 1" claim without `learn()`** — nDCG@10 *decreases* as we feed more history (0.65 at K=1 → 0.57 at K=20). `learn()` isn't being called here; the guide's progressive criterion implicitly requires it.
- **Amazon 5-core (Priority 4): passes on data that has items** — Marble beats popularity by 50-65% on `Gift_Cards` and `Video_Games`. `Magazine_Subscriptions` is too small (<50 eligible users), dragging the "all 3 categories" gate.
- **Last.fm 1K (Priority 6): inconclusive** — drift detection finds users fine, but `before` and `after` scores are identical. Two possible causes: (a) Marble isn't surfacing the year-2 engagement through `learn()`, or (b) my harness is caching intermediate state between the before/after measurements. Needs investigation.

Full pass/fail per dataset is in `results/summary-*.md`. Raw per-user numbers in `results/*.json`.

## Full numbers

### MIND-small (100 users sampled, cold-start only, no `learn()`)

| Ranker | AUC | MRR | nDCG@10 | P@5 |
|---|---|---|---|---|
| random | 0.465 | 0.193 | 0.225 | 0.068 |
| popularity | 0.544 | 0.330 | 0.415 | 0.122 |
| textJaccard | 0.517 | 0.311 | 0.413 | 0.122 |
| **marble** | 0.495 | **0.493** | **0.604** | **0.204** |

- ✅ nDCG@10 beats textJaccard by 20%+ (actually 46%)
- ✅ nDCG@10 beats popularity by 20%+ (actually 46%)
- ✅ MRR beats both baselines
- ✅ P@5 beats both baselines
- ❌ AUC > 0.55 (0.495 — tied-tail issue)

Ran in 100s. File: `results/mind-cold-2026-04-16T12-24-15-062Z.json`.

**Interpretation**: Marble is a strong top-K ranker on real news click data. The AUC miss is not a quality problem — it's a score-distribution problem where Marble assigns ties in the tail of the ranking. For news curation (which only cares about top-10), this is fine. For any use case that needs calibrated pairwise scoring across the entire candidate set, it's a real weakness.

### MovieLens 100K (30 users, no `learn()`)

| K | nDCG@5 | nDCG@10 | MRR | P@5 |
|---|---|---|---|---|
| 1 | 0.627 | 0.647 | 0.676 | 0.635 |
| 3 | 0.619 | 0.639 | 0.672 | 0.628 |
| 5 | 0.569 | 0.598 | 0.623 | 0.579 |
| 10 | 0.552 | 0.597 | 0.629 | 0.572 |
| 20 | 0.550 | 0.570 | 0.586 | 0.579 |

- ❌ nDCG@10(K=10) ≥ 1.5× nDCG@10(K=1) (0.597 / 0.647 = 0.92×, below 1.5×)
- ❌ Monotonic non-decreasing curve (decreases)
- ✅ nDCG@10(K=20) ≥ 0.35 (0.570)

Ran in 306s with OpenAI embeddings.

**Interpretation**: The "Day N > Day 1" claim does not hold from reaction-replay alone. Either `learn()` is load-bearing for the claim (see MARBLE_FEEDBACK.md #4) or the scorer's handling of larger KG histories adds noise faster than signal. Needs Marble-side investigation.

### Amazon 5-core (30 users each, 3 small categories)

| Category | Marble nDCG@10 (K=20) | Popularity | Delta |
|---|---|---|---|
| Gift_Cards | 0.944 | 0.629 | **+50%** |
| Magazine_Subscriptions | 0.000 | 0.000 | — (too few users) |
| Video_Games | 0.928 | 0.564 | **+65%** |

- ❌ Marble beats popularity in all categories — Magazine_Subscriptions fails because no user has enough ratings, dragging the gate
- ❌ nDCG@10 within 25% across categories — the 0.0 outlier breaks this

**Interpretation**: On the two categories with usable data, Marble crushes popularity. The "all 3" pass criterion from the guide would work fine if we substituted `Magazine_Subscriptions` for something bigger (e.g., `Software` or `Industrial_and_Scientific`, both downloadable). The harness already supports this via `AMAZON_CATEGORIES=…` env var.

**Note**: The guide's suggested categories (Books/Electronics/Clothing) all have multi-hundred-MB CSVs plus multi-GB metadata files — not practical to iterate on. The defaults I picked are the largest that download in seconds.

### Last.fm 1K (5 drifters, with `learn()`)

```
mean nDCG@10 before learn(): 0.8842
mean nDCG@10 after  learn(): 0.8842
improved: 0/5 (0.0%)
```

- ❌ ≥60% of drifters improve after `learn()`
- ❌ Mean nDCG@10 after ≥ 1.10× before

**Interpretation**: Suspicious result — both measurements are identical to 4 decimal places. Either:
1. `learn()` isn't changing the scorer's output for these items, or
2. My harness is scoring on cached state (though I call `select()` twice with an intervening `learn()` + extra reactions, it still reads from the same KG instance — maybe the scorer has its own cache).

Would be worth investigating on the Marble side — if `learn()` produces KG changes but `select()` doesn't pick them up, that'd be a bug.

## Didn't run

### Conversation ingestion (Priority 3)

Needs your ChatGPT or Claude conversation export. Once you have the file:

```
CONVERSATION_EXPORT_PATH=/path/to/conversations.json npm run chatgpt
```

Outputs a CSV of 20 randomly-sampled extracted nodes to `results/conversation-ingestion-*.csv`. Rate each 1–5 in the empty column, save. Pass criteria: mean ≥ 3.5, ≥70% of rows ≥ 3.

### Yelp (Priority 5)

Requires manual registration + ToS acceptance at [business.yelp.com/data/resources/open-dataset](https://business.yelp.com/data/resources/open-dataset/). After extracting the tgz:

```
YELP_DATASET_DIR=/path/to/yelp/extracted npm run yelp
```

## Kimi key status

The key you shared returned `401 Invalid Authentication` on:
- `https://api.moonshot.ai/v1` (international)
- `https://api.moonshot.cn/v1` (China)
- Not an OpenRouter key (their keys start `sk-or-v1-`)

The codebase still wires Kimi as a first-class LLM provider — just set `LLM_PROVIDER=kimi` in `.env` once you have a working key. All the routing is in `harness/llm-clients.js` → `createKimiLLM()`.

## Findings for you to forward to the Marble team

See `MARBLE_FEEDBACK.md` — I found 10 issues while building this harness. The top 3 that affect validation outcomes:

1. **Local ONNX embeddings were silently removed from Marble** but `.env.example` still lists them as the default. Without `OPENAI_API_KEY`, Marble uses `NullEmbeddings` — no semantic scoring at all.
2. **Scorer returns near-tied values when items have empty `.topics`** — causes the AUC issue on MIND and would affect any dataset without category metadata.
3. **Progressive learning curve doesn't exist without `learn()`** — MovieLens empirically shows a mild *decrease* in nDCG as more history is added through `react()` alone. Either document this as required, or investigate why reactions degrade cold-score quality past a handful.

## How to re-run

```bash
cd pipeline/marble-bench
npm run smoke              # verify keys + Marble load
npm run mind               # 5-10 min
npm run movielens          # 5-10 min
npm run amazon             # 2 min (small default categories)
npm run lastfm             # 5 min (downloads 24MB first time)
npm run report             # consolidate *.json → summary
```

All runs are deterministic (seeded PRNG) so you can reproduce these numbers.
