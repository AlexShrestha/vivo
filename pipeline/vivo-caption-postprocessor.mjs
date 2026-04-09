#!/usr/bin/env node
/**
 * vivo-caption-postprocessor.mjs — Post-process VIVO video with TikTok-style captions
 *
 * Complete pipeline for burning captions into generated video:
 * 1. Generate ASS subtitle file from script with word-level timing
 * 2. Burn subtitles into video using FFmpeg
 * 3. Return final video ready for delivery
 *
 * Usage:
 *   node vivo-caption-postprocessor.mjs --video video.mp4 --script "Hello world..." [--duration 45] [--output final.mp4]
 *   node vivo-caption-postprocessor.mjs --video video.mp4 --script "..." --transcript transcript.json
 *
 * Integration point in VIVO pipeline:
 *   const { processVideoWithCaptions } = await import('./vivo-caption-postprocessor.mjs');
 *   const finalVideo = await processVideoWithCaptions(videoPath, scriptText, duration);
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { generateSubtitles } from './vivo-subtitle-generator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');

// ═══════════════════════════════════════════════════════════════════════════
// Configuration for TikTok-style captions (9:16 vertical format)
// ═══════════════════════════════════════════════════════════════════════════

const CAPTION_CONFIG = {
  // Video format (TikTok/Reels)
  videoWidth: 1080,
  videoHeight: 1920,

  // Caption styling
  fontSize: 72,
  fontFamily: 'Arial Black',
  fontColor: '&HFFFFFF&', // White
  highlightColor: '&H00FF00&', // Bright green current word
  borderColor: '&H000000&', // Black outline
  borderSize: 3,
  shadowDepth: 2,

  // Position (lower third for vertical)
  marginBottom: 150,

  // Timing
  wordsPerLine: 3, // 3 words per line for readability
};

// ═══════════════════════════════════════════════════════════════════════════
// Main API: Process video with captions
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Complete post-processing: generate captions + burn into video
 * @param {string} videoPath - Input video file path
 * @param {string} scriptText - Full briefing script
 * @param {Object|number} timingSource - Transcript object or duration in seconds
 * @param {Object} options - Optional configuration
 * @returns {Promise<string>} Path to final video with burned captions
 */
export async function processVideoWithCaptions(
  videoPath,
  scriptText,
  timingSource = 60,
  options = {}
) {
  const outputDir = options.outputDir || DATA_DIR;
  const outputPath = options.outputPath ||
    path.join(outputDir, `vivo-final-${Date.now()}.mp4`);

  try {
    // Validate inputs
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Video file not found: ${videoPath}`);
    }
    if (!scriptText || scriptText.trim().length === 0) {
      throw new Error('Script text is required');
    }

    console.log('\n╔════════════════════════════════════════════════════════════════╗');
    console.log('║  VIVO Caption Post-Processing: Generate → Burn → Deliver     ║');
    console.log('╚════════════════════════════════════════════════════════════════╝\n');

    // Step 1: Generate subtitle file
    console.log('📝 Step 1: Generating TikTok-style subtitle file...');
    const subtitleResult = generateSubtitles(scriptText, timingSource, outputDir);
    console.log(`✅ Subtitle file created: ${subtitleResult.ass}\n`);

    // Step 2: Burn subtitles into video
    console.log('🎬 Step 2: Burning captions into video using FFmpeg...');
    await burnSubtitlesToVideo(videoPath, subtitleResult.ass, outputPath);
    console.log(`✅ Final video with captions: ${outputPath}\n`);

    // Verify output
    if (!fs.existsSync(outputPath)) {
      throw new Error('Video generation failed - output file not created');
    }

    const videoStats = fs.statSync(outputPath);
    console.log(`📊 Final video stats:`);
    console.log(`   Size: ${(videoStats.size / 1024 / 1024).toFixed(1)} MB`);
    console.log(`   Path: ${outputPath}\n`);

    return outputPath;
  } catch (err) {
    console.error(`\n❌ Caption post-processing failed: ${err.message}\n`);
    throw err;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FFmpeg Integration: Burn subtitles into video
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Use FFmpeg to burn subtitle file into video
 * Optimized for TikTok format (9:16 vertical)
 *
 * Requires: FFmpeg compiled with libass support
 * Install on macOS: brew install ffmpeg --with-libass
 *
 * Command: ffmpeg -i video.mp4 -vf subtitles=captions.ass -c:v libx264 -preset fast output.mp4
 */
async function burnSubtitlesToVideo(inputPath, subtitlePath, outputPath) {
  // Check FFmpeg has libass support
  try {
    const ffmpegVersion = execSync('ffmpeg -version 2>&1', { encoding: 'utf8' });
    if (!ffmpegVersion.includes('libass')) {
      console.warn(`
⚠️  FFmpeg libass support not detected
╔══════════════════════════════════════════════════════════════════════╗
║  FFmpeg needs to be compiled with libass support for subtitle        ║
║  burning. Captions will still be generated correctly, but video      ║
║  processing requires rebuilding FFmpeg.                              ║
║                                                                      ║
║  Install on macOS:                                                   ║
║    brew reinstall ffmpeg --with-libass                               ║
║                                                                      ║
║  Install on Linux (Ubuntu):                                          ║
║    sudo apt-get install ffmpeg libass-dev                            ║
║    Then rebuild FFmpeg with: ./configure --enable-libass             ║
║                                                                      ║
║  For now: Captions (.ass file) are ready at:                        ║
║    ${subtitlePath}                                                   ║
║                                                                      ║
║  They can be burned once FFmpeg is properly configured.             ║
╚══════════════════════════════════════════════════════════════════════╝
      `);
      throw new Error('FFmpeg libass support required for subtitle burning');
    }
  } catch (err) {
    // If check fails, try anyway - error will be more specific
  }

  // Build FFmpeg command for subtitle burning
  // Using subtitles filter which handles ASS format with full styling support
  const ffmpegCmd = [
    'ffmpeg',
    '-y', // Overwrite output file
    '-i', `"${inputPath}"`,
    '-vf', `subtitles='${subtitlePath}'`,
    '-c:v', 'libx264',
    '-preset', 'fast', // Balance speed/quality
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart', // Enable streaming
    `"${outputPath}"`
  ].join(' ');

  return new Promise((resolve, reject) => {
    try {
      console.log('  Running FFmpeg (this may take a minute)...');
      execSync(ffmpegCmd, {
        stdio: 'inherit',
        timeout: 600000, // 10 min timeout for video processing
        shell: true,
      });
      resolve(outputPath);
    } catch (err) {
      const errMsg = err.stderr || err.toString();
      if (errMsg.includes('No option name') || errMsg.includes('subtitle')) {
        reject(new Error(`
FFmpeg subtitle filter failed. This usually means:
1. FFmpeg was not built with libass support
2. Subtitle filter is not available

The caption file is ready: ${subtitlePath}

To fix: Rebuild FFmpeg with libass support (see instructions above)
Then run: ${ffmpegCmd}
        `));
      } else {
        reject(new Error(`FFmpeg subtitle burning failed: ${err.message}`));
      }
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Utilities
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Get video duration using ffprobe
 */
export function getVideoDuration(videoPath) {
  try {
    const output = execSync(
      `ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${videoPath}"`,
      { encoding: 'utf8' }
    );
    return parseFloat(output.trim());
  } catch (err) {
    console.warn(`⚠️  Could not detect video duration: ${err.message}`);
    return 60; // Default fallback
  }
}

/**
 * Load transcript JSON file for timing
 */
export function loadTranscript(transcriptPath) {
  try {
    if (!fs.existsSync(transcriptPath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(transcriptPath, 'utf8'));
  } catch (err) {
    console.warn(`⚠️  Could not load transcript: ${err.message}`);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CLI Interface
// ═══════════════════════════════════════════════════════════════════════════

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let videoPath = null;
  let scriptPath = null;
  let scriptText = null;
  let transcriptPath = null;
  let duration = null;
  let outputPath = null;

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--video') {
      videoPath = args[++i];
    } else if (args[i] === '--script') {
      // Support both inline text and file path
      const arg = args[++i];
      if (fs.existsSync(arg)) {
        scriptText = fs.readFileSync(arg, 'utf8');
      } else {
        scriptText = arg;
      }
    } else if (args[i] === '--script-file') {
      scriptPath = args[++i];
    } else if (args[i] === '--transcript') {
      transcriptPath = args[++i];
    } else if (args[i] === '--duration') {
      duration = parseFloat(args[++i]);
    } else if (args[i] === '--output') {
      outputPath = args[++i];
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`
VIVO Caption Post-Processor — Burn captions into video

Usage:
  node vivo-caption-postprocessor.mjs --video video.mp4 --script "Script text..." [options]

Options:
  --video FILE           Input video file (required)
  --script TEXT          Script text or path to script file (required)
  --script-file FILE     Path to script file
  --transcript FILE      Path to transcript JSON (for precise timing)
  --duration SECONDS     Total duration in seconds (default: auto-detect or 60)
  --output FILE          Output video path (default: data/vivo-final-<timestamp>.mp4)
  --help, -h            Show this help message

Examples:
  node vivo-caption-postprocessor.mjs --video output.mp4 --script "Hello world" --duration 30
  node vivo-caption-postprocessor.mjs --video output.mp4 --script-file script.txt --transcript timing.json
      `);
      process.exit(0);
    }
  }

  // Validate required args
  if (!videoPath) {
    console.error('❌ Error: --video argument is required');
    process.exit(1);
  }

  if (!scriptText && !scriptPath) {
    console.error('❌ Error: --script or --script-file argument is required');
    process.exit(1);
  }

  // Load script from file if needed
  if (scriptPath && fs.existsSync(scriptPath)) {
    scriptText = fs.readFileSync(scriptPath, 'utf8');
  }

  if (!scriptText) {
    console.error('❌ Error: Could not load script');
    process.exit(1);
  }

  // Determine timing source
  let timingSource = duration;

  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const transcript = loadTranscript(transcriptPath);
    if (transcript) {
      timingSource = transcript;
    }
  }

  // Auto-detect duration if not provided
  if (!timingSource) {
    timingSource = getVideoDuration(videoPath);
  }

  // Ensure output directory exists
  if (outputPath) {
    const outputDir = path.dirname(outputPath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
  }

  // Run the post-processor
  (async () => {
    try {
      const finalVideo = await processVideoWithCaptions(
        videoPath,
        scriptText,
        timingSource,
        { outputPath }
      );

      console.log('═'.repeat(64));
      console.log('✅ VIVO Caption Post-Processing Complete');
      console.log('═'.repeat(64));
      console.log(`\n🎥 Final video ready for delivery:\n   ${finalVideo}\n`);
    } catch (err) {
      console.error('\n❌ Fatal error:', err.message);
      process.exit(1);
    }
  })();
}
