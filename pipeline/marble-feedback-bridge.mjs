/**
 * marble-feedback-bridge.mjs — Bridge Telegram feedback to Marble KG
 *
 * Converts VIVO Telegram reaction callbacks into MarbleVivo.react() calls
 * for continuous learning and KG evolution.
 */

import { MarbleVivo } from '../core/marble-vivo.js';
import { getSharedSessionProcessor } from '../core/shared-session-processor.js';
import sqlite3 from 'sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '..', 'data', 'jarvis.sqlite3');

/**
 * Process VIVO feedback into Marble KG
 * @param {string} userId - User ID (typically 'alex' for VIVO)
 * @param {string} date - Date in YYYYMMDD format
 * @param {number} itemIndex - Story index in briefing (0-based)
 * @param {string} feedback - 'more' or 'less:reason'
 * @param {string} headline - Story headline
 * @param {Object} options - Additional options
 */
export async function bridgeToMarbleKG(userId, date, itemIndex, feedback, headline, options = {}) {
  try {
    console.log(`  🧠 Bridging feedback to Marble KG: ${userId} → ${feedback} on "${headline}"`);

    // Initialize Marble for user with session adaptation
    const sessionProcessor = getSharedSessionProcessor();
    const marble = new MarbleVivo(userId, { sessionProcessor });
    await marble.init();

    // Generate story ID (match format from marble-editorial.mjs)
    const storyId = options.storyId || `insight_${date}_${itemIndex}`;

    // Convert VIVO feedback format to Marble reaction format
    const reaction = mapVivoFeedbackToReaction(feedback);

    // Get story metadata from daily insights if available
    const metadata = await getStoryMetadata(date, itemIndex, headline);

    // Send reaction to Marble KG
    await marble.react(storyId, reaction, {
      topics: metadata.topics,
      source: metadata.source,
      position_in_briefing: itemIndex + 1,
      headline: headline,
      timestamp: new Date().toISOString(),
      original_feedback: feedback
    });

    console.log(`  ✓ Marble KG updated: ${storyId} → ${reaction}`);

  } catch (error) {
    console.error(`  ❌ Marble feedback bridge failed: ${error.message}`);
    // Don't throw - we don't want to break Telegram feedback flow
    // The SQLite write should still succeed even if Marble fails
  }
}

/**
 * Batch process existing feedback from SQLite into Marble KG
 * Useful for migrating historical data or recovering from downtime
 * @param {string} userId - User ID to process
 * @param {number} maxDays - How many days back to process (default: 7)
 */
export async function migrateExistingFeedback(userId = 'alex', maxDays = 7) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH);

    const query = `
      SELECT date, item_index, headline, feedback, created_at
      FROM vivo_feedback
      WHERE user_id = ?
      AND date >= date('now', '-${maxDays} days')
      ORDER BY created_at ASC
    `;

    db.all(query, [userId], async (err, rows) => {
      if (err) {
        db.close();
        return reject(err);
      }

      console.log(`  📊 Migrating ${rows.length} feedback entries to Marble KG...`);

      let processed = 0;
      let failed = 0;

      for (const row of rows) {
        try {
          // Convert date format YYYY-MM-DD to YYYYMMDD
          const dateKey = row.date.replace(/-/g, '');

          await bridgeToMarbleKG(
            userId,
            dateKey,
            row.item_index,
            row.feedback,
            row.headline,
            { migratedAt: new Date().toISOString() }
          );

          processed++;
        } catch (error) {
          console.error(`  ⚠ Failed to migrate feedback: ${error.message}`);
          failed++;
        }
      }

      db.close();
      console.log(`  ✓ Migration complete: ${processed} processed, ${failed} failed`);
      resolve({ processed, failed });
    });
  });
}

// Helper functions

function mapVivoFeedbackToReaction(vivoFeedback) {
  // Map VIVO feedback to Marble reaction types
  if (vivoFeedback === 'more') {
    return 'up';
  }

  if (vivoFeedback.startsWith('less:')) {
    // All "less" reasons map to "down"
    return 'down';
  }

  // Fallback
  return 'skip';
}

async function getStoryMetadata(date, itemIndex, headline) {
  // Try to load story metadata from daily insights file
  const insightsPath = path.join(__dirname, 'data', 'daily-insights', `${date.slice(0,4)}-${date.slice(4,6)}-${date.slice(6,8)}.json`);

  try {
    const fs = await import('fs/promises');
    const insightsData = await fs.readFile(insightsPath, 'utf-8');
    const insights = JSON.parse(insightsData);

    if (insights.editorial && insights.editorial.selected && insights.editorial.selected[itemIndex]) {
      const story = insights.editorial.selected[itemIndex];

      return {
        topics: extractTopicsFromStory(story),
        source: extractSourceFromUrl(story.source_url),
        summary: story.insight || story.summary
      };
    }
  } catch (error) {
    // File not found or parsing error - fall back to basic extraction
  }

  // Fallback: extract what we can from headline
  return {
    topics: extractTopicsFromText(headline),
    source: 'unknown',
    summary: headline
  };
}

function extractTopicsFromStory(story) {
  // Extract topics from story object (already processed by marble-editorial.mjs)
  if (story.topics && Array.isArray(story.topics)) {
    return story.topics;
  }

  return extractTopicsFromText(story.headline || story.insight || '');
}

function extractTopicsFromText(text) {
  const lowerText = text.toLowerCase();
  const topics = [];

  const patterns = {
    'AI': /\b(ai|artificial intelligence|machine learning|llm|gpt|claude)\b/,
    'startups': /\b(startup|vc|funding|investment|seed|series)\b/,
    'tech': /\b(tech|technology|software|hardware|mobile|web)\b/,
    'crypto': /\b(crypto|bitcoin|ethereum|blockchain|web3)\b/,
    'business': /\b(business|company|ceo|revenue|profit|market)\b/
  };

  for (const [topic, pattern] of Object.entries(patterns)) {
    if (pattern.test(lowerText)) {
      topics.push(topic);
    }
  }

  return topics.length > 0 ? topics : ['general'];
}

function extractSourceFromUrl(url) {
  if (!url) return 'unknown';

  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    const sourceMap = {
      'techcrunch.com': 'TechCrunch',
      'hackernews.com': 'Hacker News',
      'reddit.com': 'Reddit',
      'twitter.com': 'Twitter',
      'x.com': 'Twitter',
      'medium.com': 'Medium'
    };
    return sourceMap[hostname] || hostname;
  } catch {
    return 'unknown';
  }
}