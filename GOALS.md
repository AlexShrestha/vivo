# VIVO Goals

## Vision
A daily 60-second AI video briefing — your face, your voice, your top stories — delivered automatically to Telegram every morning. TikTok-quality production with zero manual effort.

## Current State (2026-03-26)
- Pipeline architecture: **complete**
- Story gathering + Marble scoring: **working**
- GPU video generation: **working** (but face identity wrong, audio truncated)
- Per-story segments: **implemented but not wired**
- Captions: **implemented but not burned into video**
- TikTok renderer: **implemented but dead code**
- Telegram delivery: **working**

## Immediate Goals (This Week)
1. Correct face identity in video output (use vivo-face.jpg, not MP4)
2. Fix voice truncation (per-story TTS chunking)
3. Wire per-story video segments into pipeline
4. Composite story backgrounds behind talking head
5. Burn captions into video
6. Produce first complete daily briefing video

## Quality Bar
- [ ] Alex's actual face (not stock)
- [ ] Full-length audio matching script (~60-90s total)
- [ ] Per-story background images visible
- [ ] Word-by-word captions readable
- [ ] 9:16 vertical format (TikTok-ready)
- [ ] Smooth transitions between stories
- [ ] Delivered to Telegram automatically

## Stretch Goals
- Background music (low-volume royalty-free)
- Intro/outro bumpers
- Dynamic head movement (not static)
- Multiple face angles
- Direct TikTok/Instagram upload
