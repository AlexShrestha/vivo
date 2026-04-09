#!/usr/bin/env node
/**
 * send-story-reactions.mjs — Send individual story messages with 👍 More / 👎 Less buttons
 * Collects feedback and updates KG for next briefing personalization
 *
 * Usage:
 *   node send-story-reactions.mjs [date]  # defaults to today (2026-03-22)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const INSIGHTS_DIR = path.join(DATA_DIR, 'daily-insights');
const KG_PATH = path.join(__dirname, '..', 'ops-kg-data.json');

const TELEGRAM_BOT_TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const ALEX_CHAT_ID = '968522464';
const VIVO_GROUP_ID = '-5140692522';

// Get date from args or use today
const today = process.argv[2] || new Date().toISOString().slice(0, 10);
const insightsPath = path.join(INSIGHTS_DIR, `${today}.json`);

if (!fs.existsSync(insightsPath)) {
  console.error(`No briefing found for ${today}`);
  process.exit(1);
}

const briefing = JSON.parse(fs.readFileSync(insightsPath, 'utf8'));
const selected = briefing.editorial?.selected || [];

if (!selected.length) {
  console.log('No selected insights to deliver');
  process.exit(0);
}

// Generate callback_data safe IDs (max 64 chars, alphanumeric + underscore)
function makeCallbackId(date, index, reaction) {
  const dateNum = date.replace(/-/g, '');
  return `vivo_${dateNum}_${index}_${reaction}`.slice(0, 64);
}

async function sendStoryMessage(story, index) {
  // Extract headline: use headline field, or first sentence of insight
  let headline = story.headline;
  if (!headline && story.insight) {
    const match = story.insight.match(/^([^.!?]+[.!?])/);
    headline = match ? match[1] : story.insight.slice(0, 80);
  }
  headline = headline || `Story ${index}`;

  // Build message text with insight and why_selected
  const text = `*${index}. ${headline.trim()}*\n\n${story.insight ? story.insight.slice(0, 200) + '...' : ''}\n\n_Why: ${story.why_selected || 'Selected for you'}_`;

  const inlineKeyboard = {
    inline_keyboard: [
      [
        {
          text: '👍 More',
          callback_data: makeCallbackId(today, index, 'more')
        },
        {
          text: '👎 Less',
          callback_data: makeCallbackId(today, index, 'less')
        }
      ]
    ]
  };

  const targets = [ALEX_CHAT_ID, VIVO_GROUP_ID];
  for (const chat_id of targets) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id,
          text,
          parse_mode: 'Markdown',
          reply_markup: inlineKeyboard,
        }),
      });
      const data = await res.json();
      if (!data.ok) {
        console.error(`Failed to send story ${index} to ${chat_id}:`, data);
      } else {
        console.log(`✓ Story ${index} sent to ${chat_id} (msg ${data.result?.message_id})`);
      }
    } catch (err) {
      console.error(`Error sending story ${index}:`, err.message);
    }
  }
}

async function updateKGFeedback(reaction, storyIndex) {
  if (!fs.existsSync(KG_PATH)) {
    console.log('KG not found, skipping feedback update');
    return;
  }

  const kg = JSON.parse(fs.readFileSync(KG_PATH, 'utf8'));

  // Initialize feedback tracking if not present
  if (!kg.feedback) {
    kg.feedback = {};
  }
  if (!kg.feedback[today]) {
    kg.feedback[today] = {};
  }

  // Record this story's feedback
  if (!kg.feedback[today][storyIndex]) {
    kg.feedback[today][storyIndex] = { more: 0, less: 0 };
  }
  kg.feedback[today][storyIndex][reaction] = (kg.feedback[today][storyIndex][reaction] || 0) + 1;

  // Update last feedback time
  kg.lastFeedback = {
    date: today,
    timestamp: new Date().toISOString(),
    totalFeedbackCount: Object.values(kg.feedback[today]).reduce((sum, s) => sum + (s.more || 0) + (s.less || 0), 0)
  };

  fs.writeFileSync(KG_PATH, JSON.stringify(kg, null, 2));
  console.log(`Updated KG: ${reaction} for story ${storyIndex}`);
}

// Setup callback handler for Telegram updates
async function setupCallbackHandler() {
  console.log('Note: Callback handler requires telegram-bot.js to process updates');
  console.log('Reactions will flow back via telegram bot /callback route');
}

async function main() {
  console.log(`\n📨 VIVO Story Reactions — ${today}`);
  console.log('─'.repeat(50));
  console.log(`Sending ${selected.length} stories with 👍/👎 buttons...\n`);

  // Send each story as individual message
  for (let i = 0; i < selected.length; i++) {
    await sendStoryMessage(selected[i], i + 1);
    // Small delay between messages
    await new Promise(r => setTimeout(r, 500));
  }

  console.log('\n✅ All stories sent with reaction buttons');
  console.log('Note: Button clicks are handled by telegram-bot.js and update the KG');

  await setupCallbackHandler();
  console.log('\nTo expand to 10 stories: generate more insights in editorial step');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
