#!/usr/bin/env node
/**
 * run-vivo-fast.mjs — Streamlined VIVO pipeline: skip slow image gen, go straight to video
 *
 * Uses today's cached script, synthesizes chunked audio, submits to GPU,
 * burns captions, validates, and delivers to Telegram.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { generateAllCaptions, buildFFmpegCaptionCommand, detectCategory } from './caption-generator.mjs';
import { generateTalkingHead } from './generate-talking-head.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const WORKSPACE = path.resolve(__dirname, '..', '..');

const VIVO_CONFIG = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'configs', 'vivo.json'), 'utf8'));
const GPU_API_URL = process.env.GPU_API_URL || VIVO_CONFIG.GPU_API_URL;
const GPU_API_KEY = process.env.GPU_API_KEY || 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

const TELEGRAM_BOT_TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const ALEX_CHAT_ID = '968522464';
const VIVO_GROUP_ID = '-5140692522';

const VOICE_PATH = path.join(WORKSPACE, 'voice.wav');
const FACE_PATH = (() => {
  const botFace = path.join(WORKSPACE, 'jarvis-dashboard', 'data', 'vivo', 'alex-face-ref.mp4');
  if (fs.existsSync(botFace)) return botFace;
  return path.join(WORKSPACE, 'vivo-face.jpg');
})();

const MAX_ITERATIONS = 6;
const iterationLog = [];

// ── Helpers ──────────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${msg}`);
}

// ── Chunked TTS ──────────────────────────────────────────────────────────

function chunkScript(script) {
  const chunks = [];
  const sentences = script.match(/[^.!?]+[.!?]+/g) || [script];
  let current = '';
  const targetWords = 50; // ~20s chunks to stay safe with SparkTTS

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    const combined = current ? current + ' ' + trimmed : trimmed;
    if (combined.split(/\s+/).length > targetWords && current) {
      chunks.push(current.trim());
      current = trimmed;
    } else {
      current = combined;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

async function synthesizeChunkAudio(scriptChunk) {
  const formData = new FormData();
  formData.append('script', scriptChunk);
  formData.append('voice_sample', new Blob([fs.readFileSync(VOICE_PATH)]), 'voice.wav');

  const res = await fetch(`${GPU_API_URL}/tts`, {
    method: 'POST',
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    body: formData,
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`TTS failed (${res.status}): ${text.slice(0, 200)}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (data.job_id) {
      return await pollForAudio(data.job_id);
    }
  }

  return Buffer.from(await res.arrayBuffer());
}

async function pollForAudio(jobId) {
  const start = Date.now();
  let interval = 3000;

  while (Date.now() - start < 5 * 60 * 1000) {
    await new Promise(r => setTimeout(r, interval));
    try {
      const res = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });
      const status = await res.json();
      if (status.status === 'done' || status.status === 'ok') {
        const audioUrl = status.audio_url || status.url;
        if (!audioUrl) throw new Error('No audio URL');
        const audioRes = await fetch(audioUrl, {
          headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
          signal: AbortSignal.timeout(30000),
        });
        return Buffer.from(await audioRes.arrayBuffer());
      }
      if (status.status === 'error') throw new Error(`TTS failed: ${status.error}`);
      interval = Math.min(interval * 1.3, 15000);
    } catch (err) {
      if (err.message.includes('failed')) throw err;
    }
  }
  throw new Error('TTS timeout');
}

function createSilenceWAV(durationMs) {
  const sampleRate = 48000;
  const numSamples = Math.round(sampleRate * durationMs / 1000);
  const audioDataLength = numSamples * 2;
  const buffer = Buffer.alloc(44 + audioDataLength);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + audioDataLength, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(audioDataLength, 40);
  return buffer;
}

async function synthesizeFullAudio(script) {
  log('Synthesizing chunked audio...');
  const chunks = chunkScript(script);
  log(`Split into ${chunks.length} chunks`);

  const audioChunks = [];
  for (let i = 0; i < chunks.length; i++) {
    log(`  Chunk ${i + 1}/${chunks.length}: ${chunks[i].split(/\s+/).length} words`);
    const audio = await synthesizeChunkAudio(chunks[i]);
    audioChunks.push(audio);
    log(`  ✓ Chunk ${i + 1} done (${(audio.length / 1024).toFixed(0)}KB)`);
  }

  // Concatenate with silence
  const tempDir = path.join(DATA_DIR, 'audio-temp-fast');
  fs.mkdirSync(tempDir, { recursive: true });

  const concatList = [];
  const silenceBuf = createSilenceWAV(300);

  for (let i = 0; i < audioChunks.length; i++) {
    const chunkPath = path.join(tempDir, `chunk-${i}.wav`);
    fs.writeFileSync(chunkPath, audioChunks[i]);
    concatList.push(`file '${chunkPath}'`);
    if (i < audioChunks.length - 1) {
      const silPath = path.join(tempDir, `silence-${i}.wav`);
      fs.writeFileSync(silPath, silenceBuf);
      concatList.push(`file '${silPath}'`);
    }
  }

  const concatFile = path.join(tempDir, 'concat.txt');
  fs.writeFileSync(concatFile, concatList.join('\n'));

  const outputPath = path.join(DATA_DIR, 'fast-audio.wav');
  execSync(`ffmpeg -f concat -safe 0 -i "${concatFile}" -acodec pcm_s16le -ar 48000 "${outputPath}" -y 2>/dev/null`, { shell: true });

  // Cleanup
  try { execSync(`rm -rf "${tempDir}"`, { stdio: 'pipe' }); } catch {}

  const size = fs.statSync(outputPath).size;
  log(`✓ Audio: ${(size / 1024).toFixed(0)}KB`);
  return outputPath;
}

// ── GPU Video Submission ─────────────────────────────────────────────────

async function submitVideoToGPU(script, audioPath, editorial) {
  log('Submitting to GPU for talking head video...');

  // Generate talking head
  let talkingHeadPath = FACE_PATH;
  try {
    if (editorial?.selected) {
      const headResult = await generateTalkingHead(editorial);
      if (headResult?.path && fs.existsSync(headResult.path)) {
        talkingHeadPath = headResult.path;
        log(`  Talking head: ${path.basename(talkingHeadPath)} (${headResult.theme})`);
      }
    }
  } catch (err) {
    log(`  Talking head gen failed: ${err.message}, using default`);
  }

  const formData = new FormData();
  formData.append('script', script);
  formData.append('voice_sample', new Blob([fs.readFileSync(VOICE_PATH)]), 'voice.wav');
  formData.append('face_sample', new Blob([fs.readFileSync(talkingHeadPath)]), path.basename(talkingHeadPath));

  // Send pre-synthesized audio
  if (audioPath && fs.existsSync(audioPath)) {
    log('  Sending pre-synthesized chunked audio');
    formData.append('audio', new Blob([fs.readFileSync(audioPath)]), 'audio.wav');
  }

  const res = await fetch(`${GPU_API_URL}/briefing-with-background`, {
    method: 'POST',
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    body: formData,
    signal: AbortSignal.timeout(60000),
  });

  const body = await res.json();
  if (!body.job_id) throw new Error(`GPU submission failed: ${JSON.stringify(body).slice(0, 300)}`);

  log(`  Job: ${body.job_id}`);
  return body.job_id;
}

async function pollForVideo(jobId) {
  const maxWait = 15 * 60 * 1000;
  let interval = 10000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, interval));
    try {
      const res = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(10000),
      });
      const status = await res.json();
      const elapsed = Math.round((Date.now() - start) / 1000);

      if (status.status === 'done' || status.status === 'ok') {
        const url = status.url || status.video_url || `${GPU_API_URL}/download/${jobId}`;
        log(`  ✓ Video ready in ${elapsed}s`);
        return url;
      }
      if (status.status === 'error' || status.status === 'failed') {
        throw new Error(`GPU failed: ${status.error || status.message || 'unknown'}`);
      }

      const progress = status.progress ? ` (${status.progress}%)` : '';
      log(`  [${elapsed}s] ${status.status}${progress}`);
      interval = Math.min(interval * 1.3, 30000);
    } catch (err) {
      if (err.message.includes('GPU failed')) throw err;
      log(`  Poll error: ${err.message}`);
    }
  }
  throw new Error('GPU timeout after 15 min');
}

async function downloadVideo(videoUrl) {
  log('Downloading video...');
  const res = await fetch(videoUrl, {
    headers: { 'x-api-key': GPU_API_KEY, 'ngrok-skip-browser-warning': 'true' },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Download failed: ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  log(`  Downloaded: ${(buffer.length / 1024 / 1024).toFixed(1)}MB`);
  return buffer;
}

// ── QA Validation ────────────────────────────────────────────────────────

function validateVideo(buffer, videoPath) {
  const checks = {};
  const fails = [];

  // 1. Size
  const sizeMB = buffer.length / 1024 / 1024;
  checks.size = `${sizeMB.toFixed(1)}MB`;
  if (buffer.length < 500000) fails.push(`Too small: ${sizeMB.toFixed(1)}MB`);

  // 2. moov atom
  checks.moov = buffer.includes(Buffer.from('moov'));
  if (!checks.moov) fails.push('Missing moov atom');

  // 3. Audio (mp4a)
  checks.audio = buffer.includes(Buffer.from('mp4a'));
  if (!checks.audio) fails.push('No audio track (mp4a missing)');

  // 4. Video codec
  checks.h264 = buffer.includes(Buffer.from('avc1'));
  checks.h265 = buffer.includes(Buffer.from('hev1')) || buffer.includes(Buffer.from('hvc1'));
  if (!checks.h264 && !checks.h265) fails.push('No video codec');

  // 5. Duration (via ffprobe)
  let duration = 0;
  try {
    const out = execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${videoPath}"`, { encoding: 'utf8', timeout: 10000 });
    duration = parseFloat(out.trim()) || 0;
  } catch {}
  checks.duration = `${duration.toFixed(1)}s`;
  if (duration < 30) fails.push(`Too short: ${duration.toFixed(1)}s (need 30+)`);
  if (duration > 180) fails.push(`Too long: ${duration.toFixed(1)}s`);

  // 6. Resolution (via ffprobe)
  let width = 0, height = 0;
  try {
    const out = execSync(`ffprobe -v quiet -show_entries stream=width,height -of csv=p=0 "${videoPath}" | head -1`, { encoding: 'utf8', timeout: 10000, shell: true });
    const parts = out.trim().split(',');
    width = parseInt(parts[0]) || 0;
    height = parseInt(parts[1]) || 0;
  } catch {}
  checks.resolution = `${width}x${height}`;

  return {
    pass: fails.length === 0,
    checks,
    fails,
    duration,
    summary: Object.entries(checks).map(([k, v]) => `${k}=${v}`).join(', ')
  };
}

// ── Caption Burning ──────────────────────────────────────────────────────

async function burnCaptions(videoPath, script) {
  log('Burning TikTok-style captions...');

  let duration = 30;
  try {
    const out = execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${videoPath}"`, { encoding: 'utf8', timeout: 10000 });
    duration = parseFloat(out.trim()) || 30;
  } catch {}

  const category = detectCategory(script);
  const captionResult = generateAllCaptions(script, duration, DATA_DIR, {
    category,
    enablePopIn: true,
    enableKaraoke: true,
  });

  const outputPath = path.join(DATA_DIR, 'fast-briefing-captioned.mp4');
  const ffmpegCmd = buildFFmpegCaptionCommand(videoPath, captionResult.ass, outputPath);
  execSync(ffmpegCmd, { stdio: ['pipe', 'pipe', 'inherit'], timeout: 300000 });

  if (!fs.existsSync(outputPath)) throw new Error('Caption burning failed');

  // Replace original
  fs.unlinkSync(videoPath);
  fs.renameSync(outputPath, videoPath);
  log(`  ✓ Captions burned (${captionResult.wordCount} words)`);
}

// ── Telegram Delivery ────────────────────────────────────────────────────

async function sendVideoToTelegram(videoBuffer, caption) {
  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  for (const chatId of targets) {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('video', new Blob([videoBuffer]), 'vivo-daily-briefing.mp4');
    form.append('caption', caption.slice(0, 1024));
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
      method: 'POST',
      body: form,
    });
    const data = await res.json();
    if (!data.ok) log(`  Telegram send to ${chatId} failed: ${data.description}`);
    else log(`  ✓ Video sent to ${chatId}`);
  }
}

async function sendTextToTelegram(text) {
  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  for (const chatId of targets) {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
    });
    const data = await res.json();
    if (!data.ok) {
      // Retry without markdown
      await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: text.replace(/\*/g, '') }),
      });
    }
  }
}

// ── Main Pipeline ────────────────────────────────────────────────────────

async function main() {
  const startTime = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  log(`=== VIVO Fast Pipeline — ${today} ===`);

  // Load today's script
  const insightsPath = path.join(DATA_DIR, 'daily-insights', `${today}.json`);
  if (!fs.existsSync(insightsPath)) {
    throw new Error('No insights for today — run generate-briefing.mjs first');
  }
  const insights = JSON.parse(fs.readFileSync(insightsPath, 'utf8'));
  const script = insights.script;
  const editorial = insights.editorial || { selected: [], rejected: [] };
  const wordCount = script.split(/\s+/).length;
  log(`Script: ${wordCount} words (~${Math.round(wordCount / 2.5)}s), ${editorial.selected?.length || 0} stories`);

  // QA iteration loop
  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    log(`\n--- Iteration ${iteration}/${MAX_ITERATIONS} ---`);
    const iterStart = Date.now();

    try {
      // Step 1: Synthesize chunked audio
      const audioPath = await synthesizeFullAudio(script);

      // Step 2: Submit to GPU
      const jobId = await submitVideoToGPU(script, audioPath, editorial);

      // Step 3: Poll for video
      const videoUrl = await pollForVideo(jobId);

      // Step 4: Download
      const buffer = await downloadVideo(videoUrl);

      // Step 5: Save and validate
      const videoPath = path.join(DATA_DIR, 'fast-briefing.mp4');
      fs.writeFileSync(videoPath, buffer);

      const qa = validateVideo(buffer, videoPath);
      log(`QA: ${qa.summary}`);

      if (!qa.pass) {
        const reason = qa.fails.join('; ');
        log(`❌ QA FAIL: ${reason}`);
        iterationLog.push({ iteration, status: 'qa_fail', reason, elapsed: Date.now() - iterStart });

        if (iteration < MAX_ITERATIONS) {
          log(`  Retrying in 15s...`);
          await new Promise(r => setTimeout(r, 15000));
          continue;
        }
        throw new Error(`QA failed after ${MAX_ITERATIONS} attempts: ${reason}`);
      }

      log(`✅ QA PASS`);

      // Step 6: Burn captions
      try {
        await burnCaptions(videoPath, script);
      } catch (err) {
        log(`⚠ Caption burning failed: ${err.message} — continuing without`);
      }

      // Step 7: Final validation
      const finalBuffer = fs.readFileSync(videoPath);
      const finalQA = validateVideo(finalBuffer, videoPath);
      log(`Final QA: ${finalQA.summary}`);

      if (!finalQA.pass) {
        log(`⚠ Post-caption QA failed, using pre-caption video`);
        // Restore pre-caption video
        fs.writeFileSync(videoPath, buffer);
      }

      // Step 8: Deliver to Telegram
      const deliveryBuffer = fs.readFileSync(videoPath);
      const caption = `🎬 VIVO — ${today}\n${script.slice(0, 800)}`;
      await sendVideoToTelegram(deliveryBuffer, caption);

      // Also send text briefing
      await sendTextToTelegram(`🎙 *VIVO — ${today}*\n\n${script}`);

      const totalElapsed = Math.round((Date.now() - startTime) / 1000);
      log(`\n✅ Pipeline complete in ${totalElapsed}s (iteration ${iteration})`);

      iterationLog.push({ iteration, status: 'success', qa: finalQA.summary, elapsed: Date.now() - iterStart });

      // Log summary
      console.log('\n=== ITERATION LOG ===');
      iterationLog.forEach(l => console.log(`  #${l.iteration}: ${l.status} ${l.reason || l.qa || ''} (${Math.round(l.elapsed / 1000)}s)`));

      return;
    } catch (err) {
      log(`❌ Iteration ${iteration} failed: ${err.message.slice(0, 200)}`);
      iterationLog.push({ iteration, status: 'error', reason: err.message.slice(0, 200), elapsed: Date.now() - iterStart });

      if (iteration < MAX_ITERATIONS) {
        const wait = err.message.includes('OutOfMemory') ? 60000 : 15000;
        log(`  Retrying in ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
      }
    }
  }

  throw new Error(`Pipeline failed after ${MAX_ITERATIONS} iterations`);
}

main().catch(err => {
  console.error('Pipeline failed:', err.message);
  console.log('\n=== ITERATION LOG ===');
  iterationLog.forEach(l => console.log(`  #${l.iteration}: ${l.status} ${l.reason || ''} (${Math.round(l.elapsed / 1000)}s)`));
  process.exit(1);
});
