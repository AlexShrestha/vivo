# VIVO — AI Daily Video Briefing Pipeline

**Private repo.** Every day VIVO generates a personalized, voice-cloned talking-head video briefing — TikTok-quality 9:16 format — delivered to Telegram with 👍/👎 feedback buttons that feed back into the recommendation engine.

---

## What It Does

1. Gathers top stories from 9 sources (HackerNews, Reddit, NewsAPI, Product Hunt, Indie Hackers, Google Trends, Twitter, RSS, Eventbrite)
2. Scores and selects 10 stories using **Marble** (adaptive recommendation engine that learns from your reactions)
3. Generates an editorial script with AI narration (GPT-4o / Claude)
4. Produces a voice-cloned TTS audio track using your voice reference (Spark-TTS / F5-TTS on GPU)
5. Generates a lip-synced talking-head video (Wan 2.5 / FaceFusion on GPU)
6. Composites per-story background images (Flux diffusion on GPU)
7. Burns captions in TikTok word-highlight style (FFmpeg)
8. Delivers to Telegram with per-story reaction buttons → Marble feedback loop

```
Sources (9 adapters) → Marble Scoring → Editorial Script (GPT-4o)
       ↓                                         ↓
Story Images (Flux/GPU)               Per-Story TTS (Spark-TTS/GPU)
       ↓                                         ↓
Background Compositing ←──── Lip-Synced Talking Head (Wan2.5/GPU)
       ↓
Caption Burning (FFmpeg) → 9:16 TikTok Format → Telegram Delivery
```

---

## Prerequisites

- **Node.js 20+**
- **ffmpeg** installed and on PATH (`brew install ffmpeg`)
- **GPU server** running (see [GPU Server](#gpu-server) section)
- **Marble** repo cloned at `~/repos/marble`
- Accounts/API keys: OpenAI, Anthropic, NewsAPI, Telegram bot

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/AlexShrestha/vivo.git
cd vivo
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env and fill in all values — see .env.example for descriptions
```

See [Environment Variables](#environment-variables) for what each key does.

### 3. Add your assets

These files are NOT in git (too large / personal). Place them in the workspace root (or update paths in pipeline scripts):

| File | Purpose | Where used |
|------|---------|------------|
| `vivo-face.jpg` | Your face (400x400 JPG, frontal, good lighting) | GPU `/briefing` endpoint as `face_sample` |
| `voice.wav` | Your voice reference (WAV, 30-66s) | GPU TTS voice cloning |

> **Note:** Use `vivo-face.jpg` (not the `.mp4`) for GPU API calls — the server expects JPG.

### 4. Configure GPU server URL

The GPU URL changes every time ngrok restarts. Update it in two places:

- `.env` → `GPU_API_URL`
- `configs/vivo.json` → `GPU_API_URL`

Or use the Tailscale hostname (`vad-serv-1.tail5fdf86.ts.net`) which is stable when Tailscale VPN is active.

---

## Running the Pipeline

### Quick start (recommended)

```bash
# Run full pipeline: gather → score → script → TTS → video → Telegram
npm run briefing

# Faster variant (skips some optional steps)
npm run briefing:fast

# E2E test against VIVO factory API
npm run briefing:e2e
```

### Manual step-by-step

```bash
# 1. Gather stories from all sources
node pipeline/gather-context.mjs

# 2. Score and select 10 stories with Marble
node pipeline/marble-editorial.mjs

# 3. Generate voice audio
node pipeline/synthesize-voice.mjs

# 4. Generate talking-head video (GPU)
node pipeline/generate-talking-head.mjs

# 5. Composite backgrounds (GPU)
node pipeline/compose-talking-head-backgrounds.mjs

# 6. TikTok render + captions
node pipeline/tiktok-video-renderer.mjs
node pipeline/vivo-caption-postprocessor.mjs

# 7. Deliver to Telegram
node pipeline/deliver-telegram.mjs
```

### Local GPU mock (for testing without the real GPU server)

```bash
npm run gpu:mock
# Runs a local mock server on port 8000 that accepts all GPU endpoints
# and returns fake job IDs + dummy outputs
```

---

## GPU Server

**Hardware:** RTX 5060 Ti (Ilia's machine — @ilia_zelenkin on Telegram)

**Access options:**
- **ngrok** — URL changes on every restart, check `jarvis-dashboard/briefing/data/gpu-server.json`
- **Tailscale** — stable hostname: `vad-serv-1.tail5fdf86.ts.net` (requires Tailscale VPN active)

### GPU Endpoints

| Endpoint | Method | Purpose | Output |
|----------|--------|---------|--------|
| `GET /health` | GET | Server status + GPU detection | JSON status |
| `POST /briefing` | POST | Script + voice + face → lip-synced video | 1920x1080 MP4 |
| `POST /briefing-with-background` | POST | Same + background image compositing | 512x512 MP4 |
| `POST /tts` | POST | Text + voice ref → audio | WAV |
| `POST /generate-image` | POST | Text prompt → image (Flux) | PNG |
| `GET /status/{job_id}` | GET | Poll async job status | JSON |

**Important:** `/briefing` → 1080p with correct face identity. `/briefing-with-background` → 512x512, may use default face. Prefer `/briefing` + composite backgrounds client-side.

### GPU API Request format (`/briefing`)

```json
{
  "script": "Today's briefing...",
  "voice_id": "alex",
  "face_id": "alex",
  "face_sample": "<base64-encoded-jpg>"
}
```

Headers: `x-api-key: <GPU_API_KEY>`

Jobs are async — poll `GET /status/{job_id}` until `status === "completed"`, then download from `video_url`.

---

## N8N Workflow (Alternative Pipeline)

An N8N workflow handles the full pipeline as an alternative to running the Node scripts directly.

- **File:** `n8n/workflow.json` — import this into your N8N instance
- **Host:** `72.60.70.221:5678` (VPS, accessible over internet)
- **Trigger:** POST webhook at `/webhook/daily-briefing`
- **JWT token:** expires ~every 2 weeks — regenerate in N8N UI → Settings → API Keys

### Import workflow

1. Open N8N at `http://72.60.70.221:5678`
2. Go to **Workflows → Import**
3. Upload `n8n/workflow.json`
4. Set credentials: OpenAI API key, Telegram bot token
5. Activate the workflow

### Trigger the workflow from Mac

```bash
node pipeline/gather-context.mjs --send-to-n8n
# OR manually:
curl -X POST http://72.60.70.221:5678/webhook/daily-briefing \
  -H "Content-Type: application/json" \
  -d @jarvis-dashboard/briefing/data/last-context.json
```

---

## Telegram Setup

- **Bot:** @Jarviswilldoitbot (token in `.env` → `TELEGRAM_BOT_TOKEN`)
- **Personal DM chat ID:** `968522464`
- **VIVO group chat ID:** `-5140692522`

Feedback buttons (👍 More / 👎 Less) are sent per story. Reactions are captured by the Telegram bot and fed into Marble via `pipeline/marble-feedback-bridge.mjs`.

---

## Story Sources

Configured in `pipeline/adapters/index.js`. Enable/disable per source:

| Source | Adapter | API Key Required |
|--------|---------|-----------------|
| HackerNews | `hackernews.js` | No |
| Reddit trending | `reddit-trending.js` | No |
| Reddit (subreddit posts) | `adapters/redditAdapter.mjs` | No |
| NewsAPI | `newsapi.js` | Yes (`NEWSAPI_KEY`) |
| Product Hunt | `producthunt.js` | No (scrape) |
| Indie Hackers | `indie-hackers.js` | No (scrape) |
| Google Trends | `google-trends.js` | No |
| Twitter trending | `twitter-trending.js` | No (scrape) |
| RSS feeds | `rss.js` | No |
| Eventbrite events | _(in gather-context.mjs)_ | Optional (`EVENTBRITE_API_KEY`) |
| Meetup events | _(in gather-context.mjs)_ | Optional (`MEETUP_API_KEY`) |

---

## Marble Integration

Marble is the adaptive recommendation engine that learns what you like.

- **Repo:** `~/repos/marble`
- **How it works:** Each story is scored based on your KG profile (interests, reactions, engagement). Reactions (👍/👎) update the KG and shift future scores.
- **Editorial config:** `configs/vivo.json` → `source_mix` controls story category ratios (news/local_event/product)
- **Feedback bridge:** `pipeline/marble-feedback-bridge.mjs` — receives Telegram callback queries and writes them to Marble KG

---

## Environment Variables

Full reference — see `.env.example` for copy-paste template.

| Variable | Required | Description |
|----------|----------|-------------|
| `GPU_API_URL` | Yes | GPU server URL (ngrok or Tailscale) |
| `GPU_API_KEY` | Yes | GPU server API key |
| `VIVO_API_URL` | Yes* | VIVO factory API URL |
| `VIVO_API_KEY` | Yes* | VIVO factory API key |
| `VIVO_FACTORY_ID` | Yes* | Factory ID for VIVO API |
| `VIVO_AUDIENCE_ID` | Yes* | Audience ID for VIVO API |
| `VIVO_INSTANCE_ID` | Yes* | Instance ID for VIVO API |
| `N8N_URL` | Yes† | N8N host URL |
| `N8N_WEBHOOK_URL` | Yes† | N8N daily briefing webhook |
| `N8N_API_KEY` | Yes† | N8N JWT API key |
| `ANTHROPIC_API_KEY` | Yes | Claude API key |
| `OPENAI_API_KEY` | Yes | OpenAI API key (script generation) |
| `NEWSAPI_KEY` | Yes | NewsAPI key (news stories) |
| `TELEGRAM_BOT_TOKEN` | Yes | Telegram bot token |
| `EVENTBRITE_API_KEY` | No | Eventbrite local events |
| `MEETUP_API_KEY` | No | Meetup local events |
| `VIVO_HEAD_POSITION` | No | Talking head position (default: `bottom-center`) |
| `VIVO_USER_ID` | No | Marble user ID (default: `local`) |
| `KG_PROFILE_URL` | No | Marble KG profile API URL |
| `VIVO_KG_REACTIONS` | No | Enable KG reactions (`true`/`false`) |
| `VIVO_PER_STORY` | No | Per-story TTS chunking (default: `true`) |
| `PRISM_HYBRID` | No | Marble hybrid ranking (default: `false`) |

\* Required only for `run-vivo-e2e.mjs` / VIVO factory API usage
† Required only for N8N workflow pipeline

---

## File Structure

```
vivo/
├── pipeline/               # All pipeline code
│   ├── generate-briefing.mjs          # Main orchestrator (full pipeline)
│   ├── run-briefing-pipeline.mjs      # Production runner
│   ├── run-vivo-fast.mjs              # Fast variant
│   ├── run-vivo-e2e.mjs               # E2E test runner (VIVO factory API)
│   ├── gather-context.mjs             # Story gathering from all sources
│   ├── marble-editorial.mjs           # Marble-powered story scoring + selection
│   ├── synthesize-voice.mjs           # TTS voice synthesis (GPU)
│   ├── generate-talking-head.mjs      # Talking head video (GPU)
│   ├── compose-talking-head-backgrounds.mjs  # Background compositing
│   ├── tiktok-video-renderer.mjs      # 9:16 TikTok format renderer
│   ├── vivo-caption-postprocessor.mjs # Caption burning (FFmpeg)
│   ├── caption-generator.mjs          # ASS/SRT caption generation
│   ├── deliver-telegram.mjs           # Telegram delivery
│   ├── send-story-reactions.mjs       # Per-story feedback buttons
│   ├── marble-feedback-bridge.mjs     # Telegram reactions → Marble KG
│   ├── vivo-api-client.mjs            # VIVO factory API client
│   ├── kg-source-selector.mjs         # KG-driven source selection
│   ├── mock-gpu-node-server.cjs       # Local GPU mock for testing
│   └── adapters/                      # Story source adapters
│       ├── index.js                   # SourcesManager (main entry)
│       ├── hackernews.js
│       ├── newsapi.js
│       ├── reddit-trending.js
│       ├── redditAdapter.mjs
│       ├── indie-hackers.js
│       ├── producthunt.js
│       ├── google-trends.js
│       ├── twitter-trending.js
│       └── rss.js
├── n8n/
│   └── workflow.json       # N8N workflow (import into N8N UI)
├── site/                   # Landing page (vivotevivo.com)
│   ├── index.html
│   └── demo.mp4
├── api/
│   └── signup.js           # Vercel serverless: waitlist signup
├── .env.example            # All env vars with descriptions
├── .gitignore
├── package.json
├── vercel.json             # Vercel deployment config (landing page)
├── ASSETS.md               # Asset file inventory + requirements
└── GOALS.md                # Quality bar + pipeline goals
```

---

## Known Issues

### Voice truncation
F5-TTS/Spark-TTS cuts off scripts longer than ~20-25 seconds. Fix: set `VIVO_PER_STORY=true` to use per-story TTS chunking with concat. Currently partially implemented.

### Resolution mismatch
`/briefing-with-background` produces 512x512. Use `/briefing` for 1080p and composite backgrounds client-side using `compose-talking-head-backgrounds.mjs`.

### GPU URL changes on ngrok restart
After Ilia restarts the server, update `GPU_API_URL` in `.env` and `configs/vivo.json`. Use Tailscale hostname to avoid this.

### N8N JWT token expiry
N8N API key expires every ~2 weeks. Regenerate in N8N UI → Settings → API Keys → Create new key. Update `N8N_API_KEY` in `.env`.

### Dead code / not wired
TikTok renderer, caption burning, per-story segments, and transitions are all implemented but not fully wired into `generate-briefing.mjs`. They work standalone but need to be connected.

---

## Related Repos

- [marble](https://github.com/AlexShrestha/marble) — Adaptive recommendation engine (must be cloned at `~/repos/marble`)
- [jarvis-workspace](https://github.com/AlexShrestha/jarvis-workspace) — Jarvis OS workspace (pipeline runs from here day-to-day)

---

## Contact

- **GPU server:** Ilia Zelenkin — @ilia_zelenkin on Telegram
- **Telegram bot:** @Jarviswilldoitbot
