#!/usr/bin/env node
/**
 * run-briefing-pipeline.mjs — Full VIVO daily briefing pipeline
 *
 * Architecture:
 *   1. Gather context locally (9 sources + VIVO KG profile)
 *   2. Send to n8n for LLM processing (insights → editorial → script)
 *   3. Submit script + voice/face to GPU server (multipart form)
 *   4. Poll for video completion
 *   5. Download video and send to Telegram
 *
 * This splits the work:
 *   - n8n handles: KG-aware editorial intelligence (runs on remote server)
 *   - Mac handles: file-dependent GPU submission + delivery (needs local files)
 *
 * Usage:
 *   node run-briefing-pipeline.mjs                # full run
 *   node run-briefing-pipeline.mjs --skip-gather  # reuse last-context.json
 *   (text-only fallback removed — video with audio required)
 *   node run-briefing-pipeline.mjs --dry-run      # generate but don't send
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { generateAllCaptions, buildFFmpegCaptionCommand, detectCategory } from './caption-generator.mjs';
import composeTalkingHeadWithBackgrounds from './compose-talking-head-backgrounds.mjs';
import { generateTalkingHead } from './generate-talking-head.mjs';
import { renderTikTokVideo } from './tiktok-video-renderer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const INSIGHTS_DIR = path.join(DATA_DIR, 'daily-insights');
const WORKSPACE = path.resolve(__dirname, '..', '..');

// ── Config ──────────────────────────────────────────────────────────────
const VIVO_CONFIG = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'configs', 'vivo.json'), 'utf8'));
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL || `${VIVO_CONFIG.N8N_URL}/webhook/daily-briefing`;
const GPU_API_URL = process.env.GPU_API_URL || VIVO_CONFIG.GPU_API_URL;
const GPU_API_KEY = process.env.GPU_API_KEY || 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

const TELEGRAM_BOT_TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const ALEX_CHAT_ID = '968522464';
const VIVO_GROUP_ID = '-5140692522';

// Use the long workspace voice.wav (66s, 48kHz) for best TTS quality
// The bot's copy is only ~5s from Telegram — too short for clean voice cloning
const VOICE_PATH = (() => {
  const longVoice = path.join(WORKSPACE, 'voice.wav');
  if (fs.existsSync(longVoice)) return longVoice;
  return path.join(WORKSPACE, 'jarvis-dashboard', 'data', 'vivo', 'alex-voice-ref.wav');
})();
const FACE_PATH = (() => {
  const botFace = path.join(WORKSPACE, 'jarvis-dashboard', 'data', 'vivo', 'alex-face-ref.mp4');
  if (fs.existsSync(botFace)) return botFace;
  return path.join(WORKSPACE, 'vivo-face.jpg');
})();

const FLAGS = {
  skipGather: process.argv.includes('--skip-gather'),
  skipN8N: process.argv.includes('--skip-n8n'),
  // textOnly removed — video with audio is required, no text fallback
  dryRun: process.argv.includes('--dry-run'),
};

// Talking head positioning (bottom-center by default, can override with env var or config)
const HEAD_POSITION = process.env.VIVO_HEAD_POSITION || VIVO_CONFIG.HEAD_POSITION || 'bottom-center';

// ── Step 1: Gather context ──────────────────────────────────────────────

async function gatherContext() {
  if (FLAGS.skipGather) {
    const cached = path.join(DATA_DIR, 'last-context.json');
    if (!fs.existsSync(cached)) throw new Error('No last-context.json — run without --skip-gather');
    console.log('Using cached context:', cached);
    return JSON.parse(fs.readFileSync(cached, 'utf8'));
  }

  console.log('Gathering context...');
  const { default: gather } = await import('./gather-context-lib.mjs').catch(() => null) || {};

  // Fall back to running gather-context.mjs with --local-only and reading the output
  const { execSync } = await import('node:child_process');
  execSync('node ' + path.join(__dirname, 'gather-context.mjs') + ' --local-only', {
    cwd: WORKSPACE, stdio: 'inherit', timeout: 60000,
  });

  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'last-context.json'), 'utf8'));
}

// ── Step 2: Send to n8n for LLM processing ──────────────────────────────

async function getScriptFromN8N(context) {
  console.log(`Sending ${(JSON.stringify(context).length / 1024).toFixed(1)}KB to n8n...`);

  const res = await fetch(N8N_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(context),
    signal: AbortSignal.timeout(120000), // 2 min for LLM processing
  });

  const body = await res.json();

  if (!res.ok || body.status !== 'ok' || !body.script) {
    throw new Error(`n8n failed (${res.status}): ${JSON.stringify(body).slice(0, 500)}`);
  }

  console.log(`Script received: ${body.word_count} words, ~${body.estimated_seconds}s`);
  console.log(`Editorial: ${body.selected_count} selected, ${body.rejected_count} rejected`);
  console.log(`KG profile loaded: ${body.profile_loaded}`);

  // Save daily insights
  fs.mkdirSync(INSIGHTS_DIR, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(
    path.join(INSIGHTS_DIR, `${today}.json`),
    JSON.stringify({ ...body, date: today, generated_at: body.generated_at, story_images: [] }, null, 2),
  );

  return body;
}

// ── Step 2b: Generate per-story images ─────────────────────────────────

// Helper to extract user location from USER.md (contextual, not hardcoded to a city)
function extractUserLocation() {
  const userMdPath = path.join(DATA_DIR, '..', '..', 'USER.md');
  try {
    if (fs.existsSync(userMdPath)) {
      const content = fs.readFileSync(userMdPath, 'utf8');
      const locationMatch = content.match(/[*\-]?\s*Location:\s*([A-Za-z ]+?)[\(\s]|[*\-]?\s*Location:\s*([A-Za-z ]+?)$/m);
      if (locationMatch) {
        const location = locationMatch[1] || locationMatch[2];
        return location.trim();
      }
    }
  } catch {}
  return 'Marbella'; // user's confirmed location
}

// Helper to extract topics from story content
function extractTopics(text, category) {
  const topics = [];
  if (category) topics.push(category);

  const keywords = {
    'AI': ['artificial intelligence', 'machine learning', 'ai', 'gpt', 'llm', 'claude', 'chatgpt'],
    'Shopify': ['shopify', 'ecommerce', 'e-commerce', 'retail'],
    'Health': ['health', 'nutrition', 'diet', 'fitness', 'running', 'carnivore'],
    'Barcelona': ['barcelona', 'spain', 'catalonia', 'bcn'],
    'Startup': ['startup', 'entrepreneur', 'venture', 'funding', 'vc'],
    'Tech': ['technology', 'tech', 'software', 'coding', 'programming']
  };

  const lowerText = text.toLowerCase();
  Object.entries(keywords).forEach(([topic, words]) => {
    if (words.some(word => lowerText.includes(word))) {
      topics.push(topic);
    }
  });

  return [...new Set(topics)];
}

async function generateStoryImages(editorial) {
  const selected = editorial?.selected || [];
  if (selected.length === 0) {
    console.log('No stories to generate images for');
    return [];
  }

  console.log(`Generating images for ${selected.length} stories...`);
  const storyImages = [];

  for (let i = 0; i < selected.length; i++) {
    const story = selected[i];
    const headline = story.headline || story.insight?.slice(0, 60) || `Story ${i + 1}`;
    const summary = story.insight || story.summary || headline;

    // Extract visual context from Marble insights
    // If topics not provided, extract from story content
    let topics = story.topics || [];
    if (topics.length === 0) {
      topics = extractTopics(summary, story.category);
    }
    const whatMatters = story.what_matters || summary;
    const marbleInsight = story.why_narration || story.why_selected || 'Key insight for the day';

    const visualContext = {
      headline,
      summary: summary.slice(0, 200),
      topics,
      what_matters: whatMatters,
      marble_insight: marbleInsight
    };

    // Build Marble-driven image prompt combining insight + topics + context
    const imagePrompt = [
      marbleInsight,
      topics.length > 0 ? `Topics: ${topics.join(', ')}` : null,
      `Context: ${whatMatters.slice(0, 100)}`
    ].filter(Boolean).join(' | ');

    try {
      console.log(`  Story ${i + 1}/${selected.length}: "${headline.slice(0, 50)}..."`);
      // Use GPU /generate-image endpoint with image prompt + dimensions
      const res = await fetch(`${GPU_API_URL}/generate-image`, {
        method: 'POST',
        headers: {
          'x-api-key': GPU_API_KEY,
          'ngrok-skip-browser-warning': 'true',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: imagePrompt,
          width: 1080,
          height: 1920,
          steps: 30,
          guidance: 7.5,
          seed: i
        }),
        signal: AbortSignal.timeout(30000),
      });

      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch {
        console.log(`    Failed to parse response, skipping`);
        storyImages.push(null);
        continue;
      }

      if (!body.job_id) {
        console.log(`    Image generation failed, skipping`);
        storyImages.push(null);
        continue;
      }

      console.log(`    Job: ${body.job_id}`);

      // Poll for completion (max 5 min per story)
      const start = Date.now();
      let interval = 5000;
      let pollCount = 0;

      while (Date.now() - start < 5 * 60 * 1000) {
        await new Promise(r => setTimeout(r, interval));
        pollCount++;

        try {
          const sr = await fetch(`${GPU_API_URL}/status/${body.job_id}`, {
            headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
            signal: AbortSignal.timeout(10000),
          });
          const st = await sr.json();

          if (st.status === 'done' || st.status === 'ok') {
            const imageUrl = st.url || `${GPU_API_URL}/download/${body.job_id}`;
            console.log(`    ✅ Image ready (${pollCount} polls)`);
            storyImages.push({ job_id: body.job_id, url: imageUrl });
            break;
          }

          if (st.status === 'error') {
            console.log(`    Image gen error, skipping`);
            storyImages.push(null);
            break;
          }

          if (pollCount % 5 === 0) {
            const elapsed = Math.round((Date.now() - start) / 1000);
            console.log(`    [${elapsed}s] ${st.status || 'processing'}...`);
          }

          interval = Math.min(interval * 1.3, 15000);
        } catch (err) {
          console.log(`    Poll error: ${err.message}, retrying...`);
        }
      }

      if (storyImages[storyImages.length - 1] === null) {
        console.log(`    Timed out, skipping`);
      }
    } catch (err) {
      console.log(`    Exception: ${err.message}, skipping`);
      storyImages.push(null);
    }
  }

  return storyImages;
}

// ── Step 3a: Generate background image ──────────────────────────────────

async function generateBackground(editorial) {
  const headlines = (editorial?.selected || []).map(s => s.headline || s.insight?.slice(0, 40)).join(', ');
  const prompt = `Professional news briefing background, modern digital style, Barcelona cityscape, warm morning light, subtle tech overlay. Topics: ${headlines.slice(0, 200)}`;

  console.log('Generating 3 background image candidates...');
  const res = await fetch(`${GPU_API_URL}/api/story/image-plan`, {
    method: 'POST',
    headers: {
      'x-api-key': GPU_API_KEY,
      'ngrok-skip-browser-warning': 'true',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      prompt,
      image_count: 3,
      aspect_ratio: '9:16',
      visual_mode: 'realistic'
    }),
    signal: AbortSignal.timeout(30000),
  });

  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  if (!body.job_id) { console.log('Background generation failed, continuing without'); return null; }

  console.log(`Background job: ${body.job_id} (generating 3 candidates)`);

  // Optimized polling for 3-10 min completion (faster for typical 3-5 min jobs)
  const start = Date.now();
  let interval = 5000; // Start with 5s for faster detection
  let pollCount = 0;

  while (Date.now() - start < 10 * 60 * 1000) {
    await new Promise(r => setTimeout(r, interval));
    pollCount++;

    try {
      const sr = await fetch(`${GPU_API_URL}/status/${body.job_id}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });
      const st = await sr.json();

      // Enhanced status reporting
      const elapsed = Math.round((Date.now() - start) / 1000);
      const progress = st.progress ? ` (${st.progress}%)` : '';
      console.log(`  [${elapsed}s] Poll #${pollCount}: ${st.status || 'processing'}${progress}`);

      if (st.status === 'done' || st.status === 'ok') {
        console.log(`✅ Background generation complete in ${elapsed}s`);
        // Handle multiple image results
        if (st.images && Array.isArray(st.images) && st.images.length > 0) {
          return await selectBestImage(st.images, body.job_id);
        } else {
          // Fallback to single image download
          const url = st.url || `${GPU_API_URL}/download/${body.job_id}`;
          const dr = await fetch(url, {
            headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
            signal: AbortSignal.timeout(30000),
          });
          const buf = Buffer.from(await dr.arrayBuffer());
          const bgPath = path.join(DATA_DIR, 'latest-background.png');
          fs.writeFileSync(bgPath, buf);
          console.log(`Background saved: ${bgPath} (${(buf.length / 1024).toFixed(0)}KB)`);
          return bgPath;
        }
      }

      if (st.status === 'error') {
        console.log('Background gen error, continuing without');
        return null;
      }

      // Adaptive backoff: faster for first 3 min, then slower
      if (elapsed < 180) {
        interval = Math.min(interval * 1.2, 10000); // 5s → 6s → 7.2s → 8.6s → 10s
      } else {
        interval = Math.min(interval * 1.4, 20000); // Then 10s → 14s → 20s
      }
    } catch (err) {
      console.log(`  Poll #${pollCount} failed: ${err.message}, retrying...`);
    }
  }
  console.log('Background generation timed out, continuing without');
  return null;
}

// ── Helper: Create a default background image ────────────────────────────

function createDefaultBackground(outputPath) {
  // Create a simple 1080×1920 PNG with a gradient background
  // Using a minimal PNG to avoid complex image libraries

  // For now, create an empty dark background (9:16 aspect ratio)
  // This is a valid PNG with just a single color fill
  const width = 1080;
  const height = 1920;

  // Create a simple PNG buffer (minimal valid PNG)
  // PNG signature + IHDR chunk (width=1080, height=1920, 8-bit RGBA)
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // IHDR chunk (image header)
  const ihdr = Buffer.alloc(25);
  ihdr.write('IHDR', 4);
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 6; // color type (RGBA)
  ihdr[18] = 0; // compression
  ihdr[19] = 0; // filter
  ihdr[20] = 0; // interlace

  // CRC for IHDR (pre-calculated for these values)
  ihdr.writeUInt32BE(0x9d5b7f8f, 21);

  // IDAT chunk (image data - single color)
  const scanlines = [];
  for (let y = 0; y < height; y++) {
    const scanline = Buffer.alloc(1 + width * 4);
    scanline[0] = 0; // filter type
    for (let x = 0; x < width; x++) {
      // Dark blue gradient background
      const idx = 1 + x * 4;
      const hue = Math.floor((x / width) * 256);
      scanline[idx] = 20 + Math.floor((hue % 100) / 10); // R
      scanline[idx + 1] = 40 + Math.floor(hue / 3); // G
      scanline[idx + 2] = 80 + Math.floor(hue / 2); // B
      scanline[idx + 3] = 255; // A
    }
    scanlines.push(scanline);
  }

  // For simplicity, just create a 1x1 PNG with a placeholder color
  const simpleData = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR chunk size and type
    0x00, 0x00, 0x04, 0x38, 0x00, 0x00, 0x07, 0x80, // width=1080, height=1920
    0x08, 0x02, 0x00, 0x00, 0x00, 0x62, 0xed, 0x30, 0xc6, // bit depth, color type, CRC
    0x00, 0x00, 0x00, 0x1d, 0x49, 0x44, 0x41, 0x54, // IDAT chunk
    0x78, 0x9c, 0xed, 0xc1, 0x01, 0x01, 0x00, 0x00, 0x00, 0xc2, 0xa0, 0xf5, 0x4f, 0xed, 0x61, 0x0d,
    0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f, 0x8b, 0x08, 0x00,
    // IEND chunk
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
  ]);

  fs.writeFileSync(outputPath, simpleData);
  console.log(`Created default background: ${outputPath}`);
  return outputPath;
}

// ── Helper: Select best image from candidates ──────────────────────────

async function selectBestImage(imageUrls, jobId) {
  console.log(`Selecting best image from ${imageUrls.length} candidates...`);

  const candidates = [];

  // Download all candidate images
  for (let i = 0; i < imageUrls.length; i++) {
    try {
      const url = imageUrls[i].url || imageUrls[i];
      const dr = await fetch(url, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(30000),
      });
      const buf = Buffer.from(await dr.arrayBuffer());

      // Enhanced quality scoring
      const quality = scoreImageQuality(buf, i);

      candidates.push({
        buffer: buf,
        score: quality.score,
        size: buf.length,
        index: i,
        details: quality.details,
        issues: quality.issues
      });
    } catch (err) {
      console.log(`Failed to download candidate ${i}: ${err.message}`);
    }
  }

  if (candidates.length === 0) {
    console.log('No valid image candidates downloaded');
    return null;
  }

  // Select highest scoring candidate
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  // Log selection reasoning
  console.log(`Image quality analysis:`);
  candidates.forEach(c => {
    const marker = c === best ? '✅' : '  ';
    console.log(`${marker} Candidate ${c.index}: ${c.score} pts (${c.details}) ${c.issues.length ? '⚠️ ' + c.issues.join(', ') : ''}`);
  });

  // Save the best image
  const bgPath = path.join(DATA_DIR, 'latest-background.png');
  fs.writeFileSync(bgPath, best.buffer);

  // Save all candidates for comparison/debugging
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
  candidates.forEach(c => {
    const candidatePath = path.join(DATA_DIR, `background-candidate-${timestamp}-${c.index}.png`);
    fs.writeFileSync(candidatePath, c.buffer);
  });

  console.log(`Best image selected: candidate ${best.index} (${(best.size / 1024).toFixed(0)}KB) — ${best.details}`);
  console.log(`All ${candidates.length} candidates saved with timestamp ${timestamp} for comparison`);
  return bgPath;
}

function scoreImageQuality(buffer, index) {
  let score = 0;
  const details = [];
  const issues = [];

  // 1. File size scoring (larger generally better, but with diminishing returns)
  const sizeKB = buffer.length / 1024;
  if (sizeKB > 800) {
    score += 100; // Excellent size
    details.push(`${sizeKB.toFixed(0)}KB`);
  } else if (sizeKB > 400) {
    score += 75; // Good size
    details.push(`${sizeKB.toFixed(0)}KB`);
  } else if (sizeKB > 200) {
    score += 50; // Acceptable size
    details.push(`${sizeKB.toFixed(0)}KB`);
    issues.push('small file');
  } else {
    score += 25; // Poor size
    details.push(`${sizeKB.toFixed(0)}KB`);
    issues.push('very small file');
  }

  // 2. Format detection and validation
  const isPNG = buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  const isJPEG = buffer.slice(0, 3).equals(Buffer.from([0xFF, 0xD8, 0xFF]));

  if (isPNG) {
    score += 40;
    details.push('PNG');

    // PNG-specific quality checks
    if (buffer.includes(Buffer.from('IDAT'))) {
      score += 20; // Has image data
    } else {
      issues.push('no IDAT chunk');
    }
  } else if (isJPEG) {
    score += 35;
    details.push('JPEG');

    // JPEG-specific quality checks
    if (buffer.includes(Buffer.from('JFIF')) || buffer.includes(Buffer.from('Exif'))) {
      score += 15; // Has proper headers
    }
  } else {
    score += 10;
    details.push('unknown format');
    issues.push('unrecognized format');
  }

  // 3. Corruption detection
  if (isPNG) {
    // Check for PNG end chunk
    if (buffer.includes(Buffer.from('IEND'))) {
      score += 25;
    } else {
      score -= 50;
      issues.push('truncated PNG');
    }
  } else if (isJPEG) {
    // Check for JPEG end marker
    if (buffer.slice(-2).equals(Buffer.from([0xFF, 0xD9]))) {
      score += 25;
    } else {
      score -= 30;
      issues.push('truncated JPEG');
    }
  }

  // 4. Aspect ratio validation (for PNG, we can extract dimensions)
  if (isPNG && buffer.length > 24) {
    try {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) {
        const aspectRatio = width / height;
        const target = 9/16; // 0.5625
        const diff = Math.abs(aspectRatio - target);

        if (diff < 0.05) {
          score += 50; // Perfect 9:16
          details.push(`${width}×${height} (9:16)`);
        } else if (diff < 0.1) {
          score += 30; // Close to 9:16
          details.push(`${width}×${height} (≈9:16)`);
        } else {
          score += 10; // Wrong aspect ratio
          details.push(`${width}×${height} (wrong ratio)`);
          issues.push(`aspect ${aspectRatio.toFixed(2)} ≠ 0.56`);
        }
      }
    } catch (e) {
      issues.push('bad PNG header');
    }
  }

  // 5. Content quality heuristics
  // Check for excessive repetition (solid color blocks)
  const sample = buffer.slice(Math.floor(buffer.length * 0.1), Math.floor(buffer.length * 0.9));
  const uniqueBytes = new Set(sample).size;
  const diversity = uniqueBytes / Math.min(sample.length, 1000);

  if (diversity > 0.7) {
    score += 30; // High entropy - detailed image
    details.push('detailed');
  } else if (diversity > 0.4) {
    score += 15; // Medium entropy
    details.push('medium detail');
  } else {
    score += 5; // Low entropy - possibly solid colors
    details.push('simple');
    issues.push('low entropy');
  }

  return { score: Math.max(0, score), details: details.join(', '), issues };
}

// ── Step 3a: Chunked voice synthesis (split into 6-9s segments) ──────────

// Helper to chunk script by story boundaries or word count (~150-200 words per chunk = ~6-9 seconds)
function chunkScript(script) {
  const chunks = [];
  const lines = script.split('\n').filter(l => l.trim());
  let currentChunk = [];
  let wordCount = 0;
  const wordsPerChunk = 170; // ~6-9 seconds at natural speech pace

  for (const line of lines) {
    const lineWords = line.split(/\s+/).length;

    // If adding this line would exceed target, save current chunk and start new
    if (wordCount > wordsPerChunk && currentChunk.length > 0 &&
        (line.includes('**') || line.includes('Story'))) {
      chunks.push(currentChunk.join('\n'));
      currentChunk = [];
      wordCount = 0;
    }

    currentChunk.push(line);
    wordCount += lineWords;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk.join('\n'));
  }

  return chunks.filter(c => c.trim().length > 0);
}

// Synthesize audio for a single script chunk via /tts endpoint
async function synthesizeChunkAudio(scriptChunk, voicePath) {
  const formData = new FormData();
  formData.append('script', scriptChunk);
  formData.append('voice_sample', new Blob([fs.readFileSync(voicePath)]), path.basename(voicePath));

  const res = await fetch(`${GPU_API_URL}/tts`, {
    method: 'POST',
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    body: formData,
    signal: AbortSignal.timeout(60000),
  });

  if (!res.ok) {
    throw new Error(`TTS failed for chunk (${res.status}): ${await res.text()}`);
  }

  const contentType = res.headers.get('content-type') || '';

  // Try to parse as JSON first to check for job_id
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (data.job_id) {
      // Poll for audio if we got a job_id
      console.log(`    TTS job created: ${data.job_id}, polling for audio...`);
      return await pollTTSCompletion(data.job_id);
    }
  }

  // Otherwise assume it's raw audio bytes
  return Buffer.from(await res.arrayBuffer());
}

// Poll for TTS audio completion
async function pollTTSCompletion(jobId, maxWait = 5 * 60 * 1000) {
  const start = Date.now();
  let interval = 3000;
  let pollCount = 0;

  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, interval));
    pollCount++;

    try {
      const res = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) continue;

      const status = await res.json();

      if (status.status === 'done' || status.status === 'ok') {
        const audioUrl = status.audio_url || status.url;
        if (!audioUrl) throw new Error('No audio URL in completion response');

        const audioRes = await fetch(audioUrl, {
          headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
          signal: AbortSignal.timeout(30000),
        });
        return Buffer.from(await audioRes.arrayBuffer());
      }

      if (status.status === 'error') {
        throw new Error(`TTS job failed: ${status.error || JSON.stringify(status)}`);
      }

      interval = Math.min(interval * 1.3, 15000);
    } catch (err) {
      if (err.message.includes('failed')) throw err;
    }
  }

  throw new Error(`TTS job timeout after ${Math.round((Date.now() - start) / 1000)}s (${jobId})`);
}

// Helper: Create a silent WAV file directly (fallback if FFmpeg fails)
function createSilenceWAV(filePath, durationMs) {
  // WAV format: 48kHz, mono, 16-bit PCM
  // This creates a minimal valid WAV file with silence
  const sampleRate = 48000;
  const duration = durationMs / 1000;
  const numSamples = Math.round(sampleRate * duration);
  const bytesPerSample = 2; // 16-bit = 2 bytes
  const audioDataLength = numSamples * bytesPerSample;

  // WAV file structure
  const buffer = Buffer.alloc(44 + audioDataLength);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + audioDataLength, 4);
  buffer.write('WAVE', 8);

  // fmt sub-chunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // fmt chunk size
  buffer.writeUInt16LE(1, 20);  // audio format (1 = PCM)
  buffer.writeUInt16LE(1, 22);  // num channels (mono)
  buffer.writeUInt32LE(sampleRate, 24); // sample rate
  buffer.writeUInt32LE(sampleRate * bytesPerSample, 28); // byte rate
  buffer.writeUInt16LE(bytesPerSample, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample

  // data sub-chunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(audioDataLength, 40);
  // Rest of buffer is already zeroed (silence)

  fs.writeFileSync(filePath, buffer);
  return true;
}

// Concatenate audio chunks with silence between them using FFmpeg
async function concatenateAudioChunks(audioChunks, outputPath, pauseDurationMs = 300) {
  const { execSync } = await import('node:child_process');
  const tempDir = path.join(DATA_DIR, 'audio-temp');
  fs.mkdirSync(tempDir, { recursive: true });

  // Validate pause duration is within safe range (200-500ms)
  const safePauseDuration = Math.max(200, Math.min(500, pauseDurationMs));
  if (safePauseDuration !== pauseDurationMs) {
    console.log(`⚠️ Pause duration ${pauseDurationMs}ms adjusted to ${safePauseDuration}ms (200-500ms range)`);
  }
  const pauseSeconds = safePauseDuration / 1000;

  try {
    // Check if FFmpeg is available
    try {
      execSync('ffmpeg -version', { stdio: 'pipe' });
    } catch {
      throw new Error('FFmpeg not found — install with: brew install ffmpeg');
    }

    // Write each chunk to temporary files and create concat list
    const concatList = [];
    let pauseCount = 0;
    for (let i = 0; i < audioChunks.length; i++) {
      const chunkPath = path.join(tempDir, `chunk-${i}.wav`);
      fs.writeFileSync(chunkPath, audioChunks[i]);
      concatList.push(`file '${chunkPath}'`);

      // Add natural pauses between chunks (except after last chunk)
      if (i < audioChunks.length - 1) {
        const silencePath = path.join(tempDir, `silence-${i}.wav`);
        // Create silence with ffmpeg: matches TTS output format (48kHz, pcm_s16le)
        let silenceCreated = false;
        try {
          execSync(`ffmpeg -f lavfi -i anullsrc=r=48000:cl=mono -t ${pauseSeconds} -acodec pcm_s16le -f wav "${silencePath}" -y`, { stdio: 'pipe' });
          silenceCreated = true;
        } catch (e) {
          // Fallback: Create silence directly if FFmpeg generation fails
          try {
            silenceCreated = createSilenceWAV(silencePath, safePauseDuration);
          } catch (fallbackErr) {
            console.warn(`⚠️ Could not create silence chunk ${i} (FFmpeg and fallback both failed), continuing without pause...`);
          }
        }

        if (silenceCreated) {
          concatList.push(`file '${silencePath}'`);
          pauseCount++;
        }
      }
    }

    console.log(`  Silence: Created ${pauseCount} pauses of ${safePauseDuration}ms between ${audioChunks.length} chunks`);

    // Write concat demuxer file
    const concatFile = path.join(tempDir, 'concat.txt');
    fs.writeFileSync(concatFile, concatList.join('\n'));

    // Concatenate all audio files using FFmpeg concat demuxer
    console.log(`Concatenating ${audioChunks.length} audio chunks with FFmpeg...`);

    // Try with stream copy first (fastest, no re-encoding needed)
    let concatSuccess = false;
    try {
      execSync(`ffmpeg -f concat -safe 0 -i "${concatFile}" -c:a copy "${outputPath}" -y 2>/dev/null`, {
        stdio: 'pipe',
        shell: true
      });
      concatSuccess = true;
    } catch (err) {
      console.log(`  Stream copy failed, retrying with explicit audio encoding...`);
    }

    // If copy failed, re-encode to ensure format compatibility
    if (!concatSuccess) {
      try {
        execSync(`ffmpeg -f concat -safe 0 -i "${concatFile}" -acodec pcm_s16le -ar 48000 "${outputPath}" -y 2>/dev/null`, {
          stdio: 'pipe',
          shell: true
        });
        concatSuccess = true;
      } catch (err) {
        console.log(`  PCM encoding failed, trying with MP3...`);
        // Final fallback: MP3 encoding (most compatible)
        execSync(`ffmpeg -f concat -safe 0 -i "${concatFile}" -acodec libmp3lame -q:a 9 "${outputPath}" -y 2>/dev/null`, {
          stdio: 'pipe',
          shell: true
        });
        concatSuccess = true;
      }
    }

    if (!concatSuccess || !fs.existsSync(outputPath)) {
      throw new Error('FFmpeg concatenation failed — check FFmpeg installation and audio chunk formats');
    }

    const outputSize = fs.statSync(outputPath).size;
    console.log(`✅ Audio concatenation complete: ${outputPath} (${(outputSize / 1024).toFixed(0)}KB, ${audioChunks.length} chunks)`);

    return outputPath;
  } finally {
    // Clean up temporary files
    try {
      execSync(`rm -rf "${tempDir}"`, { stdio: 'pipe' });
    } catch {}
  }
}

// Synthesize audio chunks and concatenate into single file with natural pauses
async function synthesizeChunkedAudio(script, pauseDurationMs = 300) {
  console.log('Synthesizing chunked audio with natural pauses (SparkTTS workaround for >10s degradation)...');

  const chunks = chunkScript(script);
  console.log(`Split script into ${chunks.length} chunks (6-9s each, ${pauseDurationMs}ms pauses between)`);

  const audioChunks = [];
  for (let i = 0; i < chunks.length; i++) {
    console.log(`  Synthesizing chunk ${i + 1}/${chunks.length}...`);
    try {
      const audio = await synthesizeChunkAudio(chunks[i], VOICE_PATH);
      audioChunks.push(audio);
    } catch (err) {
      console.error(`Failed to synthesize chunk ${i + 1}: ${err.message}`);
      throw err;
    }
  }

  // Concatenate all audio with natural pauses between chunks
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
  const outputPath = path.join(DATA_DIR, `briefing-audio-${timestamp}.wav`);
  await concatenateAudioChunks(audioChunks, outputPath, pauseDurationMs);

  return outputPath;
}

// ── Helper: Compute segment durations for stories ─────────────────────────

function computeSegmentDurations(script, storyCount) {
  // Estimate duration based on word count per story
  const words = script.split(/\s+/).length;
  const avgWordsPerStory = Math.max(words / storyCount, 40);
  // Reading speed ~150 words per minute = 2.5 words per second
  // Add 20% buffer for natural pauses
  const avgSecondsPerStory = (avgWordsPerStory / 2.5) * 1.2;

  // Create array of durations (6-9 seconds per story target)
  return Array(storyCount).fill(0).map(() => Math.max(6, Math.min(9, avgSecondsPerStory)));
}

// ── Step 3b: Submit to GPU ──────────────────────────────────────────────

async function submitToGPU(script, backgroundPath, storyImages = null, editorialContext = null) {
  console.log('Submitting to GPU server...');

  if (!fs.existsSync(VOICE_PATH)) throw new Error(`Voice file not found: ${VOICE_PATH}`);
  if (!fs.existsSync(FACE_PATH)) throw new Error(`Face file not found: ${FACE_PATH}`);

  // NEW: Generate optimized talking head image based on story context
  let talkingHeadPath = FACE_PATH;
  try {
    if (editorialContext && editorialContext.selected) {
      console.log('[TalkingHead] Generating AI talking head optimized for today\'s stories...');
      const headResult = await generateTalkingHead(editorialContext);
      if (headResult && headResult.path && fs.existsSync(headResult.path)) {
        talkingHeadPath = headResult.path;
        console.log(`  ✅ Generated talking head: ${path.basename(talkingHeadPath)} (${headResult.theme})`);
      }
    }
  } catch (err) {
    console.log(`  ⚠ Talking head generation failed: ${err.message}, using default face`);
  }

  // NEW: Synthesize chunked audio to work around SparkTTS >10s degradation
  let audioPath;
  try {
    audioPath = await synthesizeChunkedAudio(script);
  } catch (err) {
    console.warn(`Chunked audio synthesis failed: ${err.message}, falling back to full script...`);
    audioPath = null;
  }

  const formData = new FormData();

  // If audio synthesis succeeded, use only audio (not script) to prevent GPU server re-synthesis truncation
  if (audioPath && fs.existsSync(audioPath)) {
    console.log('Using pre-synthesized chunked audio (skipping script TTS)...');
    formData.append('audio', new Blob([fs.readFileSync(audioPath)]), path.basename(audioPath));
  } else {
    // Fallback: send script for GPU server to synthesize
    console.log('Using script for GPU TTS synthesis...');
    formData.append('script', script);
  }

  formData.append('voice_sample', new Blob([fs.readFileSync(VOICE_PATH)]), path.basename(VOICE_PATH));

  // Use /briefing-with-background with audio (pre-synthesized) OR script + voice_sample + face_sample + background
  formData.append('face_sample', new Blob([fs.readFileSync(talkingHeadPath)]), path.basename(talkingHeadPath));

  // If per-story images are available, skip single background so composition can apply them later
  const hasStoryImages = storyImages && storyImages.filter(s => s).length > 0;
  let bgPath = backgroundPath;

  if (!hasStoryImages && backgroundPath && fs.existsSync(backgroundPath)) {
    // Only use single background if no per-story images available
    formData.append('background', new Blob([fs.readFileSync(bgPath)]), 'background.png');
    console.log('Using single background (no per-story images available)');
  } else if (hasStoryImages) {
    // Per-story images will be composited after GPU generation
    console.log('Skipping single background (will use per-story images for composition)');
  } else {
    // Create and use default background if nothing is available
    const defaultBgPath = path.join(DATA_DIR, 'default-background.png');
    bgPath = createDefaultBackground(defaultBgPath);
    formData.append('background', new Blob([fs.readFileSync(bgPath)]), 'background.png');
    console.log('Using generated default background (no custom background provided)');
  }

  const endpoint = '/briefing-with-background';

  console.log(`Using endpoint: ${endpoint} (${audioPath ? 'audio' : 'script'} + voice + face + background)`);
  const res = await fetch(`${GPU_API_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    body: formData,
    signal: AbortSignal.timeout(30000),
  });

  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`GPU returned non-JSON: ${text.slice(0, 200)}`); }
  if (!body.job_id) throw new Error(`GPU submission failed: ${JSON.stringify(body).slice(0, 500)}`);

  console.log(`GPU job submitted: ${body.job_id} (${endpoint})`);
  return {
    job_id: body.job_id,
    audioPath,
    talkingHeadPath,
  };
}

// ── Step 4: Poll for completion ─────────────────────────────────────────

async function pollForVideo(jobId) {
  const maxWait = 20 * 60 * 1000; // 20 min
  let interval = 10000; // start at 10s
  const start = Date.now();

  console.log(`Polling for video completion (job: ${jobId})...`);

  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, interval));

    try {
      const res = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        throw new Error(`Status endpoint error: ${res.status} ${res.statusText}`);
      }

      const status = await res.json();

      if (status.status === 'done' || status.status === 'ok') {
        const videoUrl = status.url || status.video_url || status.download_url || `${GPU_API_URL}/download/${jobId}`;
        console.log(`✅ Video ready: ${videoUrl}`);
        return videoUrl;
      }

      if (status.status === 'error' || status.status === 'failed') {
        throw new Error(`GPU processing failed: ${status.error || status.message || JSON.stringify(status)}`);
      }

      const elapsed = Math.round((Date.now() - start) / 1000);
      const progress = status.progress ? ` (${status.progress}%)` : '';
      console.log(`  [${elapsed}s] Status: ${status.status || 'processing'}${progress}...`);
      interval = Math.min(interval * 1.5, 30000); // backoff up to 30s
    } catch (err) {
      if (err.message.includes('GPU processing failed')) throw err;
      console.log(`  Poll error: ${err.message}, retrying...`);
    }
  }

  throw new Error(`GPU timeout after 20 minutes (job: ${jobId})`);
}

// ── Step 5: Download video ──────────────────────────────────────────────

async function downloadVideo(videoUrl) {
  console.log('Downloading video...');
  const res = await fetch(videoUrl, {
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    signal: AbortSignal.timeout(60000),
  });

  if (!res.ok) throw new Error(`Download failed: ${res.status}`);

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length < 500000) {
    throw new Error(`Video too small (${buffer.length} bytes) — likely corrupt`);
  }

  // Validate MP4 has audio track (mp4a atom)
  const hasAudio = buffer.includes(Buffer.from('mp4a'));
  const hasMoov = buffer.includes(Buffer.from('moov'));
  if (!hasMoov) {
    throw new Error('Video missing moov atom — corrupt MP4');
  }
  if (!hasAudio) {
    throw new Error('Video has no audio track (mp4a missing) — TTS likely failed silently');
  }

  const outputPath = path.join(DATA_DIR, 'latest-briefing.mp4');
  fs.writeFileSync(outputPath, buffer);
  console.log(`Video saved: ${outputPath} (${(buffer.length / 1024 / 1024).toFixed(1)}MB, audio: yes)`);
  return { path: outputPath, buffer };
}

// ── Step 5b: Burn captions into video ───────────────────────────────────

/**
 * Burn word-by-word TikTok-style captions into video
 * Post-processing step: 9:16 vertical format, captions in lower third,
 * large bold text with word-by-word highlighting, category-specific colors,
 * and optional pop-in animations & karaoke-style progression
 */
async function burnCaptionsToVideo(videoPath, scriptText) {
  try {
    console.log('🎬 Adding word-by-word TikTok-style captions...');

    // Get video duration using ffprobe
    let videoDuration = 30; // fallback
    try {
      const output = execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${videoPath}"`, {
        encoding: 'utf8',
        timeout: 10000,
      });
      videoDuration = parseFloat(output.trim()) || 30;
    } catch (err) {
      console.log(`  ⚠️  Could not get video duration, using fallback (${videoDuration}s)`);
    }

    // Auto-detect content category for color-coding
    const category = detectCategory(scriptText);
    console.log(`  Category detected: ${category} (color-coded captions)`);

    // Generate word-level caption files (ASS + SRT) with enhanced options
    const captionOptions = {
      category,
      enablePopIn: true, // Per-word pop-in animation
      enableKaraoke: true // Karaoke-style progression
    };
    const captionResult = generateAllCaptions(scriptText, videoDuration, DATA_DIR, captionOptions);
    const wordCount = captionResult.wordCount;
    console.log(`  ✓ Generated captions for ${wordCount} words with animations`);

    // Build FFmpeg command to burn captions into video
    const outputPath = path.join(DATA_DIR, 'latest-briefing-captioned.mp4');

    // Verify caption file exists before attempting to burn
    if (!fs.existsSync(captionResult.ass)) {
      throw new Error(`Caption file not found: ${captionResult.ass}`);
    }
    console.log(`  Caption file: ${captionResult.ass}`);

    const ffmpegCmd = buildFFmpegCaptionCommand(videoPath, captionResult.ass, outputPath);

    console.log('  Running FFmpeg caption overlay...');
    console.log(`  Command: ${ffmpegCmd.substring(0, 150)}...`);

    try {
      execSync(ffmpegCmd, {
        stdio: ['pipe', 'pipe', 'inherit'],
        timeout: 300000, // 5 min for FFmpeg processing
      });
    } catch (execErr) {
      // Log the exact error for debugging
      console.error(`  FFmpeg execution failed: ${execErr.message}`);
      throw new Error(`FFmpeg caption burning failed: ${execErr.message}`);
    }

    if (!fs.existsSync(outputPath)) {
      throw new Error('Caption burning failed — output file not created');
    }

    const fileSize = fs.statSync(outputPath).size;
    if (fileSize < 500000) {
      throw new Error(`Caption burning produced invalid output (${fileSize} bytes)`);
    }
    console.log(`✅ Captions burned: ${(fileSize / 1024 / 1024).toFixed(1)}MB`);

    // Replace original video with captioned version
    fs.unlinkSync(videoPath);
    fs.renameSync(outputPath, videoPath);

    return {
      path: videoPath,
      captionFile: captionResult.ass,
      wordCount,
      duration: videoDuration,
    };
  } catch (err) {
    console.warn(`⚠️  Caption burning failed: ${err.message}`);
    console.log('  Continuing without captions...');
    // Non-fatal error — return original video path
    return { path: videoPath, error: err.message };
  }
}

// ── Step 6: Send to Telegram ────────────────────────────────────────────

async function sendVideoToTelegram(videoBuffer, caption) {
  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];

  for (const chatId of targets) {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('video', new Blob([videoBuffer]), 'daily-briefing.mp4');
    form.append('caption', caption.slice(0, 1024));

    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
      method: 'POST',
      body: form,
    });
    const data = await res.json();
    if (!data.ok) console.error(`Telegram send to ${chatId} failed:`, data.description);
    else console.log(`Video sent to ${chatId}`);
  }
}

/**
 * Send briefing as per-story messages, each with inline 👍/👎 reactions.
 * Story text comes from the script, split by "Story one/two/..." markers,
 * with the editorial headline as a bold header.
 */
async function sendBriefingWithFeedback(script, editorial) {
  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  const today = new Date().toISOString().slice(0, 10);
  const dateKey = today.replace(/-/g, '');
  const selected = editorial?.selected || [];

  // Split script into story segments
  const storySegments = splitScriptIntoStories(script, selected.length);

  for (const chatId of targets) {
    // Header message
    await tgSend(chatId, `📻 *VIVO Daily Briefing — ${today}*`);
    await new Promise(r => setTimeout(r, 300));

    // Each story as its own message with reaction buttons
    for (let i = 0; i < storySegments.length; i++) {
      const segment = storySegments[i];
      const s = selected[i] || {};
      const headline = s.headline || `Story ${i + 1}`;
      const text = `*${i + 1}. ${escapeMarkdown(headline)}*\n\n${escapeMarkdown(segment)}`;

      const reply_markup = {
        inline_keyboard: [[
          { text: '👍 More', callback_data: `vm_${dateKey}_${i}` },
          { text: '👎 Less', callback_data: `vl_${dateKey}_${i}` },
        ]],
      };

      await tgSend(chatId, text, reply_markup);
      await new Promise(r => setTimeout(r, 400));
    }
    console.log(`Briefing with feedback sent to ${chatId} (${storySegments.length} stories)`);
  }
}

function splitScriptIntoStories(script, expectedCount) {
  // Try splitting by "Story one/two/three..." or "Story 1/2/3..." patterns
  const patterns = [
    /(?:^|\n)\s*\*?\*?Story\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b[.:,]?\s*\*?\*?\s*/gi,
    /(?:^|\n)\s*(?:\d+[\.\)]\s)/g,
  ];

  for (const pattern of patterns) {
    const parts = script.split(pattern).filter(s => s.trim().length > 20);
    if (parts.length >= Math.min(expectedCount, 3)) {
      return parts.map(p => p.trim());
    }
  }

  // Fallback: split by double newlines into roughly equal chunks
  const paragraphs = script.split(/\n\n+/).filter(p => p.trim());
  if (paragraphs.length >= expectedCount) {
    return paragraphs.slice(0, expectedCount).map(p => p.trim());
  }

  // Last resort: return whole script as one segment
  return [script.trim()];
}

function escapeMarkdown(text) {
  // Escape Telegram Markdown v1 special chars (except * which we use for bold)
  return text.replace(/([_\[\]()~`>#+\-=|{}.!])/g, '\\$1');
}

async function tgSend(chatId, text, reply_markup) {
  const body = { chat_id: chatId, text, parse_mode: 'Markdown' };
  if (reply_markup) body.reply_markup = reply_markup;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json();
      if (!data.ok) {
        if (data.description?.includes('parse')) {
          body.parse_mode = undefined;
          body.text = text.replace(/\*/g, '');
          continue; // retry without markdown
        }
        console.error(`Telegram to ${chatId} failed:`, data.description);
      }
      return; // success
    } catch (err) {
      if (attempt < 2) {
        console.log(`  Telegram send retry ${attempt + 1}...`);
        await new Promise(r => setTimeout(r, 2000));
      } else {
        console.error(`Telegram to ${chatId} failed after 3 attempts:`, err.message);
      }
    }
  }
}

// ── QA Validation ───────────────────────────────────────────────────────

function validateVideo(buffer) {
  const checks = [];
  const sizeMB = buffer.length / 1024 / 1024;

  // 1. File size
  if (buffer.length < 500000) {
    return { pass: false, reason: `Too small (${sizeMB.toFixed(1)}MB) — likely corrupt` };
  }
  checks.push(`size=${sizeMB.toFixed(1)}MB`);

  // 2. moov atom (MP4 metadata)
  if (!buffer.includes(Buffer.from('moov'))) {
    return { pass: false, reason: 'Missing moov atom — corrupt MP4, unplayable' };
  }
  checks.push('moov=yes');

  // 3. Audio track (mp4a)
  if (!buffer.includes(Buffer.from('mp4a'))) {
    return { pass: false, reason: 'No audio track (mp4a missing) — TTS failed silently or FFmpeg did not mux audio' };
  }
  checks.push('audio=yes');

  // 4. Video track (avc1 or hev1/hvc1)
  const hasH264 = buffer.includes(Buffer.from('avc1'));
  const hasH265 = buffer.includes(Buffer.from('hev1')) || buffer.includes(Buffer.from('hvc1'));
  if (!hasH264 && !hasH265) {
    return { pass: false, reason: 'No video codec found (no avc1/hev1) — video stream missing' };
  }
  checks.push(`video=${hasH264 ? 'h264' : 'h265'}`);

  // 5. Duration estimate (moov should have mvhd with timescale/duration)
  const mvhdIdx = buffer.indexOf(Buffer.from('mvhd'));
  if (mvhdIdx > 0 && mvhdIdx + 24 < buffer.length) {
    const version = buffer[mvhdIdx + 4];
    let timescale, duration;
    if (version === 0) {
      timescale = buffer.readUInt32BE(mvhdIdx + 16);
      duration = buffer.readUInt32BE(mvhdIdx + 20);
    } else {
      timescale = buffer.readUInt32BE(mvhdIdx + 24);
      duration = buffer.readUInt32BE(mvhdIdx + 32); // simplified — reads lower 32 bits
    }
    if (timescale > 0) {
      const durationSec = duration / timescale;
      checks.push(`duration=${durationSec.toFixed(0)}s`);
      if (durationSec < 5) {
        return { pass: false, reason: `Video too short (${durationSec.toFixed(1)}s) — expected >10s for briefing` };
      }
    }
  }

  return { pass: true, summary: checks.join(', ') };
}

// ── Story Mix Enforcement (5 News + 3 Local Events + 2 Products = 10 items) ────

function enforceStoryMix(context) {
  // Ensure the briefing has exactly:
  // - 5 NEWS stories (from context.sections.news.signals) — RSS, HN, NewsAPI, Product Hunt
  // - 3 LOCAL PHYSICAL EVENTS (from context.sections.local_events.signals) — Eventbrite, Meetup, synthetic fallback
  // - 2 PRODUCTS/SERVICES (from context.sections.products_services.signals) — Product Hunt, HN, curated
  // Total: 10 items

  const newsSignals = context.sections?.news?.signals || [];
  const eventSignals = context.sections?.local_events?.signals || [];
  const productSignals = context.sections?.products_services?.signals || [];

  console.log(`Story mix:
    - News: ${Math.min(5, newsSignals.length)}/5
    - Local Events: ${Math.min(3, eventSignals.length)}/3
    - Products/Services: ${Math.min(2, productSignals.length)}/2
    Total: ${Math.min(5, newsSignals.length) + Math.min(3, eventSignals.length) + Math.min(2, productSignals.length)}/10`);

  // Update context with the enforced mix
  context.sections.news.signals = newsSignals.slice(0, 5);
  context.sections.local_events.signals = eventSignals.slice(0, 3);
  context.sections.products_services.signals = productSignals.slice(0, 2);

  // Add metadata about story types for downstream pipeline
  context.briefing_mix = {
    news_count: context.sections.news.signals.length,
    events_count: context.sections.local_events.signals.length,
    products_count: context.sections.products_services.signals.length,
    total_items: context.sections.news.signals.length +
                 context.sections.local_events.signals.length +
                 context.sections.products_services.signals.length,
  };

  return context;
}

// ── Main ────────────────────────────────────────────────────────────────

async function main() {
  const startTime = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  console.log(`\n=== VIVO Briefing Pipeline — ${today} ===`);
  console.log(`📺 Video config: head position = ${HEAD_POSITION}\n`);

  // Phase 1: Gather + Enforce story mix
  const context = await gatherContext();
  enforceStoryMix(context);

  let n8nResult;
  if (FLAGS.skipN8N) {
    // Bypass n8n — load script from today's insights file (already generated by cron)
    const insightsPath = path.join(INSIGHTS_DIR, `${today}.json`);
    if (!fs.existsSync(insightsPath)) throw new Error(`No insights for today — n8n cron may not have run yet (${insightsPath})`);
    const savedInsights = JSON.parse(fs.readFileSync(insightsPath, 'utf8'));
    if (!savedInsights.script) throw new Error('Today\'s insights have no script — n8n cron may not have completed');
    console.log(`Using cached n8n script from ${insightsPath} (${savedInsights.word_count || '?'} words)`);
    n8nResult = {
      script: savedInsights.script,
      word_count: savedInsights.word_count || savedInsights.script.split(/\s+/).length,
      editorial: savedInsights.editorial || { selected: [], rejected: [] },
      story_images: savedInsights.story_images || [],
    };
  } else {
    console.log(`\nSending to n8n: ${context.briefing_mix.news_count} news + ${context.briefing_mix.events_count} events + ${context.briefing_mix.products_count} products...`);
    n8nResult = await getScriptFromN8N(context);
  }
  const script = n8nResult.script;

  if (FLAGS.dryRun) {
    console.log('\n--- DRY RUN — Script ---');
    console.log(script);
    console.log('\n--- Editorial ---');
    console.log(JSON.stringify(n8nResult.editorial?.selected?.map(s => s.headline || s.insight?.slice(0, 60)), null, 2));
    return;
  }

  // Phase 2a: Generate per-story images
  console.log('\n[Per-Story Images] Generating images for each story...');
  const storyImages = await generateStoryImages(n8nResult.editorial);
  console.log(`${storyImages.filter(s => s).length}/${storyImages.length} story images generated`);

  // Save story images to daily insights file
  try {
    const today = new Date().toISOString().slice(0, 10);
    const insightsPath = path.join(INSIGHTS_DIR, `${today}.json`);
    if (fs.existsSync(insightsPath)) {
      const insights = JSON.parse(fs.readFileSync(insightsPath, 'utf8'));
      insights.story_images = storyImages;
      fs.writeFileSync(insightsPath, JSON.stringify(insights, null, 2));
      console.log('Story images saved to daily insights');
    }
  } catch (err) {
    console.log(`Warning: Could not save story images to insights: ${err.message}`);
  }

  // Phase 2b: Generate background image (optional - GPU server will generate default if missing)
  console.log('\n[Background] Generating scene image from editorial context...');
  const backgroundPath = await generateBackground(n8nResult.editorial);

  // Phase 3: GPU video generation with QA loop (max 6 attempts)
  const MAX_QA_LOOPS = 6;
  for (let attempt = 1; attempt <= MAX_QA_LOOPS; attempt++) {
    console.log(`\n[QA Loop ${attempt}/${MAX_QA_LOOPS}] Submitting to GPU...`);
    try {
      const gpuResult = await submitToGPU(script, backgroundPath, storyImages, n8nResult.editorial);
      const jobId = gpuResult.job_id;
      const audioPath = gpuResult.audioPath;
      const talkingHeadPath = gpuResult.talkingHeadPath;
      const videoUrl = await pollForVideo(jobId);
      const { path: videoPath, buffer } = await downloadVideo(videoUrl);

      // QA validation
      const qa = validateVideo(buffer);
      if (!qa.pass) {
        console.log(`[QA FAIL] ${qa.reason}`);
        if (attempt < MAX_QA_LOOPS) {
          console.log(`  Retrying in 30s...`);
          await new Promise(r => setTimeout(r, 30000));
          continue;
        }
        throw new Error(`QA failed after ${MAX_QA_LOOPS} attempts: ${qa.reason}`);
      }

      console.log(`[QA PASS] ${qa.summary}`);

      // Step 5a: Composite talking head with per-story backgrounds (if images available)
      let finalVideoPath = videoPath;
      const validStoryImages = storyImages ? storyImages.filter(s => s) : [];

      if (validStoryImages.length > 0) {
        console.log(`\n[Composition] Compositing talking head with ${validStoryImages.length} per-story backgrounds...`);
        try {
          const segmentDurations = computeSegmentDurations(script, storyImages.length);
          const compositeVideoPath = path.join(path.dirname(videoPath), 'latest-briefing-composite.mp4');

          console.log(`  Segment durations: ${segmentDurations.map(d => d.toFixed(1)).join(', ')}s`);
          console.log(`  Starting composition...`);

          // Resolve BGM path from config (bgm/bgm-config.json), fallback to placeholder
          let bgmPath = path.join(__dirname, 'bgm-placeholder.mp3');
          try {
            const bgmConfigPath = path.join(__dirname, 'bgm', 'bgm-config.json');
            if (fs.existsSync(bgmConfigPath)) {
              const bgmConfig = JSON.parse(fs.readFileSync(bgmConfigPath, 'utf8'));
              const defaultTrack = bgmConfig.default_track;
              if (defaultTrack && bgmConfig.tracks[defaultTrack]) {
                const trackFile = path.join(__dirname, 'bgm', bgmConfig.tracks[defaultTrack].filename);
                if (fs.existsSync(trackFile)) {
                  bgmPath = trackFile;
                  console.log(`  🎵 BGM: ${bgmConfig.tracks[defaultTrack].name} (${bgmConfig.tracks[defaultTrack].artist})`);
                }
              }
            }
          } catch (bgmErr) {
            console.log(`  ⚠️  BGM config load failed, using placeholder: ${bgmErr.message}`);
          }

          const compositeResult = await composeTalkingHeadWithBackgrounds(
            videoPath,
            storyImages,
            segmentDurations,
            compositeVideoPath,
            HEAD_POSITION,  // Pass talking head position (bottom-center or bottom-right)
            bgmPath         // Pass background music file
          );

          if (compositeResult && fs.existsSync(compositeResult)) {
            finalVideoPath = compositeResult;
            const compositeSize = (fs.statSync(compositeResult).size / 1024 / 1024).toFixed(1);
            console.log(`✅ Composite ready (${compositeSize}MB) — head position: ${HEAD_POSITION}`);
          } else {
            console.log(`⚠️  Composition returned no result, using original video`);
          }
        } catch (err) {
          console.log(`❌ Composition failed: ${err.message}`);
          console.log(`  Using original video instead`);
        }
      } else {
        console.log(`\n[Composition] Skipped — no valid story images available`);
      }

      // Step 5b: Burn word-by-word captions to video (post-processing)
      console.log('\n[Captions] Adding TikTok-style word-by-word captions...');
      await burnCaptionsToVideo(finalVideoPath, script);

      // Step 5c: Render TikTok-ready vertical format video (post-processing)
      if (audioPath && fs.existsSync(audioPath) && talkingHeadPath && fs.existsSync(talkingHeadPath)) {
        try {
          console.log('\n[TikTok] Rendering 9:16 vertical TikTok video...');
          const tiktokResult = await renderTikTokVideo(audioPath, talkingHeadPath, null, script);
          console.log(`  ✅ TikTok video ready: ${tiktokResult.path}`);
        } catch (err) {
          console.log(`  ⚠️  TikTok rendering failed: ${err.message}, continuing with main briefing`);
        }
      }

      // Read updated video buffer (with burned captions)
      const captionedBuffer = fs.readFileSync(finalVideoPath);

      // Video validated and captioned — send video + per-story feedback
      const caption = `📹 Daily Briefing — ${today}\n${script.slice(0, 200)}...`;
      await sendVideoToTelegram(captionedBuffer, caption);
      await sendBriefingWithFeedback(script, n8nResult.editorial);

      const elapsed = Math.round((Date.now() - startTime) / 1000);
      console.log(`\n✅ Video briefing delivered in ${elapsed}s (attempt ${attempt})`);
      return;
    } catch (err) {
      console.error(`[Attempt ${attempt}] Failed: ${err.message.slice(0, 300)}`);
      if (attempt < MAX_QA_LOOPS) {
        const isOOM = err.message.includes('OutOfMemory') || err.message.includes('out of memory');
        const wait = isOOM ? 60000 : 30000;
        console.log(`  Retrying in ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
      } else {
        throw new Error(`Pipeline failed after ${MAX_QA_LOOPS} attempts. Last error: ${err.message.slice(0, 300)}`);
      }
    }
  }
}

main().catch(err => {
  console.error('Pipeline failed:', err);
  process.exit(1);
});
