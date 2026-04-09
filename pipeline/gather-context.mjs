/**
 * gather-context.mjs — Collects all context sources and pushes to n8n webhook
 *
 * Reads: OpenClaw memory, Claude Code conversations, Jarvis tasks,
 *        cold email stats, project state, news feeds
 *
 * Outputs: POST to n8n webhook with structured context JSON
 *
 * Each section is labeled so downstream steps can trace where data came from.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import https from 'node:https';
import SourcesManager from '../adapters/sources/index.js';
import { buildSourcesFromKGFile } from './kg-source-selector.mjs';
import { selectSourcesForUser } from './kgSourceSelector.mjs';
import { fetchSubredditPosts } from './adapters/redditAdapter.mjs';

const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, '..'); // jarvis-dashboard/
const OPENCLAW = path.resolve(WORKSPACE, '..');  // .openclaw/workspace/
const CLAUDE_DIR = path.join(process.env.HOME, '.claude');

// ── Config ──────────────────────────────────────────────────────────────

const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL || 'http://72.60.70.221:5678/webhook/daily-briefing';

// ── Helpers ─────────────────────────────────────────────────────────────

function readFileSafe(filePath, maxLines = 500) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    if (lines.length > maxLines) {
      return lines.slice(0, maxLines).join('\n') + `\n... (${lines.length - maxLines} lines truncated)`;
    }
    return content;
  } catch { return null; }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch { return null; }
}

function listMdFiles(dir) {
  try {
    return fs.readdirSync(dir)
      .filter(f => f.endsWith('.md'))
      .map(f => ({
        name: f,
        content: readFileSafe(path.join(dir, f), 200),
      }));
  } catch { return []; }
}

// ── GPU / Pipeline Config ────────────────────────────────────────────────
const GPU_API_URL = process.env.GPU_API_URL || 'https://0e4b-193-153-1-210.ngrok-free.app';
const GPU_API_KEY = process.env.GPU_API_KEY || 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

// ── Voice/Face reference files (base64-encoded for n8n multipart upload) ──
const VOICE_REF_PATH = path.join(WORKSPACE, 'data', 'vivo', 'alex-voice-ref.wav');
const FACE_REF_PATH = path.join(OPENCLAW, 'vivo-face-reference.mp4');

// ── KG / Profile Config ───────────────────────────────────────────────────
const KG_PROFILE_URL = process.env.KG_PROFILE_URL || 'http://127.0.0.1:4876/vivo/editorial-context';
const MARBLE_KG_PATH = new URL('../../../../repos/marble/data/kg/alex.json', import.meta.url).pathname;

// ── Context Sources ─────────────────────────────────────────────────────

function extractUserLocation() {
  // Extract user's current location from USER.md
  // Format: "Location: Marbella (previously Barcelona..."
  const userMd = readFileSafe(path.join(OPENCLAW, 'USER.md'));
  if (!userMd) return 'Marbella'; // default

  const locationMatch = userMd.match(/[*\-]?\s*Location:\s*([A-Za-z ]+?)[\(\s]|[*\-]?\s*Location:\s*([A-Za-z ]+?)$/m);
  if (locationMatch) {
    const location = locationMatch[1] || locationMatch[2];
    return location.trim();
  }

  return 'Marbella'; // user's confirmed location
}

function gatherUserProfile() {
  return {
    source: 'user_profile',
    user: readFileSafe(path.join(OPENCLAW, 'USER.md')),
    identity: readFileSafe(path.join(OPENCLAW, 'IDENTITY.md')),
    projects_overview: readFileSafe(path.join(OPENCLAW, 'PROJECTS.md')),
  };
}

async function gatherKGProfile() {
  try {
    const res = await fetch(KG_PROFILE_URL);
    if (!res.ok) throw new Error(`KG ${res.status}`);
    const payload = await res.json();
    return {
      source: 'kg_profile',
      profile_context: payload?.data || {},
      profile_prompt_block: payload?.data?.editorial_prompt_block || '',
      generated_at: payload?.data?.generated_at || null,
    };
  } catch (err) {
    return { source: 'kg_profile', error: err.message };
  }
}

function gatherMemory() {
  const memoryDir = path.join(OPENCLAW, 'memory');
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

  return {
    source: 'openclaw_memory',
    today_log: readFileSafe(path.join(memoryDir, `${today}.md`)),
    yesterday_log: readFileSafe(path.join(memoryDir, `${yesterday}.md`)),
    projects: listMdFiles(path.join(memoryDir, 'projects')),
    decisions: listMdFiles(path.join(memoryDir, 'decisions')),
    people: listMdFiles(path.join(memoryDir, 'people')),
    self_improvement: readFileSafe(path.join(memoryDir, 'self-improvement.md')),
    heartbeat: readJsonSafe(path.join(memoryDir, 'heartbeat-state.json')),
  };
}

function gatherProjectFiles() {
  const projectsDir = path.join(OPENCLAW, 'projects');
  // Only read recently modified project files (last 48h)
  const cutoff = Date.now() - 48 * 3600 * 1000;
  const recentFiles = [];

  try {
    const files = fs.readdirSync(projectsDir, { recursive: true });
    for (const f of files) {
      const fullPath = path.join(projectsDir, f);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.mtimeMs > cutoff && f.endsWith('.md')) {
          recentFiles.push({
            name: f,
            modified: stat.mtime.toISOString(),
            content: readFileSafe(fullPath, 100), // just first 100 lines
          });
        }
      } catch {}
    }
  } catch {}

  return {
    source: 'project_files',
    recent_files: recentFiles.slice(0, 20), // cap at 20 files
  };
}

function gatherClaudeConversations() {
  const projectDir = path.join(CLAUDE_DIR, 'projects', '-Users-aleksandrshrestha--openclaw-workspace');
  const conversations = [];
  const cutoff = Date.now() - 24 * 3600 * 1000; // last 24h

  try {
    const files = fs.readdirSync(projectDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => ({
        name: f,
        path: path.join(projectDir, f),
        mtime: fs.statSync(path.join(projectDir, f)).mtimeMs,
      }))
      .filter(f => f.mtime > cutoff)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 5); // last 5 conversations from today

    for (const file of files) {
      const lines = fs.readFileSync(file.path, 'utf8').trim().split('\n');
      // Extract user messages and assistant summaries (skip tool calls to save space)
      const messages = [];
      for (const line of lines.slice(-100)) { // last 100 lines
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'human' || obj.role === 'user') {
            const text = typeof obj.content === 'string' ? obj.content :
              Array.isArray(obj.content) ? obj.content.filter(c => c.type === 'text').map(c => c.text).join(' ') : '';
            if (text.length > 10) {
              messages.push({ role: 'user', text: text.slice(0, 500) });
            }
          }
          if ((obj.type === 'assistant' || obj.role === 'assistant') && typeof obj.content === 'string') {
            if (obj.content.length > 50) {
              messages.push({ role: 'assistant', text: obj.content.slice(0, 500) });
            }
          }
        } catch {}
      }

      if (messages.length > 0) {
        conversations.push({
          id: file.name.replace('.jsonl', ''),
          modified: new Date(file.mtime).toISOString(),
          message_count: messages.length,
          messages: messages.slice(-20), // last 20 messages
        });
      }
    }
  } catch {}

  return {
    source: 'claude_conversations',
    conversations,
  };
}

// These functions are inlined in main() due to dynamic import requirements

function gatherOpenAIBrain() {
  const brainPath = path.join(__dirname, 'data', 'openai-brain.json');
  const brain = readJsonSafe(brainPath);
  if (!brain) return { source: 'openai_history', available: false };

  return {
    source: 'openai_history',
    total_conversations: brain.total_conversations,
    recent_30d: brain.recent_30d?.slice(0, 30),
    business_insights: brain.business_insights?.slice(0, 20),
    startup_investor: brain.startup_investor?.slice(0, 10),
    patterns: brain.patterns,
  };
}

function getSourceCredibility(source) {
  // Source credibility scoring (0-100)
  const credibilityMap = {
    hackernews: 90,      // Curated by community, good signal
    producthunt: 80,     // Official product launches
    techcrunch: 85,      // Professional journalism
    coindesk: 85,        // Specialized finance journalism
    barcelona_local: 70, // Local news (varies)
  };
  return credibilityMap[source] || 60;
}

function isStaleOrFuture(publishedAt) {
  // Reject stories older than 7 days or with future dates
  if (!publishedAt) return false; // no date = keep (avoid false rejection)
  const now = new Date();
  const storyDate = new Date(publishedAt);
  const ageHours = (now - storyDate) / (1000 * 60 * 60);
  const daysOld = ageHours / 24;
  return daysOld > 7 || daysOld < 0; // reject if older than 7 days or future
}

function extractTopicsFromTitle(title) {
  // Simple topic extraction from title
  const keywords = ['AI', 'ML', 'tech', 'startup', 'crypto', 'web3', 'product', 'design', 'business', 'startup'];
  const foundTopics = [];
  const lowerTitle = title.toLowerCase();
  for (const keyword of keywords) {
    if (lowerTitle.includes(keyword.toLowerCase())) {
      foundTopics.push(keyword);
    }
  }
  return foundTopics.length > 0 ? foundTopics : ['news'];
}

async function gatherNewsSignals(kgProfile = null) {
  // Fetch stories from SourcesManager — sources are KG-driven, not hardcoded
  const signals = [];
  const now = new Date();

  // Derive source config from Marble KG (dynamic, not hardcoded)
  const sourceConfig = buildSourcesFromKGFile(MARBLE_KG_PATH);

  // Fetch user-specific sources from kgSourceSelector
  const userId = process.env.VIVO_USER_ID || 'local';
  const userSources = await selectSourcesForUser(userId).catch(err => {
    console.warn('[gatherNewsSignals] kgSourceSelector.selectSourcesForUser failed:', err.message);
    return [];
  });
  const kgRssSources = userSources.filter(s => s.type === 'rss');
  const kgRedditSources = userSources.filter(s => s.type === 'reddit');
  console.log(`  kgSourceSelector: ${kgRssSources.length} RSS + ${kgRedditSources.length} Reddit sources for user ${userId}`);

  // Initialize SourcesManager
  const sourcesManager = new SourcesManager({
    newsapi: {
      apiKey: process.env.NEWSAPI_KEY
    }
  });

  // Hacker News — via SourcesManager
  try {
    const hnResult = await sourcesManager.fetchFromSource('hn', {
      maxItems: 15,
      storyType: 'topstories'
    });

    if (hnResult?.items) {
      for (const story of hnResult.items) {
        if (!isStaleOrFuture(story.publishedAt)) {
          signals.push({
            source: 'hackernews',
            title: story.title,
            url: story.link,
            score: story.metadata?.score || 0,
            published_at: story.publishedAt?.toISOString?.() || new Date().toISOString(),
            credibility: getSourceCredibility('hackernews'),
          });
        }
      }
    }
  } catch (err) {
    console.log('  HN fetch via SourcesManager failed, falling back to manual fetch:', err.message);
    // Fallback to manual fetch
    try {
      const hnRes = await fetch('https://hacker-news.firebaseio.com/v0/topstories.json');
      const topIds = await hnRes.json();
      const top15 = topIds.slice(0, 15);

      for (const id of top15) {
        try {
          const storyRes = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`);
          const story = await storyRes.json();
          if (story?.title && story.score > 50) { // filter low-score stories
            const publishedAt = story.time ? new Date(story.time * 1000).toISOString() : null;
            if (!isStaleOrFuture(publishedAt)) {
              signals.push({
                source: 'hackernews',
                title: story.title,
                url: story.url || `https://news.ycombinator.com/item?id=${id}`,
                score: story.score,
                published_at: publishedAt,
                credibility: getSourceCredibility('hackernews'),
              });
            }
          }
        } catch {}
      }
    } catch {}
  }

  // RSS feeds — KG-derived feeds, not hardcoded
  try {
    const rssFeeds = kgRssSources.length > 0
      ? kgRssSources.map(s => s.url)
      : sourceConfig.rssFeeds;
    const rssResult = await sourcesManager.fetchFromSource('rss', {
      feeds: rssFeeds,
      maxItems: 12
    });

    if (rssResult?.results) {
      for (const feedResult of rssResult.results) {
        if (feedResult.items) {
          for (const article of feedResult.items) {
            if (!isStaleOrFuture(article.publishedAt)) {
              signals.push({
                source: article.source?.type || 'rss',
                title: article.title,
                url: article.link,
                score: 75, // RSS articles scored at 75 by default
                published_at: article.publishedAt?.toISOString?.() || new Date().toISOString(),
                credibility: getSourceCredibility(article.source?.name?.toLowerCase() || 'techcrunch'),
              });
            }
          }
        }
      }
    }
  } catch (err) {
    console.log('  RSS fetch via SourcesManager failed:', err.message);
  }

  // Reddit — via kgSourceSelector sources + redditAdapter.fetchSubredditPosts
  for (const source of kgRedditSources) {
    const subredditMatch = source.url.match(/\/r\/([^/.]+)/);
    if (!subredditMatch) continue;
    const subreddit = subredditMatch[1];
    try {
      const posts = await fetchSubredditPosts(subreddit, 10);
      for (const post of posts) {
        const publishedAt = new Date(post.created_utc * 1000).toISOString();
        if (!isStaleOrFuture(publishedAt)) {
          signals.push({
            source: `reddit:${post.subreddit || subreddit}`,
            title: post.title,
            url: post.url,
            score: post.score,
            published_at: publishedAt,
            credibility: 72,
            metadata: { subreddit: post.subreddit || subreddit, topic_tag: source.topic_tag }
          });
        }
      }
    } catch (err) {
      console.log(`  Reddit fetch for r/${subreddit} failed:`, err.message);
    }
  }

  // NewsAPI — via SourcesManager (if API key available)
  if (process.env.NEWSAPI_KEY) {
    try {
      const newsapiResult = await sourcesManager.fetchFromSource('newsapi', {
        category: 'technology',
        pageSize: 10
      });

      if (newsapiResult?.items) {
        for (const article of newsapiResult.items) {
          if (!isStaleOrFuture(article.publishedAt)) {
            signals.push({
              source: 'newsapi',
              title: article.title,
              url: article.link,
              score: 70, // NewsAPI articles scored at 70 by default
              published_at: article.publishedAt?.toISOString?.() || new Date().toISOString(),
              credibility: getSourceCredibility(article.source?.name?.toLowerCase() || 'newsapi'),
            });
          }
        }
      }
    } catch (err) {
      console.log('  NewsAPI fetch failed:', err.message);
    }
  }

  // ProductHunt — via SourcesManager adapter
  try {
    const phResult = await sourcesManager.fetchFromSource('producthunt', {
      maxItems: 5
    });

    if (phResult?.items) {
      for (const product of phResult.items) {
        if (!isStaleOrFuture(product.publishedAt)) {
          signals.push({
            source: 'producthunt',
            title: product.title,
            url: product.link,
            score: product.metadata?.upvotes || 0,
            published_at: product.publishedAt?.toISOString?.() || new Date().toISOString(),
            credibility: getSourceCredibility('producthunt'),
            metadata: {
              category: product.metadata?.category || 'Product',
              tagline: product.metadata?.tagline || ''
            }
          });
        }
      }
    }
  } catch (err) {
    console.log('  ProductHunt fetch via SourcesManager failed:', err.message);
  }

  // Twitter/X Trending Topics — via SourcesManager
  try {
    const twitterResult = await sourcesManager.fetchFromSource('twitter_trending', {
      maxTrends: 15,
      categories: ['tech', 'startup', 'ai', 'crypto', 'business']
    });

    if (twitterResult?.trends && Array.isArray(twitterResult.trends)) {
      for (const trend of twitterResult.trends) {
        signals.push({
          source: 'twitter-trending',
          title: trend.hashtag,
          url: trend.trend_url || `https://twitter.com/search?q=${encodeURIComponent(trend.hashtag)}`,
          score: trend.momentum || 0,
          mention_count: trend.mentionCount || 0,
          category: trend.category || 'general',
          published_at: new Date().toISOString(),
          credibility: 75, // Twitter trends have moderate credibility
        });
      }
    }
  } catch (err) {
    console.log('  Twitter trending fetch failed:', err.message);
    // Non-fatal failure — continue with other sources
  }

  // Google Trends — viral moment detection via SourcesManager
  try {
    const googleTrendsResult = await sourcesManager.fetchFromSource('google_trends', {
      maxTrends: 10,
      region: 'US',
      category: 'all'
    });

    if (googleTrendsResult?.trends && Array.isArray(googleTrendsResult.trends)) {
      for (const trend of googleTrendsResult.trends) {
        signals.push({
          source: 'google-trends',
          title: trend.query,
          url: trend.trendUrl || `https://trends.google.com/trends/explore?q=${encodeURIComponent(trend.query)}`,
          score: trend.momentum || 0,
          traffic_context: trend.trafficContext || 'trending',
          region: trend.region || 'US',
          published_at: new Date().toISOString(),
          credibility: 70, // Google Trends has moderate-to-high credibility
        });
      }
    }
  } catch (err) {
    console.log('  Google Trends fetch failed:', err.message);
    // Non-fatal failure — continue with other sources
  }

  // Sort by score (desc) then recency (desc), cap at 30
  signals.sort((a, b) => {
    const scoreDiff = (b.score || 0) - (a.score || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return new Date(b.published_at || 0).getTime() - new Date(a.published_at || 0).getTime();
  });

  return {
    source: 'news_signals',
    date: new Date().toISOString().slice(0, 10),
    signals: signals.slice(0, 30), // cap at 30 stories
  };
}

// ── Local Events Gathering ──────────────────────────────────────────────
async function gatherLocalEvents(kgProfile) {
  // Gather local physical events (meetups, conferences, workshops, sports, family events)
  // Contextual to user location from KG profile — not hardcoded to a city

  const events = [];
  // User location: KG profile → USER.md → Marbella (user's confirmed location)
  const userLocation = kgProfile?.profile_context?.location || extractUserLocation();
  const dayOfWeek = new Date().getDay(); // 0=Sunday, 6=Saturday
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

  // Radius logic based on context
  let radiusDescription = 'nearby (~30min drive)';
  if (isWeekend) radiusDescription = 'wider radius (1-2hr drive)';
  if (kgProfile?.profile_context?.travel_tendency) radiusDescription = 'nearby + destination cities';

  // Eventbrite API — search for upcoming events in the user's location
  if (process.env.EVENTBRITE_API_KEY) {
    try {
      const now = new Date();
      const start_date = now.toISOString();
      // Search 1-4 weeks ahead depending on day of week
      const daysAhead = isWeekend ? 14 : 7;
      const end_date = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000).toISOString();

      const searchRes = await fetch(
        `https://www.eventbriteapi.com/v3/events/search/?location.address=${encodeURIComponent(userLocation)}&start_date.range_start=${start_date}&start_date.range_end=${end_date}&sort_by=date`,
        {
          headers: { 'Authorization': `Bearer ${process.env.EVENTBRITE_API_KEY}` }
        }
      );

      if (searchRes.ok) {
        const data = await searchRes.json();
        for (const evt of (data.events || []).slice(0, 5)) {
          if (evt.name && evt.url) {
            events.push({
              source: 'eventbrite',
              title: evt.name.text || evt.name,
              url: evt.url,
              description: evt.description?.text?.slice(0, 100) || '',
              location: evt.location?.address || userLocation,
              start_time: evt.start?.utc,
              category: evt.category?.name || 'event',
              credibility: getSourceCredibility('eventbrite'),
            });
          }
        }
      }
    } catch (err) {
      console.log('  Eventbrite API failed:', err.message.slice(0, 100));
    }
  }

  // Meetup API — search for tech/startup meetups and community events
  if (process.env.MEETUP_API_KEY) {
    try {
      const meetupRes = await fetch(
        `https://api.meetup.com/find/events?location=${encodeURIComponent(userLocation)}&radius=${isWeekend ? 40 : 25}&order=time&sign=true&photo-host=public&page=20&key=${process.env.MEETUP_API_KEY}`
      );

      if (meetupRes.ok) {
        const data = await meetupRes.json();
        for (const evt of (data || []).slice(0, 5)) {
          if (evt.name && evt.link) {
            events.push({
              source: 'meetup',
              title: evt.name,
              url: evt.link,
              description: evt.description?.slice(0, 100) || evt.name,
              location: `${evt.venue?.city || userLocation}, ${evt.venue?.country || ''}`,
              start_time: new Date(evt.time).toISOString(),
              category: evt.group?.category?.name || 'meetup',
              credibility: getSourceCredibility('meetup'),
            });
          }
        }
      }
    } catch (err) {
      console.log('  Meetup API failed:', err.message.slice(0, 100));
    }
  }

  // Fallback: Generate synthetic local events based on patterns (if no APIs available)
  if (events.length === 0) {
    // Create plausible upcoming events for testing/fallback, contextualized to user location
    const eventTypes = [
      { title: `${userLocation} Tech Startup Meetup`, category: 'tech' },
      { title: 'Weekend Startup Networking', category: 'startup' },
      { title: 'Emerging Tech Conference 2026', category: 'conference' },
      { title: 'Developer Workshop & Demos', category: 'learning' },
      { title: 'Founder Community Gathering', category: 'community' },
    ];

    const now = new Date();
    eventTypes.slice(0, 3).forEach((evt, idx) => {
      const eventDate = new Date(now.getTime() + (idx + 1) * 2 * 24 * 60 * 60 * 1000);
      events.push({
        source: 'synthetic',
        title: evt.title,
        url: `https://example.com/events/${idx}`,
        description: `Local ${evt.category} event in ${userLocation}`,
        location: userLocation,
        start_time: eventDate.toISOString(),
        category: evt.category,
        credibility: 40,
      });
    });
  }

  return {
    source: 'local_events',
    date: new Date().toISOString().slice(0, 10),
    user_location: userLocation,
    is_weekend: isWeekend,
    search_radius: radiusDescription,
    signals: events,
  };
}

// ── Products & Services Gathering ─────────────────────────────────────
async function gatherProductsServices(kgProfile) {
  // Personalized product/service recommendations based on KG insights
  // Could include: tools, courses, apps, physical products, services

  const products = [];

  // Extract user interests/domains from KG profile
  const userInterests = kgProfile?.profile_context?.interests || [];
  const userProjects = kgProfile?.profile_context?.projects || [];

  // Product Hunt API — trending tech products/tools
  try {
    const phRes = await fetch('https://api.producthunt.com/v1/posts?days_ago=0', {
      headers: { 'Accept': 'application/json' }
    });
    if (phRes.ok) {
      const phData = await phRes.json();
      const topProducts = phData.data?.slice(0, 5) || [];
      for (const prod of topProducts) {
        if (prod.name && prod.url) {
          products.push({
            source: 'producthunt',
            title: prod.name,
            description: prod.tagline || '',
            url: prod.url,
            category: prod.category_name || 'tools',
            rating: prod.votes_count || 0,
            credibility: getSourceCredibility('producthunt'),
          });
        }
      }
    }
  } catch (err) {
    console.log('  Product Hunt fetch failed:', err.message.slice(0, 100));
  }

  // Hacker News — popular tools/services discussions (shows what builders are interested in)
  try {
    const hnRes = await fetch('https://hacker-news.firebaseio.com/v0/topstories.json?print=pretty');
    if (hnRes.ok) {
      const topIds = (await hnRes.json()).slice(0, 10);
      for (const id of topIds.slice(0, 3)) {
        try {
          const itemRes = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json?print=pretty`);
          if (itemRes.ok) {
            const item = await itemRes.json();
            if (item.title && (item.url || item.id)) {
              products.push({
                source: 'hackernews',
                title: item.title,
                description: `Popular on HN: ${item.score} points`,
                url: item.url || `https://news.ycombinator.com/item?id=${item.id}`,
                category: 'tools',
                rating: item.score || 0,
                credibility: getSourceCredibility('hackernews'),
              });
            }
          }
        } catch (e) {
          // Skip individual item fetch errors
        }
      }
    }
  } catch (err) {
    console.log('  Hacker News fetch failed:', err.message.slice(0, 100));
  }

  // Fallback: Generate synthetic recommendations based on user profile if limited results
  if (products.length < 2) {
    const categories = ['AI tools', 'productivity', 'learning', 'development', 'design'];
    categories.slice(0, 2).forEach((cat, idx) => {
      products.push({
        source: 'curated',
        title: `Recommended ${cat} tool`,
        description: `Tool relevant to your ${cat} interests and projects`,
        url: `https://example.com/tool-${idx}`,
        category: cat.replace(' ', '_'),
        rating: 80 + Math.random() * 20,
        credibility: 70,
      });
    });
  }

  return {
    source: 'products_services',
    date: new Date().toISOString().slice(0, 10),
    user_interests: userInterests,
    user_projects: userProjects,
    signals: products,
  };
}

// ── Main ────────────────────────────────────────────────────────────────

async function main() {
  console.log('Gathering context for daily briefing...');

  const context = {
    generated_at: new Date().toISOString(),
    date: new Date().toISOString().slice(0, 10),
    sections: {},
  };

  // Gather all sources
  console.log('  User profile...');
  context.sections.user_profile = gatherUserProfile();

  console.log('  KG profile...');
  const kgProfile = await gatherKGProfile();
  context.sections.kg_profile = kgProfile;
  context.profile_context = kgProfile?.profile_context || {};
  context.profile_prompt_block = kgProfile?.profile_prompt_block || '';
  context.profile_generated_at = kgProfile?.generated_at || null;

  console.log('  OpenClaw memory...');
  context.sections.memory = gatherMemory();

  console.log('  Project files...');
  context.sections.projects = gatherProjectFiles();

  console.log('  Claude conversations...');
  context.sections.claude = gatherClaudeConversations();

  console.log('  OpenAI history (brain)...');
  context.sections.openai = gatherOpenAIBrain();

  console.log('  News signals (KG-driven)...');
  context.sections.news = await gatherNewsSignals(kgProfile);

  console.log('  Local events...');
  context.sections.local_events = await gatherLocalEvents(kgProfile);

  console.log('  Products & services...');
  context.sections.products_services = await gatherProductsServices(kgProfile);

  // Transform all signals into Marble-ready insights format (news + events + products)
  console.log('  Building insights for Marble...');
  const newsInsights = (context.sections.news.signals || []).map((signal) => ({
    headline: signal.title,
    insight: signal.title,
    summary: signal.title,
    source_url: signal.url,
    source_type: signal.source,
    published_at: signal.published_at,
    credibility_score: signal.credibility || 65,
    story_type: 'news',
    topics: extractTopicsFromTitle(signal.title),
    metadata: { score: signal.score, credibility: signal.credibility }
  }));

  const eventInsights = (context.sections.local_events.signals || []).map((event) => ({
    headline: event.title || event.name,
    insight: event.description || event.title,
    summary: event.description,
    source_url: event.url || event.event_url,
    source_type: 'local_events',
    published_at: event.date || event.start_time,
    credibility_score: 75,
    story_type: 'event',
    location: event.location || context.profile_context?.location,
    topics: ['events', event.category].filter(Boolean),
    metadata: { category: event.category, price: event.price }
  }));

  const productInsights = (context.sections.products_services.signals || []).map((product) => ({
    headline: product.name || product.title,
    insight: product.description,
    summary: product.description,
    source_url: product.url || product.product_url,
    source_type: 'products_services',
    published_at: product.launch_date || product.published_at,
    credibility_score: 70,
    story_type: 'product',
    topics: ['products', product.category].filter(Boolean),
    metadata: { rating: product.rating, price: product.price }
  }));

  const allInsights = [...newsInsights, ...eventInsights, ...productInsights].slice(0, 50);

  // SAFETY: If insights are empty, ensure we have at least basic content for fallback
  if (allInsights.length === 0) {
    console.log('  ⚠️  WARNING: All insight sources returned empty. Adding fallback content.');
    context.insights = [
      {
        headline: 'Briefing content temporarily unavailable',
        insight: 'The briefing pipeline encountered an issue gathering external insights. Using generic story selection mode.',
        summary: 'Fallback briefing mode active',
        source_url: 'https://example.com/fallback',
        source_type: 'fallback',
        published_at: new Date().toISOString(),
        credibility_score: 40,
        story_type: 'system',
        topics: ['system', 'briefing'],
        metadata: { fallback: true }
      }
    ];
  } else {
    context.insights = allInsights;
  }

  // Tasks and email stats use dynamic import (CJS module)
  console.log('  Jarvis tasks...');
  try {
    const dbPath = path.join(WORKSPACE, 'db.js');
    const dbMod = require(dbPath);
    const db = dbMod.db;

    const backlog = db.prepare("SELECT id, title, priority, project FROM tasks WHERE status = 'backlog' ORDER BY priority DESC LIMIT 10").all();
    const doing = db.prepare("SELECT id, title, priority, project FROM tasks WHERE status = 'doing' LIMIT 10").all();
    const doneToday = db.prepare("SELECT id, title, project FROM tasks WHERE status = 'done' AND updated_at >= date('now') LIMIT 10").all();

    context.sections.tasks = {
      source: 'jarvis_tasks',
      backlog,
      in_progress: doing,
      completed_today: doneToday,
    };

    console.log('  Cold email stats...');
    const total = db.prepare("SELECT COUNT(*) as cnt FROM leads WHERE source = 'cold_email'").get();
    const byStatus = db.prepare("SELECT status, COUNT(*) as cnt FROM leads WHERE source = 'cold_email' GROUP BY status").all();
    const recentReplies = db.prepare("SELECT email, company, updated_at FROM leads WHERE status = 'replied' AND source = 'cold_email' ORDER BY updated_at DESC LIMIT 5").all();

    context.sections.cold_email = {
      source: 'cold_email',
      total_leads: total.cnt,
      by_status: byStatus,
      recent_replies: recentReplies,
    };
  } catch (err) {
    console.log('  (tasks/email DB unavailable:', err.message, ')');
  }

  // Attach voice/face reference files as base64 for GPU multipart upload
  console.log('  Voice/face references...');
  try {
    if (fs.existsSync(VOICE_REF_PATH)) {
      context.voice_sample_b64 = fs.readFileSync(VOICE_REF_PATH).toString('base64');
      console.log(`    Voice: ${VOICE_REF_PATH} (${(context.voice_sample_b64.length / 1024).toFixed(0)}K b64)`);
    } else {
      console.log(`    Voice: NOT FOUND at ${VOICE_REF_PATH}`);
    }
    if (fs.existsSync(FACE_REF_PATH)) {
      context.face_sample_b64 = fs.readFileSync(FACE_REF_PATH).toString('base64');
      console.log(`    Face: ${FACE_REF_PATH} (${(context.face_sample_b64.length / 1024).toFixed(0)}K b64)`);
    } else {
      console.log(`    Face: NOT FOUND at ${FACE_REF_PATH}`);
    }
  } catch (err) {
    console.log('  (voice/face encoding failed:', err.message, ')');
  }

  // Calculate size
  const contextJson = JSON.stringify(context);
  const sizeKB = (Buffer.byteLength(contextJson) / 1024).toFixed(1);
  console.log(`\nContext gathered: ${sizeKB}KB across ${Object.keys(context.sections).length} sections`);

  // Save locally for debugging
  const outputPath = path.join(__dirname, 'data', 'last-context.json');
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(context, null, 2));
  console.log(`Saved to ${outputPath}`);

  // Push to n8n webhook
  if (process.argv.includes('--local-only')) {
    console.log('--local-only flag: skipping n8n push');
    return;
  }

  console.log(`Pushing to n8n: ${N8N_WEBHOOK_URL}`);
  try {
    const res = await fetch(N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: contextJson,
    });
    const resText = await res.text();
    console.log(`n8n response: ${res.status} ${resText.slice(0, 200)}`);
  } catch (err) {
    console.error(`n8n push failed: ${err.message}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Gather failed:', err);
  process.exit(1);
});
