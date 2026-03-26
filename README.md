# VIVO — AI Daily Video Briefing Pipeline

**Private repo** — daily AI-generated video briefings with voice-cloned talking head, Marble-scored story selection, and TikTok-quality output.

## What VIVO Does

Every day, VIVO:
1. Gathers top stories from 9 sources (HackerNews, Reddit, RSS, Twitter, etc.)
2. Scores and selects 10 stories using **Marble** (adaptive recommendation engine)
3. Generates an editorial script with AI narration
4. Produces a voice-cloned talking head video (your face + your voice)
5. Adds per-story background images, captions, and transitions
6. Delivers to Telegram with reaction buttons for feedback loop

## Architecture

```
Sources (9 adapters) → Marble Scoring → Editorial Script
    ↓                                        ↓
Story Images (GPU)                    Per-Story TTS (GPU)
    ↓                                        ↓
Background Compositing ←──── Lip-Synced Talking Head (GPU)
    ↓
Caption Burning (FFmpeg) → 9:16 TikTok Format → Telegram Delivery
```

## GPU Server

- **Hardware:** RTX 5060 Ti (Ilia's machine)
- **Access:** HTTPS via ngrok (URL changes on restart)
- **TTS:** Spark-TTS / F5-TTS with voice cloning from 66s reference
- **Lip-sync:** Wan 2.5 / FaceFusion
- **Image gen:** Flux diffusion model

### Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/health` | GET | Server status + GPU detection |
| `/briefing` | POST | Script + voice + face → lip-synced video (1080p) |
| `/briefing-with-background` | POST | Same + background image compositing (512x512) |
| `/video-briefing` | POST | Alternative video endpoint |
| `/generate-image` | POST | Text prompt → image (Flux) |
| `/tts` | POST | Text + voice ref → audio WAV |
| `/status/{job_id}` | GET | Poll async job status |

### Key Difference
- `/briefing` → **1920x1080** output, correct face identity
- `/briefing-with-background` → **512x512** output, may use default face

## Assets

| Asset | Path | Format | Purpose |
|-------|------|--------|---------|
| Face reference | `vivo-face.jpg` | 400x400 JPG | Alex's face for lip-sync |
| Face video | `vivo-face-reference.mp4` | 400x400 MP4, 23.7s | Extended face reference |
| Voice reference | `voice.wav` | WAV, 66s | Alex's voice for TTS cloning |
| GPU config | `configs/vivo.json` | JSON | GPU URL, API keys |
| GPU server details | `jarvis-dashboard/briefing/data/gpu-server.json` | JSON | Endpoints, ngrok URL |

## Pipeline Code

| File | Purpose |
|------|---------|
| `jarvis-dashboard/briefing/generate-briefing.mjs` | Main pipeline orchestrator |
| `jarvis-dashboard/briefing/gather-context.mjs` | Story gathering from 9 sources |
| `jarvis-dashboard/briefing/synthesize-voice.mjs` | TTS voice synthesis |
| `jarvis-dashboard/briefing/generate-talking-head.mjs` | Talking head generation |
| `jarvis-dashboard/briefing/compose-talking-head-backgrounds.mjs` | Background compositing |
| `jarvis-dashboard/briefing/tiktok-video-renderer.mjs` | TikTok 9:16 format renderer |
| `jarvis-dashboard/briefing/vivo-caption-postprocessor.mjs` | Caption burning |
| `jarvis-dashboard/briefing/caption-generator.mjs` | ASS/SRT caption generation |
| `jarvis-dashboard/briefing/marble-editorial.mjs` | Marble-powered editorial |
| `jarvis-dashboard/briefing/test-video-generation.mjs` | GPU video test script |

## Known Issues & Status

See [GitHub Issues](https://github.com/AlexShrestha/vivo/issues) for current cards.

### Voice Truncation
F5-TTS/Spark-TTS truncates scripts longer than ~20-25 seconds. Fix: per-story chunking with concat.

### Resolution
`/briefing-with-background` produces 512x512. Use `/briefing` for 1080p and composite backgrounds client-side.

### Dead Code
TikTok renderer, caption burning, per-story segments, and transitions are all implemented but not wired into the main pipeline.

## Telegram Delivery

- **Bot:** @Jarviswilldoitbot
- **VIVO Group:** `-5140692522`
- **Alex DM:** `968522464`
- **Feedback:** 👍/👎 reaction buttons feed back into Marble

## Related Repos

- [marble](https://github.com/AlexShrestha/marble) — Adaptive recommendation engine
- [jarvis-workspace](https://github.com/AlexShrestha/jarvis-workspace) — Jarvis OS workspace
