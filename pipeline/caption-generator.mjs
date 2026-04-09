#!/usr/bin/env node
/**
 * caption-generator.mjs — TikTok-style word-by-word captions with animated highlighting
 *
 * Converts script text + audio duration into:
 * 1. Word-level timing (timestamps for each word)
 * 2. ASS subtitle file with dynamic word highlighting
 * 3. Integration point for FFmpeg subtitle filter
 *
 * Usage:
 *   const captions = generateWordLevelCaptions(scriptText, audioDuration);
 *   generateASSFile(captions, outputPath);
 */

import fs from 'node:fs';
import path from 'node:path';

// ── Word-Level Timing Generator ─────────────────────────────────────────────

/**
 * Split script into words with precise timestamps
 * @param {string} text - Full script text
 * @param {number} audioDuration - Total audio duration in seconds
 * @returns {Array<{word: string, startTime: number, endTime: number, index: number}>}
 */
export function generateWordLevelCaptions(text, audioDuration) {
  // Split text into words, preserving punctuation
  const words = text.match(/\b[\w'-]+\b|[.!?,;:]/g) || [];

  if (words.length === 0) {
    console.warn('⚠️  No words found in script');
    return [];
  }

  // Calculate word duration based on total time
  const timePerWord = audioDuration / words.length;

  const captions = words.map((word, index) => ({
    word: word.trim(),
    index,
    startTime: index * timePerWord,
    endTime: (index + 1) * timePerWord,
    isWord: /\w/.test(word) // true if actual word, false if punctuation
  }));

  return captions;
}

// ── ASS Subtitle File Generator ─────────────────────────────────────────────

/**
 * Generate ASS (Advanced SubStation Alpha) subtitle file with word-level timing
 * ASS format allows per-character styling and animations
 *
 * Style: Large bold text, center screen, highlight current word with configurable color
 * Options: per-word pop-in animation, dynamic font sizing, karaoke progression
 */
export function generateASSFile(wordCaptions, outputPath, options = {}) {
  if (wordCaptions.length === 0) {
    console.warn('⚠️  No captions to generate');
    return;
  }

  // Configuration with defaults
  const config = {
    highlightColor: options.highlightColor || '&H0000FFFF', // Cyan by default
    baseColor: options.baseColor || '&H00FFFFFF', // White
    fontSize: options.fontSize || 72,
    enablePopIn: options.enablePopIn ?? true,
    enableKaraoke: options.enableKaraoke ?? true,
    fontName: options.fontName || 'Arial',
    category: options.category || 'default' // for category-specific colors
  };

  // Category-specific color presets
  const categoryColors = {
    tech: '&H000080FF', // Red
    business: '&H0000FF00', // Green
    health: '&H00FF8000', // Blue
    entertainment: '&H00FF00FF', // Magenta
    default: '&H0000FFFF' // Cyan
  };

  const highlightColor = categoryColors[config.category] || config.highlightColor;

  // ASS format header with style definitions
  const assHeader = `[Script Info]
Title: VIVO TikTok Captions
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${config.fontName},${config.fontSize},${config.baseColor},&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,3,1,2,0,0,100,1
Style: Highlight,${config.fontName},${config.fontSize},${highlightColor},&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,4,2,2,0,0,100,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  // Generate subtitle events
  let events = '';
  let currentLine = '';
  let lineStartTime = wordCaptions[0].startTime;
  let wordsInLine = 0;
  const wordsPerLine = 5; // 5 words per line for optimal readability
  let wordIndex = 0; // Track position within current line

  for (let i = 0; i < wordCaptions.length; i++) {
    const caption = wordCaptions[i];

    // Skip punctuation, merge with previous word
    if (!caption.isWord) {
      if (currentLine) {
        currentLine += caption.word;
      }
      continue;
    }

    currentLine += (currentLine ? ' ' : '') + caption.word;
    wordsInLine++;
    wordIndex++;

    // Emit line when we reach max words or it's the last word
    if (wordsInLine === wordsPerLine || i === wordCaptions.length - 1) {
      const lineEndTime = caption.endTime;
      const timeStart = formatASSTime(lineStartTime);
      const timeEnd = formatASSTime(lineEndTime);

      // Base text without animation
      events += `Dialogue: 0,${timeStart},${timeEnd},Default,,0,0,0,,${currentLine}\n`;

      // Add pop-in animation effect: scale from 0.8 to 1.0 + highlight color
      if (config.enablePopIn && wordsInLine > 0) {
        const popInDuration = Math.min(0.3, (caption.endTime - caption.startTime) * 2);
        const popInEnd = formatASSTime(Math.min(caption.startTime + popInDuration, lineEndTime));

        // Pop-in animation: starts at slightly smaller scale, zooms to full
        const popInEffect = `{\\t(0,${Math.round(popInDuration * 1000)},\\fscx110\\fscy110)}${currentLine}`;
        events += `Dialogue: 0,${timeStart},${popInEnd},Highlight,,0,0,0,,${popInEffect}\n`;
      }

      // Karaoke-style progression if enabled
      if (config.enableKaraoke && i < wordCaptions.length - 1) {
        const nextCaption = wordCaptions[i + 1];
        const highlightEnd = formatASSTime(nextCaption.startTime);
        events += `Dialogue: 0,${timeStart},${highlightEnd},Highlight,,0,0,0,,${currentLine}\n`;
      }

      currentLine = '';
      wordsInLine = 0;
      wordIndex = 0;
      lineStartTime = i < wordCaptions.length - 1 ? wordCaptions[i + 1].startTime : lineEndTime;
    }
  }

  const assContent = assHeader + events;

  fs.writeFileSync(outputPath, assContent, 'utf8');
  console.log(`✅ ASS subtitle file generated: ${outputPath}`);

  return outputPath;
}

/**
 * Generate SRT subtitle file (simpler format, wider compatibility)
 */
export function generateSRTFile(wordCaptions, outputPath) {
  if (wordCaptions.length === 0) {
    console.warn('⚠️  No captions to generate');
    return;
  }

  let srtContent = '';
  let sequenceNumber = 1;
  let currentLine = '';
  let lineStartTime = wordCaptions[0].startTime;
  let wordsInLine = 0;
  const wordsPerLine = 5;

  for (let i = 0; i < wordCaptions.length; i++) {
    const caption = wordCaptions[i];

    if (!caption.isWord) {
      if (currentLine) {
        currentLine += caption.word;
      }
      continue;
    }

    currentLine += (currentLine ? ' ' : '') + caption.word;
    wordsInLine++;

    if (wordsInLine === wordsPerLine || i === wordCaptions.length - 1) {
      const lineEndTime = caption.endTime;
      const timeStart = formatSRTTime(lineStartTime);
      const timeEnd = formatSRTTime(lineEndTime);

      srtContent += `${sequenceNumber}\n`;
      srtContent += `${timeStart} --> ${timeEnd}\n`;
      srtContent += `${currentLine}\n\n`;

      sequenceNumber++;
      currentLine = '';
      wordsInLine = 0;
      lineStartTime = i < wordCaptions.length - 1 ? wordCaptions[i + 1].startTime : lineEndTime;
    }
  }

  fs.writeFileSync(outputPath, srtContent, 'utf8');
  console.log(`✅ SRT subtitle file generated: ${outputPath}`);

  return outputPath;
}

// ── Time Format Helpers ─────────────────────────────────────────────────────

/**
 * Convert seconds to ASS time format: h:mm:ss.cc
 */
function formatASSTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const centisecs = Math.round((seconds % 1) * 100);

  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centisecs).padStart(2, '0')}`;
}

/**
 * Convert seconds to SRT time format: hh:mm:ss,mmm
 */
function formatSRTTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const millis = Math.round((seconds % 1) * 1000);

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

// ── FFmpeg Integration ──────────────────────────────────────────────────────

/**
 * Generate FFmpeg filter for subtitle burning
 * @param {string} subtitlePath - Path to ASS or SRT file
 * @returns {string} FFmpeg filter string
 */
export function generateFFmpegSubtitleFilter(subtitlePath) {
  // Escape path for FFmpeg filter syntax
  const escapedPath = subtitlePath.replace(/\\/g, '\\\\').replace(/:/g, '\\:');

  // Using subtitles filter with bottom positioning for vertical video (9:16)
  // The subtitle filter automatically handles word positioning
  return `subtitles='${escapedPath}':force_style='FontSize=72,FontName=Arial,PrimaryColour=&H00FFFFFF,BorderStyle=3,Outline=3,Shadow=2'`;
}

/**
 * Build complete FFmpeg command with caption burning
 * @param {string} inputVideo - Input video path
 * @param {string} subtitlePath - ASS/SRT subtitle path
 * @param {string} outputPath - Output video path
 * @returns {string} Complete ffmpeg command
 */
export function buildFFmpegCaptionCommand(inputVideo, subtitlePath, outputPath) {
  const subtitleFilter = generateFFmpegSubtitleFilter(subtitlePath);

  // Build command with proper shell escaping for filter string
  // Use single quotes around filter to prevent shell interpretation, but escape single quotes inside
  const escapedFilter = subtitleFilter.replace(/'/g, "'\\''");

  const command = [
    'ffmpeg -y',
    `-i "${inputVideo}"`,
    '-vf', `'${escapedFilter}'`,
    '-c:v libx264',
    '-preset fast',
    '-c:a aac',
    '-b:a 128k',
    '-movflags +faststart',
    `"${outputPath}"`
  ].join(' ');

  return command;
}

// ── Batch Processing ────────────────────────────────────────────────────────

/**
 * Complete caption generation pipeline
 * @param {string} scriptText - Full script text
 * @param {number} audioDuration - Audio duration in seconds
 * @param {string} outputDir - Directory to save caption files
 * @param {object} options - Optional configuration:
 *   - category: 'tech'|'business'|'health'|'entertainment'|'default'
 *   - highlightColor: Custom color code (e.g., '&H0000FFFF')
 *   - fontSize: Custom font size (default: 72)
 *   - enablePopIn: Enable pop-in animation (default: true)
 *   - enableKaraoke: Enable karaoke-style progression (default: true)
 * @returns {object} Paths to generated caption files
 */
export function generateAllCaptions(scriptText, audioDuration, outputDir, options = {}) {
  // Ensure output directory exists
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Generate word-level captions
  const wordCaptions = generateWordLevelCaptions(scriptText, audioDuration);
  console.log(`📝 Generated timing for ${wordCaptions.filter(c => c.isWord).length} words`);
  if (options.category) {
    console.log(`   Category: ${options.category} (color-coded)`);
  }

  // Generate ASS subtitle file with options
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
  const assPath = path.join(outputDir, `captions-${timestamp}.ass`);
  generateASSFile(wordCaptions, assPath, options);

  // Generate SRT subtitle file (backup format)
  const srtPath = path.join(outputDir, `captions-${timestamp}.srt`);
  generateSRTFile(wordCaptions, srtPath);

  return {
    ass: assPath,
    srt: srtPath,
    wordCount: wordCaptions.filter(c => c.isWord).length,
    totalDuration: audioDuration,
    wordCaptions,
    config: {
      category: options.category || 'default',
      animationsEnabled: options.enablePopIn !== false && options.enableKaraoke !== false
    }
  };
}

// ── Category Detection ─────────────────────────────────────────────────────

/**
 * Auto-detect content category for color-coding
 * @param {string} text - Script text to analyze
 * @returns {string} Category: 'tech', 'business', 'health', 'entertainment', or 'default'
 */
export function detectCategory(text) {
  const lowerText = text.toLowerCase();

  const techKeywords = ['ai', 'tech', 'software', 'algorithm', 'data', 'neural', 'machine learning', 'api', 'code'];
  const businessKeywords = ['market', 'business', 'company', 'investment', 'revenue', 'profit', 'startup', 'enterprise'];
  const healthKeywords = ['health', 'medical', 'doctor', 'disease', 'vaccine', 'treatment', 'patient', 'hospital'];
  const entertainmentKeywords = ['movie', 'music', 'entertainment', 'celebrity', 'show', 'film', 'actor', 'singer'];

  const hasKeywords = (keywords) => keywords.some(kw => lowerText.includes(kw));

  if (hasKeywords(techKeywords)) return 'tech';
  if (hasKeywords(businessKeywords)) return 'business';
  if (hasKeywords(healthKeywords)) return 'health';
  if (hasKeywords(entertainmentKeywords)) return 'entertainment';
  return 'default';
}

// ── CLI Usage ───────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const scriptFile = process.argv[2];
  const duration = parseFloat(process.argv[3] || '30');
  const outputDir = process.argv[4] || './captions';
  const category = process.argv[5]; // Optional: override auto-detected category

  if (!scriptFile || !fs.existsSync(scriptFile)) {
    console.error('Usage: node caption-generator.mjs <script-file> [duration] [output-dir] [category]');
    console.error('Example: node caption-generator.mjs script.txt 45 ./captions tech');
    console.error('\nAvailable categories: tech, business, health, entertainment, default');
    process.exit(1);
  }

  const scriptText = fs.readFileSync(scriptFile, 'utf8');
  const detectedCategory = category || detectCategory(scriptText);

  const options = {
    category: detectedCategory,
    enablePopIn: true,
    enableKaraoke: true
  };

  const result = generateAllCaptions(scriptText, duration, outputDir, options);

  console.log('\n✅ Caption generation complete:');
  console.log(`   ASS: ${result.ass}`);
  console.log(`   SRT: ${result.srt}`);
  console.log(`   Words: ${result.wordCount}`);
  console.log(`   Duration: ${result.totalDuration}s`);
  console.log(`   Category: ${result.config.category}`);
  console.log(`   Animations: ${result.config.animationsEnabled ? 'Enabled' : 'Disabled'}`);
}
