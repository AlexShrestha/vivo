#!/usr/bin/env node
/**
 * compose-talking-head-backgrounds.mjs — Layer talking head video over per-story background images
 *
 * Takes a talking head video and an array of per-story background images,
 * then composites them together using FFmpeg with smooth transitions and BGM.
 *
 * TRANSITIONS: 0.3s crossfade (fade) between story segments using xfade filter
 * Alternative transitions: slide, wipeleft, wiperight, slideleft, slideright
 * BACKGROUND MUSIC: Optional royalty-free BGM mixed at 15% volume, looped to video duration
 *
 * Input:
 *   - talkingHeadVideoPath: path to talking head video (source)
 *   - storyImages: array of {index, url} with per-story background images
 *   - segmentDurations: array of durations for each story segment (seconds)
 *   - outputPath: where to write the final composite video
 *   - headPosition: 'bottom-center' or 'bottom-right' positioning
 *   - bgmPath: optional path to background music file (MP3/WAV)
 *
 * Output:
 *   - Composite MP4 with talking head overlaid on per-story backgrounds
 *   - 9:16 vertical format (1080x1920)
 *   - 0.3s smooth transitions between story segments
 *   - Optional background music mixed with voice audio
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, '../..');
const TEMP_DIR = path.join(__dirname, 'temp-compose');

// Ensure temp directory
fs.mkdirSync(TEMP_DIR, { recursive: true });

// Transition configuration
const TRANSITION_CONFIG = {
  duration: 0.3,          // 0.3 second transition
  type: 'fade',           // fade, slide, wipeleft, wiperight, slideleft, slideright
};

/**
 * Download image from URL and save locally
 */
async function downloadImage(imageUrl, outputPath) {
  if (!imageUrl) return null;

  try {
    // Skip remote URLs that won't be accessible in isolation
    if (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://')) {
      return imageUrl; // Local file path
    }

    const res = await fetch(imageUrl, {
      signal: AbortSignal.timeout(15000), // Aggressive: 15s timeout
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(outputPath, buffer);
    return outputPath;
  } catch (err) {
    console.log(`  ⚠️  Image download failed: ${err.message}`);
    return null;
  }
}

/**
 * Scale image to 1080x1920 (9:16 vertical)
 */
function scaleImageToVertical(inputPath, outputPath) {
  try {
    execSync(`ffmpeg -y -i "${inputPath}" -vf "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2" "${outputPath}"`, {
      stdio: 'pipe',
      timeout: 30000,
    });
    return outputPath;
  } catch (err) {
    console.log(`  Failed to scale image: ${err.message}`);
    return null;
  }
}

/**
 * Create a static image as a video segment (for the story duration)
 */
function createImageSegment(imagePath, duration, outputPath) {
  try {
    execSync(
      `ffmpeg -y -loop 1 -i "${imagePath}" -c:v libx264 -preset superfast -t ${duration} -pix_fmt yuv420p "${outputPath}"`,
      {
        stdio: 'pipe',
        timeout: 20000, // Aggressive: 20s timeout
      }
    );
    return outputPath;
  } catch (err) {
    console.log(`  ⚠️  Image segment creation failed: ${err.message}`);
    return null;
  }
}

/**
 * Extract a time segment from talking head video
 */
function extractHeadSegment(headVideoPath, startTime, duration, outputPath) {
  try {
    execSync(
      `ffmpeg -y -i "${headVideoPath}" -ss ${startTime} -t ${duration} -c:v libx264 -c:a aac -pix_fmt yuv420p "${outputPath}"`,
      {
        stdio: 'pipe',
        timeout: 30000,
      }
    );
    return outputPath;
  } catch (err) {
    console.log(`  Failed to extract head segment: ${err.message}`);
    return null;
  }
}

/**
 * Composite talking head (foreground) over background video
 * Properly scales and positions head at bottom-center or bottom-right (TikTok style)
 * @param {string} backgroundPath - Path to background video
 * @param {string} headSegmentPath - Path to head video segment
 * @param {string} outputPath - Output path
 * @param {string} position - 'bottom-center' or 'bottom-right' (default: 'bottom-center')
 */
function compositeHeadOverBackground(backgroundPath, headSegmentPath, outputPath, position = 'bottom-center') {
  try {
    // Head dimensions: 432x768 (40% of 1080 width)
    const headWidth = 432;
    const headHeight = 768;
    const margin = 30;

    // Calculate x,y based on position
    let xPos, yPos;
    if (position === 'bottom-right') {
      // Bottom-right: position on right side with margin
      xPos = `1080-${headWidth}-${margin}`;
      yPos = `1920-${headHeight}-${margin}`;
    } else {
      // Bottom-center (default): centered horizontally
      xPos = `(1080-${headWidth})/2`;
      yPos = `1920-${headHeight}-${margin}`;
    }

    // Composite: background (1080x1920) + talking head segment
    // Map video from composite + audio from head segment (talking head has voice)
    execSync(
      `ffmpeg -y -i "${backgroundPath}" -i "${headSegmentPath}" -filter_complex "[0:v]scale=1080:1920[bg];[1:v]scale=${headWidth}:${headHeight}[head];[bg][head]overlay=x=${xPos}:y=${yPos}[out]" -map "[out]" -map "1:a?" -c:v libx264 -preset superfast -c:a aac -pix_fmt yuv420p -shortest "${outputPath}"`,
      {
        stdio: 'pipe',
        timeout: 35000, // Aggressive: 35s timeout (was 45s)
      }
    );
    return outputPath;
  } catch (err) {
    console.log(`  Failed to composite: ${err.message}`);
    return null;
  }
}

/**
 * Concatenate video segments with smooth xfade transitions and optional BGM
 * Handles video transitions separately from audio concatenation, with BGM mixing
 */
function concatenateWithTransitions(segmentPaths, outputPath, bgmPath = null, totalDuration = 0) {
  if (segmentPaths.length === 1) {
    // Single segment - if BGM provided, mix it in
    if (bgmPath && fs.existsSync(bgmPath)) {
      const cmd = `ffmpeg -y -i "${segmentPaths[0]}" -i "${bgmPath}" -filter_complex "[1:a]volume=0.15,aloop=loop=-1:size=2e+09[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=3[aout]" -map "0:v" -map "[aout]" -c:v copy -c:a aac "${outputPath}"`;
      execSync(cmd, { stdio: 'pipe', timeout: 30000 });
    } else {
      execSync(`cp "${segmentPaths[0]}" "${outputPath}"`, { stdio: 'pipe' });
    }
    return outputPath;
  }

  // Build FFmpeg command with proper xfade chain
  let cmd = 'ffmpeg -y';
  let inputCount = 0;

  // Add all video inputs
  segmentPaths.forEach(seg => {
    cmd += ` -i "${seg}"`;
    inputCount++;
  });

  // Add BGM input if provided
  if (bgmPath && fs.existsSync(bgmPath)) {
    cmd += ` -i "${bgmPath}"`;
    inputCount++;
  }

  // Build complex filter: xfade for video + concat for audio + BGM mix
  let filterParts = [];
  const transitionDuration = TRANSITION_CONFIG.duration;

  // VIDEO: Chain with xfade transitions
  let videoFilter = '';
  for (let i = 0; i < segmentPaths.length; i++) {
    if (i === 0) {
      videoFilter += `[${i}]copy[v${i}]`;
    } else {
      videoFilter += `;[v${i - 1}][${i}]xfade=transition=${TRANSITION_CONFIG.type}:duration=${transitionDuration}[v${i}]`;
    }
  }
  filterParts.push(videoFilter);

  // AUDIO: Chain with concat filter for voice audio
  let audioFilter = '';
  for (let i = 0; i < segmentPaths.length; i++) {
    audioFilter += `[${i}:a]`;
  }
  audioFilter += `concat=n=${segmentPaths.length}:v=0:a=1[voice]`;

  // If BGM provided, mix it with voice
  if (bgmPath && fs.existsSync(bgmPath)) {
    const bgmIndex = segmentPaths.length; // BGM is last input
    audioFilter += `;[${bgmIndex}:a]volume=0.15,aloop=loop=-1:size=2e+09[bgm];[voice][bgm]amix=inputs=2:duration=first:dropout_transition=3[aout]`;
  } else {
    audioFilter += ';[voice]copy[aout]';
  }

  filterParts.push(audioFilter);

  const filter = filterParts.join(';');
  cmd += ` -filter_complex "${filter}"`;
  cmd += ` -map "[v${segmentPaths.length - 1}]"`;
  cmd += ` -map "[aout]"`;
  cmd += ` -c:v libx264 -preset ultrafast -c:a aac "${outputPath}"`;

  execSync(cmd, { stdio: 'pipe', timeout: 90000 });
  return outputPath;
}

/**
 * Main composition function
 * @param {string} talkingHeadVideoPath - Path to talking head video source
 * @param {Array} storyImages - Array of {index, url} with per-story background images
 * @param {Array} segmentDurations - Array of durations for each story segment (seconds)
 * @param {string} outputPath - Output path for composite video
 * @param {string} headPosition - 'bottom-center' or 'bottom-right' (default: 'bottom-center')
 * @param {string} bgmPath - Optional path to background music file (default: null)
 */
export async function composeTalkingHeadWithBackgrounds(
  talkingHeadVideoPath,
  storyImages,
  segmentDurations,
  outputPath,
  headPosition = 'bottom-center',
  bgmPath = null
) {
  console.log('\n🎬 Compositing talking head with per-story backgrounds...');
  console.log(`   Transitions: ${TRANSITION_CONFIG.type} (${TRANSITION_CONFIG.duration}s)`);
  if (bgmPath && fs.existsSync(bgmPath)) {
    console.log(`   🎵 Background Music: ${path.basename(bgmPath)}`);
  } else {
    console.log(`   🎵 Background Music: None`);
  }

  if (!fs.existsSync(talkingHeadVideoPath)) {
    throw new Error(`Talking head video not found: ${talkingHeadVideoPath}`);
  }

  if (!storyImages || storyImages.length === 0) {
    console.log('  No story images provided, skipping composition');
    return null;
  }

  if (!segmentDurations || segmentDurations.length === 0) {
    console.log('  No segment durations provided, skipping composition');
    return null;
  }

  const startTime = Date.now();
  const MAX_COMPOSITION_TIME = 300000; // 5-minute hard limit for entire composition

  try {
    // Step 1: Download and scale all per-story background images
    console.log(`  [1/3] Processing ${storyImages.length} background images...`);
    const scaledBackgrounds = [];
    let processedCount = 0;

    for (let i = 0; i < storyImages.length; i++) {
      // Check if we're running out of time
      const elapsedTime = Date.now() - startTime;
      if (elapsedTime > MAX_COMPOSITION_TIME * 0.5) {
        console.log(`  ⚠️  Time limit approaching (${(elapsedTime/1000).toFixed(0)}s), skipping remaining images`);
        // Fill rest with null to skip
        for (let j = i; j < storyImages.length; j++) {
          scaledBackgrounds.push(null);
        }
        break;
      }

      const img = storyImages[i];
      if (!img || !img.url) {
        scaledBackgrounds.push(null);
        continue;
      }

      const downloadPath = path.join(TEMP_DIR, `bg-raw-${i}.png`);
      const downloaded = await downloadImage(img.url, downloadPath);
      if (!downloaded) {
        scaledBackgrounds.push(null);
        continue;
      }

      // Convert static image to video segment with correct duration
      const duration = segmentDurations[i] || 8;
      const segmentPath = path.join(TEMP_DIR, `bg-segment-${i}.mp4`);
      const segment = createImageSegment(downloadPath, duration, segmentPath);
      if (segment) {
        processedCount++;
        if (processedCount % 3 === 0) console.log(`    Processed ${processedCount} images...`);
        scaledBackgrounds.push(segment);
      } else {
        scaledBackgrounds.push(null);
      }
    }
    console.log(`    ✓ ${processedCount}/${storyImages.length} images ready`);

    // Step 2: Segment talking head and composite over each background
    console.log(`  [2/3] Segmenting talking head and compositing over ${scaledBackgrounds.filter(s => s).length} backgrounds...`);
    const composited = [];
    let cumulativeTime = 0;

    for (let i = 0; i < scaledBackgrounds.length; i++) {
      // Check time limit before each composite
      const elapsedTime = Date.now() - startTime;
      if (elapsedTime > MAX_COMPOSITION_TIME * 0.75) {
        console.log(`  ⚠️  Time limit critical (${(elapsedTime/1000).toFixed(0)}s/${(MAX_COMPOSITION_TIME/1000).toFixed(0)}s), skipping remaining composites`);
        // Fill rest with null to skip
        for (let j = i; j < scaledBackgrounds.length; j++) {
          composited.push(null);
        }
        break;
      }

      if (!scaledBackgrounds[i]) {
        console.log(`    Story ${i + 1}: No background, skipping`);
        composited.push(null);
        continue;
      }

      const duration = segmentDurations[i] || 8;
      const headSegmentPath = path.join(TEMP_DIR, `head-segment-${i}.mp4`);
      const segmentExtracted = extractHeadSegment(talkingHeadVideoPath, cumulativeTime, duration, headSegmentPath);

      if (!segmentExtracted) {
        console.log(`    Story ${i + 1}: Failed to extract head segment`);
        composited.push(null);
        cumulativeTime += duration;
        continue;
      }

      const compositedPath = path.join(TEMP_DIR, `composite-${i}.mp4`);
      const result = compositeHeadOverBackground(scaledBackgrounds[i], headSegmentPath, compositedPath, headPosition);
      if (result) {
        console.log(`    Story ${i + 1}: Composited (${duration}s)`);
        composited.push(result);
      } else {
        composited.push(null);
      }

      cumulativeTime += duration;
    }

    // Step 3: Concatenate all segments with smooth transitions and optional BGM
    console.log(`  [3/3] Concatenating ${composited.filter(s => s).length} segments with ${TRANSITION_CONFIG.type} transitions...`);
    if (bgmPath && fs.existsSync(bgmPath)) {
      console.log(`    🎵 Adding background music: ${path.basename(bgmPath)}`);
    }

    const validSegments = composited.filter(s => s);
    const totalDuration = segmentDurations.reduce((sum, dur) => sum + dur, 0);

    if (validSegments.length === 0) {
      throw new Error('No valid composited segments');
    }

    try {
      // Try with xfade transitions and BGM
      concatenateWithTransitions(validSegments, outputPath, bgmPath, totalDuration);
    } catch (err) {
      // Fallback to simple concat with BGM if available
      console.log(`  ⚠️  Transitions failed: ${err.message}, using direct concatenation...`);

      const concatListPath = path.join(TEMP_DIR, 'concat-list.txt');
      const concatList = validSegments.map(seg => `file '${seg}'`).join('\n');
      fs.writeFileSync(concatListPath, concatList);

      let concatCmd = `ffmpeg -y -f concat -safe 0 -i "${concatListPath}"`;

      if (bgmPath && fs.existsSync(bgmPath)) {
        // Add BGM to fallback concatenation
        concatCmd += ` -i "${bgmPath}" -filter_complex "[1:a]volume=0.15,aloop=loop=-1:size=2e+09[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=3[aout]" -map "0:v" -map "[aout]"`;
      }

      concatCmd += ` -c:v libx264 -preset ultrafast -c:a aac -shortest "${outputPath}"`;

      execSync(concatCmd, { stdio: 'pipe', timeout: 90000 });
    }

    if (fs.existsSync(outputPath)) {
      const sizeGB = (fs.statSync(outputPath).size / 1024 / 1024).toFixed(1);
      console.log(`✅ Composite video ready: ${outputPath} (${sizeGB}MB)`);
      const result = outputPath;
      // Cleanup temp files immediately on success
      try {
        execSync(`rm -rf "${TEMP_DIR}"`, { stdio: 'pipe' });
      } catch {}
      return result;
    }

    throw new Error('Composition failed — output file not created');
  } catch (err) {
    console.error(`❌ Composition error: ${err.message}`);
    return null;
  } finally {
    // Cleanup temp files if still present
    try {
      if (fs.existsSync(TEMP_DIR)) {
        execSync(`rm -rf "${TEMP_DIR}"`, { stdio: 'pipe', timeout: 5000 });
      }
    } catch {}
  }
}

// Export for use in pipeline
export default composeTalkingHeadWithBackgrounds;
