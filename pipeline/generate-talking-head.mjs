/**
 * generate-talking-head.mjs — Generate AI talking-head image for lip sync
 *
 * Creates a photorealistic talking head image thematically matched to today's briefing topic.
 * Optimized for lip-sync video generation - neutral expression, good lighting, clear face.
 *
 * Usage:
 *   node generate-talking-head.mjs [--editorial editorial.json]
 *
 * Returns: head image path ready for lip sync
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const WORKSPACE = path.resolve(__dirname, '..', '..');

// GPU server config
const VIVO_CONFIG = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'configs', 'vivo.json'), 'utf8'));
const GPU_API_URL = process.env.GPU_API_URL || VIVO_CONFIG.GPU_API_URL;
const GPU_API_KEY = process.env.GPU_API_KEY || 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

// ── Helpers ──────────────────────────────────────────────────────────────

async function callAI(systemPrompt, userContent, maxTokens = 500) {
  try {
    const { aiCall } = await import('../ai-fallback.js');
    return await aiCall({
      prompt: userContent,
      system: systemPrompt,
      maxTokens
    });
  } catch (err) {
    console.log(`AI call failed: ${err.message}`);
    return null;
  }
}

function parseJSON(text) {
  try {
    const match = text.match(/[\[{][\s\S]*[\]}]/);
    if (match) return JSON.parse(match[0]);
  } catch {}
  return null;
}

// ── Talking Head Generation ──────────────────────────────────────────────

async function generateHeadPrompt(editorial) {
  console.log('  Analyzing briefing topics for head generation...');

  const selected = editorial?.selected || [];
  if (!selected.length) {
    console.log('  ⚠ No editorial stories - using default professional head');
    return {
      theme: 'professional',
      prompt: 'Professional news anchor headshot, neutral expression, studio lighting, business attire, clean background'
    };
  }

  // Extract dominant themes from headlines
  const headlines = selected.map(s => s.headline || s.insight?.slice(0, 80)).join(' | ');
  const themes = selected.map(s => s.theme || s.category || 'general').join(', ');

  const result = await callAI(
    `You are creating a talking head image for a video briefing. Analyze the news topics and determine the most appropriate visual theme.

Choose the best talking head style from these options:
- "tech": Tech industry professional, modern minimal style
- "business": Financial/business executive, corporate professional
- "science": Research professional, academic style
- "geopolitics": International correspondent, serious journalistic
- "professional": Generic news anchor, neutral professional

Return JSON: {"theme": "chosen_theme", "reasoning": "why", "prompt": "detailed_image_generation_prompt"}

The prompt should be: photorealistic headshot, neutral expression, studio lighting, professional attire, clean background, optimized for lip sync video generation.`,
    `Headlines: ${headlines}\nCategories: ${themes}`
  );

  const parsed = parseJSON(result);
  if (!parsed?.prompt) {
    console.log('  ⚠ AI analysis failed, using default');
    return {
      theme: 'professional',
      prompt: 'Professional news anchor headshot, neutral expression, studio lighting, business attire, clean background'
    };
  }

  console.log(`  → Theme: ${parsed.theme} (${parsed.reasoning})`);
  console.log(`  → Prompt: "${parsed.prompt.slice(0, 60)}..."`);
  return parsed;
}

async function generateTalkingHead(editorial) {
  console.log('Generating talking head image...');

  if (!GPU_API_URL) {
    console.log('  GPU_API_URL not configured, skipping');
    return null;
  }

  try {
    // Generate thematic prompt
    const headSpec = await generateHeadPrompt(editorial);

    // Submit to GPU image generation
    console.log(`  Submitting to ${GPU_API_URL}/generate-image...`);
    const payload = {
      prompt: `${headSpec.prompt}, photorealistic, 8k, professional headshot, neutral expression, studio lighting, clear face for lip sync, shallow depth of field`,
      width: 512,  // Square format for face images
      height: 512,
      steps: 30,   // Higher quality for face generation
      guidance: 4.0,
    };

    const submitRes = await fetch(`${GPU_API_URL}/generate-image`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': GPU_API_KEY,
        'ngrok-skip-browser-warning': 'true',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });

    if (!submitRes.ok) {
      const errorText = await submitRes.text();
      throw new Error(`GPU submission failed ${submitRes.status}: ${errorText.slice(0, 200)}`);
    }

    const submitResult = await submitRes.json();
    if (!submitResult.job_id) {
      throw new Error('No job_id returned from GPU server');
    }

    console.log(`  → Job submitted: ${submitResult.job_id}`);

    // Poll for completion
    const imageUrl = await pollForTalkingHead(submitResult.job_id);
    if (!imageUrl) return null;

    // Download the image
    const imagePath = await downloadTalkingHead(imageUrl);
    if (!imagePath) return null;

    return {
      theme: headSpec.theme,
      prompt: headSpec.prompt,
      path: imagePath,
      url: imageUrl,
      job_id: submitResult.job_id
    };

  } catch (err) {
    console.error(`  Talking head generation error: ${err.message}`);
    return null;
  }
}

async function pollForTalkingHead(jobId, maxWaitMs = 180000) { // 3 min max
  const start = Date.now();
  let interval = 5000;

  console.log('  Polling for completion...');

  while (Date.now() - start < maxWaitMs) {
    await new Promise(r => setTimeout(r, interval));

    try {
      const statusRes = await fetch(`${GPU_API_URL}/status/${jobId}`, {
        headers: {
          'x-api-key': GPU_API_KEY,
          'ngrok-skip-browser-warning': 'true'
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!statusRes.ok) {
        console.log(`  → Status check failed (${statusRes.status}), retrying...`);
        interval = Math.min(interval * 1.3, 20000);
        continue;
      }

      const status = await statusRes.json();
      const elapsed = Math.round((Date.now() - start) / 1000);

      if (status.status === 'done' || status.status === 'ok') {
        const imageUrl = status.url || status.image_url || `${GPU_API_URL}/download/${jobId}`;
        console.log(`  → Head generated in ${elapsed}s: ${imageUrl}`);
        return imageUrl;
      }

      if (status.status === 'error') {
        console.error(`  → Generation failed: ${status.error || 'Unknown error'}`);
        return null;
      }

      console.log(`  → Processing... (${elapsed}s)`);
      interval = Math.min(interval * 1.2, 15000);

    } catch (err) {
      console.log(`  → Poll error: ${err.message}, retrying...`);
    }
  }

  console.error('  → Talking head generation timed out');
  return null;
}

async function downloadTalkingHead(imageUrl) {
  console.log('  Downloading talking head image...');

  try {
    const downloadRes = await fetch(imageUrl, {
      headers: {
        'x-api-key': GPU_API_KEY,
        'ngrok-skip-browser-warning': 'true'
      },
      signal: AbortSignal.timeout(30000),
    });

    if (!downloadRes.ok) {
      throw new Error(`Download failed: ${downloadRes.status}`);
    }

    const buffer = Buffer.from(await downloadRes.arrayBuffer());
    if (buffer.length < 10000) {
      throw new Error(`Image too small (${buffer.length} bytes) - likely failed`);
    }

    // Save with timestamp to avoid conflicts
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
    const filename = `talking-head-${timestamp}.png`;
    const outputPath = path.join(DATA_DIR, filename);

    fs.writeFileSync(outputPath, buffer);
    console.log(`  → Head saved: ${outputPath} (${(buffer.length / 1024).toFixed(0)}KB)`);

    // Also create a 'latest' symlink for easy reference
    const latestPath = path.join(DATA_DIR, 'latest-talking-head.png');
    try {
      if (fs.existsSync(latestPath)) fs.unlinkSync(latestPath);
      fs.symlinkSync(path.basename(outputPath), latestPath);
    } catch {} // Non-critical if symlink fails

    return outputPath;

  } catch (err) {
    console.error(`  → Download error: ${err.message}`);
    return null;
  }
}

// ── Export for pipeline integration ──────────────────────────────────────

export { generateTalkingHead };

// ── Standalone execution ─────────────────────────────────────────────────

async function main() {
  // Load editorial from today's insights
  const today = new Date().toISOString().slice(0, 10);
  const insightsPath = path.join(DATA_DIR, 'daily-insights', `${today}.json`);

  let editorial = {};
  if (fs.existsSync(insightsPath)) {
    const insights = JSON.parse(fs.readFileSync(insightsPath, 'utf8'));
    editorial = insights.editorial || {};
  } else {
    console.log(`⚠ No insights found for ${today}, using default head generation`);
  }

  const result = await generateTalkingHead(editorial);

  if (result) {
    console.log(`\n✅ Talking head generated: ${result.path}`);
    console.log(`   Theme: ${result.theme}`);
    console.log(`   Ready for lip sync video generation`);

    // Output JSON for automation
    console.log('\n' + JSON.stringify({
      success: true,
      path: result.path,
      url: result.url,
      theme: result.theme
    }));
  } else {
    console.error('\n❌ Talking head generation failed');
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