/**
 * vivo-api-client.mjs
 *
 * Client for the Vivo Stories API v2.0
 * Base: https://vad-serv-1.tail5fdf86.ts.net (Tailscale)
 *
 * Flow: POST /add-story → poll GET /check-story → ready_to_publish → PATCH /update-story
 */

const BASE_URL = process.env.VIVO_API_URL || 'https://vad-serv-1.tail5fdf86.ts.net';
const API_KEY = process.env.VIVO_API_KEY || 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

// Fixed IDs — same for all stories on this deployment
const FACTORY_ID = process.env.VIVO_FACTORY_ID || 'a8df07c8-f2dd-413d-bae7-d3c7bbde73ba';
const AUDIENCE_ID = process.env.VIVO_AUDIENCE_ID || '53bb5025-c7d1-4564-9bc1-44bc93acc9a6';
const INSTANCE_ID = process.env.VIVO_INSTANCE_ID || '7eb827ac-f301-45f5-89e2-36346dddaff7';

function headers(actorId = null) {
  const h = {
    'Content-Type': 'application/json',
    'x-api-key': API_KEY,
  };
  if (actorId) h['x-actor-id'] = actorId;
  return h;
}

/**
 * Submit a story to the Vivo pipeline.
 * Returns the story object with id and initial status "new".
 */
export async function addStory({ title, storyText, summary = '', sourceUrl = null, metadata = {} }) {
  if (!API_KEY) throw new Error('VIVO_API_KEY not set');
  if (!FACTORY_ID || !AUDIENCE_ID || !INSTANCE_ID) {
    throw new Error('VIVO_FACTORY_ID, VIVO_AUDIENCE_ID, VIVO_INSTANCE_ID must be set');
  }

  const res = await fetch(`${BASE_URL}/add-story`, {
    method: 'POST',
    headers: headers('charlie'),
    body: JSON.stringify({
      factory_id: FACTORY_ID,
      audience_id: AUDIENCE_ID,
      instance_id: INSTANCE_ID,
      title,
      story_text: storyText,
      summary,
      primary_source_url: sourceUrl,
      metadata,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`/add-story failed ${res.status}: ${body}`);
  }

  return res.json();
}

/**
 * Poll /check-story until status is ready_to_publish or error.
 * Returns the full story object including assets[].
 * Throws after timeoutMs.
 */
export async function waitForStory(storyId, { intervalMs = 15000, timeoutMs = 600000 } = {}) {
  if (!API_KEY) throw new Error('VIVO_API_KEY not set');

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${BASE_URL}/check-story/${storyId}`, {
      headers: { 'x-api-key': API_KEY },
    });

    if (res.status === 404) throw new Error(`Story ${storyId} not found`);
    if (!res.ok) {
      console.warn(`  /check-story ${res.status} — retrying`);
      await sleep(intervalMs);
      continue;
    }

    const story = await res.json();
    console.log(`  Story ${storyId}: ${story.status}`);

    if (story.status === 'ready_to_publish') return story;
    if (story.status === 'error') throw new Error(`Story ${storyId} pipeline error`);

    await sleep(intervalMs);
  }

  throw new Error(`Story ${storyId} timed out after ${timeoutMs / 1000}s`);
}

/**
 * Mark a story as published after delivering it to the channel.
 * Fires the N8N webhook on Ilia's side.
 */
export async function markPublished(storyId) {
  if (!API_KEY) throw new Error('VIVO_API_KEY not set');

  const res = await fetch(`${BASE_URL}/update-story/${storyId}`, {
    method: 'PATCH',
    headers: headers('charlie'),
    body: JSON.stringify({ status: 'published' }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`/update-story failed ${res.status}: ${body}`);
  }

  return res.json(); // { ok: true, story_id, status, webhook_fired }
}

/**
 * Record feedback for a story.
 * rating: 1-5, sentiment: 'positive'|'neutral'|'negative'
 */
export async function addFeedback(storyId, { rating, sentiment, comment = '', tags = [] }) {
  if (!API_KEY) throw new Error('VIVO_API_KEY not set');

  const res = await fetch(`${BASE_URL}/add-feedback`, {
    method: 'POST',
    headers: headers('charlie'),
    body: JSON.stringify({
      story_id: storyId,
      rating,
      sentiment,
      comment,
      tags,
      feedback_context: 'post_publish',
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`/add-feedback failed ${res.status}: ${body}`);
  }

  return res.json();
}

/**
 * Full pipeline: submit story → wait → return ready story with assets.
 */
export async function submitAndWait(storyData, opts = {}) {
  const story = await addStory(storyData);
  console.log(`  Story submitted: ${story.id} (${story.story_key})`);
  return waitForStory(story.id, opts);
}

/**
 * Extract usable asset URLs from a ready story.
 * Returns { hero, video, ... } keyed by asset_slot.
 */
export function extractAssets(story) {
  const assets = {};
  for (const asset of (story.assets || [])) {
    if (asset.status === 'ready' && asset.download_url) {
      assets[asset.asset_slot] = {
        url: asset.download_url,
        type: asset.asset_type,
        mime: asset.mime_type,
        width: asset.width,
        height: asset.height,
        duration: asset.duration_seconds,
      };
    }
  }
  return assets;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

export default { addStory, waitForStory, addFeedback, markPublished, submitAndWait, extractAssets };
