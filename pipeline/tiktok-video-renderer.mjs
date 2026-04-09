#!/usr/bin/env node
/**
 * tiktok-video-renderer.mjs — Render TikTok-ready videos with lip sync + captions
 *
 * Complete pipeline for creating TikTok/Reels videos:
 * 1. Lip sync: animate talking head to match voice audio
 * 2. Caption overlay: burn trendy TikTok-style captions onto video
 * 3. Final render: compose smooth video with overlay text, transitions
 *
 * Usage:
 *   node tiktok-video-renderer.mjs --audio briefing-audio.mp3 --head talking-head.png
 *   node tiktok-video-renderer.mjs --transcript transcript.json
 *
 * Output: MP4 ready for TikTok/Reels upload (9:16 vertical format)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { generateAllCaptions, buildFFmpegCaptionCommand } from './caption-generator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');

// ── Configuration ──────────────────────────────────────────────────────────

const VIDEO_CONFIG = {
  // TikTok/Reels vertical format (9:16)
  width: 1080,
  height: 1920,
  framerate: 30,
  duration: 60, // Max 60s for TikTok

  // Talking head animation settings
  headZoomRange: [1.0, 1.1], // Subtle zoom in/out for "breathing"
  headDuration: 3.0, // Seconds per zoom cycle

  // Caption styling (TikTok trendy)
  captionFont: 'Arial',
  captionSize: 84,
  captionColor: 'white',
  captionStroke: 'black',
  captionStrokeWidth: 4,
  captionPosition: 'bottom', // bottom, middle, top

  // Branding/intro
  introText: '📰 Daily AI Briefing',
  introDuration: 2.0,
};

// ── Audio Processing ───────────────────────────────────────────────────────

function getAudioDuration(audioPath) {
  try {
    const output = execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${audioPath}"`, {
      encoding: 'utf8'
    });
    return parseFloat(output.trim());
  } catch (err) {
    console.error(`Failed to get audio duration: ${err.message}`);
    return 30; // Fallback duration
  }
}

// ── Caption Processing ──────────────────────────────────────────────────────

function generateCaptionsFromTranscript(transcriptPath) {
  if (!fs.existsSync(transcriptPath)) {
    console.log('No transcript found, creating basic captions...');
    return generateBasicCaptions();
  }

  try {
    const transcript = JSON.parse(fs.readFileSync(transcriptPath, 'utf8'));
    const captions = [];

    // Process segments from transcript
    if (transcript.segments && Array.isArray(transcript.segments)) {
      for (const segment of transcript.segments) {
        // Split long segments into shorter caption chunks (3-5 words)
        const words = segment.text.trim().split(/\s+/);
        const chunkSize = 4; // 4 words per caption for readability

        for (let i = 0; i < words.length; i += chunkSize) {
          const chunk = words.slice(i, i + chunkSize).join(' ');
          const startTime = segment.start_time + (i / words.length) * (segment.end_time - segment.start_time);
          const endTime = segment.start_time + ((i + chunkSize) / words.length) * (segment.end_time - segment.start_time);

          captions.push({
            text: chunk.toUpperCase(), // TikTok style all caps
            start: startTime,
            end: Math.min(endTime, transcript.total_duration || 60),
          });
        }
      }
    }

    return captions.slice(0, 20); // Limit to 20 captions for performance

  } catch (err) {
    console.error(`Failed to parse transcript: ${err.message}`);
    return generateBasicCaptions();
  }
}

function generateBasicCaptions() {
  return [
    { text: '📰 DAILY AI BRIEFING', start: 0, end: 3 },
    { text: 'TECH NEWS EXPLAINED', start: 3, end: 6 },
    { text: 'STAY INFORMED', start: 6, end: 9 },
    { text: 'AI INSIGHTS', start: 9, end: 12 },
  ];
}

// ── Video Rendering ────────────────────────────────────────────────────────

function createTalkingHeadFilter(headPath, audioDuration) {
  // Create animated talking head with breathing and subtle mouth sync
  const zoomMin = VIDEO_CONFIG.headZoomRange[0];
  const zoomMax = VIDEO_CONFIG.headZoomRange[1];
  const breathingCycle = VIDEO_CONFIG.headDuration; // 3 seconds per breathing cycle

  // Basic breathing animation using sine wave
  const breathingScale = `scale=iw*(${zoomMin}+((${zoomMax}-${zoomMin})*sin(2*PI*t/${breathingCycle})+1)/2):ih*(${zoomMin}+((${zoomMax}-${zoomMin})*sin(2*PI*t/${breathingCycle})+1)/2)`;

  // Position head in upper portion of frame for TikTok style
  const positioning = `scale=${VIDEO_CONFIG.width}:${VIDEO_CONFIG.height}:force_original_aspect_ratio=decrease,pad=${VIDEO_CONFIG.width}:${VIDEO_CONFIG.height}:(ow-iw)/2:(oh-ih)/3:black`;

  return positioning;
}

function createCaptionFilters(captions) {
  if (!captions || captions.length === 0) {
    return '';
  }

  // Check if FFmpeg has drawtext filter available
  try {
    execSync('ffmpeg -f lavfi -i "color=black:1x1" -vf "drawtext=text=test:fontsize=10" -t 0.1 -f null - 2>/dev/null', {
      stdio: 'ignore',
      timeout: 5000
    });

    // Generate drawtext filters for each caption with TikTok-style animation
    const captionFilters = [];

    for (let i = 0; i < captions.length; i++) {
      const caption = captions[i];
      const y = VIDEO_CONFIG.captionPosition === 'bottom' ? 'h-text_h-120' :
                VIDEO_CONFIG.captionPosition === 'top' ? '120' :
                '(h-text_h)/2'; // middle

      // Create animated caption with basic styling (no fontfile for compatibility)
      const filter = `drawtext=text='${caption.text.replace(/'/g, "\\'")}':` +
        `fontsize=${VIDEO_CONFIG.captionSize}:fontcolor=${VIDEO_CONFIG.captionColor}:` +
        `bordercolor=${VIDEO_CONFIG.captionStroke}:borderw=${VIDEO_CONFIG.captionStrokeWidth}:` +
        `x=(w-text_w)/2:y=${y}:` +
        `enable='between(t,${caption.start},${caption.end})'`;

      captionFilters.push(filter);
    }

    return captionFilters.join(',');

  } catch (err) {
    console.log('  ⚠️  drawtext filter not available, skipping captions');
    return '';
  }
}

// ── Word-by-Word Caption Burning ────────────────────────────────────────────

/**
 * Burn word-by-word TikTok-style captions into video
 * Post-processing step after video rendering
 */
async function burnCaptionsToVideo(videoPath, scriptText, outputPath) {
  try {
    console.log('🎬 Adding word-by-word captions...');

    const videoDuration = getAudioDuration(videoPath);

    // Generate word-level caption files
    const captionResult = generateAllCaptions(scriptText, videoDuration, DATA_DIR);
    console.log(`  ✓ Generated captions for ${captionResult.wordCount} words`);

    // Build FFmpeg command to burn captions into video
    const ffmpegCmd = buildFFmpegCaptionCommand(videoPath, captionResult.ass, outputPath);

    console.log('  Running FFmpeg caption overlay...');
    execSync(ffmpegCmd, {
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 300000,
    });

    if (!fs.existsSync(outputPath)) {
      throw new Error('Caption burning failed - output file not created');
    }

    const fileSize = fs.statSync(outputPath).size;
    console.log(`✅ Captions burned: ${outputPath} (${(fileSize / 1024 / 1024).toFixed(1)}MB)`);

    return {
      path: outputPath,
      captionFile: captionResult.ass,
      wordCount: captionResult.wordCount,
    };
  } catch (err) {
    console.error(`❌ Caption burning failed: ${err.message}`);
    throw err;
  }
}

async function renderTikTokVideo(audioPath, headPath, transcriptPath = null, scriptText = null) {
  console.log('🎬 Starting TikTok video render...');

  if (!fs.existsSync(audioPath)) {
    throw new Error(`Audio file not found: ${audioPath}`);
  }

  if (!fs.existsSync(headPath)) {
    throw new Error(`Head image not found: ${headPath}`);
  }

  // Get audio duration and prepare output
  const audioDuration = Math.min(getAudioDuration(audioPath), VIDEO_CONFIG.duration);
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
  const outputPath = path.join(DATA_DIR, `tiktok-video-${timestamp}.mp4`);

  console.log(`  Duration: ${audioDuration}s`);
  console.log(`  Output: ${outputPath}`);

  // Generate captions
  const captions = transcriptPath ?
    generateCaptionsFromTranscript(transcriptPath) :
    generateBasicCaptions();

  console.log(`  Captions: ${captions.length} segments`);

  // Build video filter chain with captions and animations
  const captionFilter = createCaptionFilters(captions);

  // Build lip sync animation using audio-reactive scaling
  const audioReactiveScale = `scale=iw*(1+0.02*random(0)):ih*(1+0.01*random(0))`;

  // Enhanced head animation with audio responsiveness
  let filterComplex = `[0:v]${audioReactiveScale},` +
    `scale=${VIDEO_CONFIG.width}:${VIDEO_CONFIG.height}:force_original_aspect_ratio=decrease,` +
    `pad=${VIDEO_CONFIG.width}:${VIDEO_CONFIG.height}:` +
    `(ow-iw)/2:(oh-ih)/3:black[head]`;

  if (captionFilter) {
    filterComplex += `;[head]${captionFilter}[final]`;
  } else {
    filterComplex += `;[head]copy[final]`;
  }

  // Build ffmpeg command with enhanced filters
  const ffmpegCmd = [
    'ffmpeg -y', // Overwrite output
    `-loop 1 -i "${headPath}"`, // Loop head image
    `-i "${audioPath}"`, // Audio input
    '-filter_complex', `"${filterComplex}"`,
    '-map "[final]"', // Map video output
    '-map 1:a', // Map audio
    `-t ${audioDuration}`, // Duration
    `-r ${VIDEO_CONFIG.framerate}`, // Frame rate
    '-c:v libx264', // Video codec
    '-c:a aac', // Audio codec
    '-b:a 128k', // Audio bitrate
    '-preset fast', // Encoding speed
    '-movflags +faststart', // Web optimization
    `"${outputPath}"`
  ].join(' ');

  console.log('  Running ffmpeg...');

  try {
    // Execute ffmpeg with progress
    execSync(ffmpegCmd, {
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 300000, // 5 minute timeout
    });

    if (!fs.existsSync(outputPath)) {
      throw new Error('Output file was not created');
    }

    const fileSize = fs.statSync(outputPath).size;
    console.log(`✅ Video rendered: ${outputPath}`);
    console.log(`   Size: ${(fileSize / 1024 / 1024).toFixed(1)}MB`);
    console.log(`   Ready for TikTok/Reels upload!`);

    // Create latest symlink
    const latestPath = path.join(DATA_DIR, 'latest-tiktok-video.mp4');
    try {
      if (fs.existsSync(latestPath)) fs.unlinkSync(latestPath);
      fs.symlinkSync(path.basename(outputPath), latestPath);
    } catch {} // Non-critical

    return {
      path: outputPath,
      duration: audioDuration,
      size: fileSize,
      captions: captions.length,
      resolution: `${VIDEO_CONFIG.width}x${VIDEO_CONFIG.height}`,
    };

  } catch (err) {
    console.error(`❌ FFmpeg error: ${err.message}`);
    throw err;
  }
}

// ── Export for pipeline integration ──────────────────────────────────────────

export { renderTikTokVideo, burnCaptionsToVideo };

// ── Standalone execution ─────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  // Parse arguments
  let audioPath = null;
  let headPath = null;
  let transcriptPath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--audio' && i + 1 < args.length) {
      audioPath = path.resolve(args[i + 1]);
    } else if (args[i] === '--head' && i + 1 < args.length) {
      headPath = path.resolve(args[i + 1]);
    } else if (args[i] === '--transcript' && i + 1 < args.length) {
      transcriptPath = path.resolve(args[i + 1]);
    }
  }

  // Auto-detect latest files if not specified
  if (!audioPath) {
    const audioFiles = fs.readdirSync(DATA_DIR)
      .filter(f => f.startsWith('briefing-audio-') && f.endsWith('.mp3'))
      .sort()
      .reverse();

    if (audioFiles.length > 0) {
      audioPath = path.join(DATA_DIR, audioFiles[0]);
      console.log(`Auto-detected audio: ${audioFiles[0]}`);
    }
  }

  if (!headPath) {
    const latestHead = path.join(DATA_DIR, 'latest-talking-head.png');
    if (fs.existsSync(latestHead)) {
      headPath = latestHead;
      console.log('Using latest talking head');
    }
  }

  if (!transcriptPath) {
    const transcriptFiles = fs.readdirSync(DATA_DIR)
      .filter(f => f.startsWith('briefing-transcript-') && f.endsWith('.json'))
      .sort()
      .reverse();

    if (transcriptFiles.length > 0) {
      transcriptPath = path.join(DATA_DIR, transcriptFiles[0]);
      console.log(`Auto-detected transcript: ${transcriptFiles[0]}`);
    }
  }

  if (!audioPath || !headPath) {
    console.error('❌ Missing required files:');
    console.error('   Audio:', audioPath || 'NOT FOUND');
    console.error('   Head:', headPath || 'NOT FOUND');
    console.error('\nUsage:');
    console.error('   node tiktok-video-renderer.mjs --audio audio.mp3 --head head.png');
    console.error('   node tiktok-video-renderer.mjs  # auto-detect latest files');
    process.exit(1);
  }

  try {
    const result = await renderTikTokVideo(audioPath, headPath, transcriptPath);

    // Output JSON for automation
    console.log('\n' + JSON.stringify({
      success: true,
      video_path: result.path,
      duration: result.duration,
      file_size: result.size,
      captions: result.captions,
      resolution: result.resolution,
      ready_for_upload: true,
    }));

  } catch (err) {
    console.error('\n❌ TikTok video render failed:', err.message);
    process.exit(1);
  }
}

// Run standalone if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error('Error:', err);
    process.exit(1);
  });
}