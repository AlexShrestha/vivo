#!/usr/bin/env node
/**
 * synthesize-voice.mjs — Voice synthesis for daily briefing script
 *
 * Takes the full daily briefing script and synthesizes voice narration with video
 * Uses GPU server for TTS + lip sync + video generation in one call
 * Outputs: video file with synced audio + transcript with timestamps
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');

// ── GPU Server Config ──────────────────────────────────────────────────────
const GPU_CONFIG_PATH = path.join(__dirname, 'data', 'gpu-server.json');
const VOICE_SAMPLE_PATH = path.join(__dirname, '..', 'data', 'vivo', 'alex-voice-ref.wav');
const FACE_SAMPLE_PATH = path.join(__dirname, '..', '..', 'vivo-face.jpg');

let gpuConfig = null;
try {
  gpuConfig = JSON.parse(fs.readFileSync(GPU_CONFIG_PATH, 'utf8'));
} catch (err) {
  throw new Error(`Failed to load GPU server config: ${err.message}`);
}

/**
 * Synthesize voice and video for the full briefing script
 * @param {string} script - The full briefing script text
 * @returns {Promise<{videoPath: string, audioPath: string, transcriptPath: string, duration: number}>}
 */
export async function synthesizeVoice(script) {
  console.log('Starting voice synthesis...');

  // Ensure data directory exists
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // Clean up script for better TTS
  const cleanScript = cleanTextForTTS(script);
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');

  // Generate video with audio using GPU server
  const videoData = await generateAudio(cleanScript);

  // Save video file (GPU server returns video with synced audio)
  const videoPath = path.join(DATA_DIR, `briefing-video-${timestamp}.mp4`);
  fs.writeFileSync(videoPath, videoData);

  // Create transcript with timestamps
  const transcript = createTimestampedTranscript(cleanScript);
  const transcriptPath = path.join(DATA_DIR, `briefing-transcript-${timestamp}.json`);
  fs.writeFileSync(transcriptPath, JSON.stringify(transcript, null, 2));

  const videoSizeMB = (videoData.length / 1024 / 1024).toFixed(1);
  const estimatedDuration = estimateAudioDuration(cleanScript);

  console.log(`Voice synthesis complete:`);
  console.log(`  Video: ${videoPath} (${videoSizeMB}MB)`);
  console.log(`  Transcript: ${transcriptPath}`);
  console.log(`  Duration: ~${estimatedDuration}s`);

  return {
    videoPath,
    audioPath: videoPath, // For backwards compatibility
    transcriptPath,
    duration: estimatedDuration,
    wordCount: cleanScript.split(/\s+/).length
  };
}

/**
 * Generate audio using GPU server
 */
async function generateAudio(text) {
  const url = `${gpuConfig.server_url}/briefing-with-background`;

  // Check if voice and face samples exist
  if (!fs.existsSync(VOICE_SAMPLE_PATH)) {
    throw new Error(`Voice sample not found at ${VOICE_SAMPLE_PATH}`);
  }
  if (!fs.existsSync(FACE_SAMPLE_PATH)) {
    throw new Error(`Face sample not found at ${FACE_SAMPLE_PATH}`);
  }

  // Create form data with script, voice sample, and face sample
  const formData = new FormData();
  formData.append('script', text);

  // Read voice sample as blob
  const voiceBuffer = fs.readFileSync(VOICE_SAMPLE_PATH);
  const voiceBlob = new Blob([voiceBuffer], { type: 'audio/wav' });
  formData.append('voice_sample', voiceBlob, 'alex-voice-ref.wav');

  // Read face sample as blob
  const faceBuffer = fs.readFileSync(FACE_SAMPLE_PATH);
  const faceBlob = new Blob([faceBuffer], { type: 'image/jpeg' });
  formData.append('face_sample', faceBlob, 'vivo-face.jpg');

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'x-api-key': gpuConfig.gpu_api_key,
      'ngrok-skip-browser-warning': 'true'
    },
    body: formData,
    signal: AbortSignal.timeout(300000) // 5 min timeout for video generation
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`GPU server error (${response.status}): ${error}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

/**
 * Clean text for better TTS pronunciation
 */
function cleanTextForTTS(text) {
  return text
    // Remove markdown formatting
    .replace(/\*\*(.*?)\*\*/g, '$1') // Remove bold **text**
    .replace(/\*(.*?)\*/g, '$1')     // Remove italic *text*
    .replace(/#{1,6}\s/g, '')        // Remove headers

    // Fix common abbreviations for TTS
    .replace(/\bAI\b/g, 'artificial intelligence')
    .replace(/\bAPI\b/g, 'A P I')
    .replace(/\bURL\b/g, 'U R L')
    .replace(/\bCEO\b/g, 'C E O')
    .replace(/\bCTO\b/g, 'C T O')
    .replace(/\bGPT\b/g, 'G P T')
    .replace(/\bLLM\b/g, 'large language model')
    .replace(/\bB2B\b/g, 'business to business')
    .replace(/\bSaaS\b/g, 'Software as a Service')

    // Add pauses for better pacing
    .replace(/\.\s*\n/g, '. ') // Ensure pause after sentences
    .replace(/:\s*\n/g, ': ')  // Pause after colons

    // Clean up extra whitespace
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Create timestamped transcript
 * Estimates timing based on average speaking pace (150 words/minute)
 */
function createTimestampedTranscript(text) {
  const wordsPerMinute = 150;
  const words = text.split(/\s+/);
  const transcript = [];

  let currentTime = 0;
  let currentSegment = '';
  const segmentWordCount = 25; // ~10 seconds per segment

  for (let i = 0; i < words.length; i += segmentWordCount) {
    const segmentWords = words.slice(i, i + segmentWordCount);
    const segmentText = segmentWords.join(' ');
    const segmentDuration = (segmentWords.length / wordsPerMinute) * 60;

    transcript.push({
      start_time: Math.round(currentTime * 100) / 100,
      end_time: Math.round((currentTime + segmentDuration) * 100) / 100,
      text: segmentText,
      word_count: segmentWords.length
    });

    currentTime += segmentDuration;
  }

  return {
    total_duration: Math.round(currentTime * 100) / 100,
    total_words: words.length,
    words_per_minute: wordsPerMinute,
    segments: transcript,
    generated_at: new Date().toISOString()
  };
}

/**
 * Estimate audio duration based on word count and speaking pace
 */
function estimateAudioDuration(text) {
  const wordsPerMinute = 150;
  const wordCount = text.split(/\s+/).length;
  return Math.round((wordCount / wordsPerMinute) * 60);
}

// ── CLI Usage ───────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const scriptFile = process.argv[2];
  if (!scriptFile) {
    console.error('Usage: node synthesize-voice.mjs <script-file>');
    process.exit(1);
  }

  try {
    const script = fs.readFileSync(scriptFile, 'utf8');
    const result = await synthesizeVoice(script);
    console.log('\nSuccess:', JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('Voice synthesis failed:', err.message);
    process.exit(1);
  }
}