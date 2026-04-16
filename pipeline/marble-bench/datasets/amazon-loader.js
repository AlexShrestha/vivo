/**
 * Amazon Reviews 2023 loader (McAuley Lab, UCSD).
 *
 * Source: https://huggingface.co/datasets/McAuley-Lab/Amazon-Reviews-2023
 * (The pre-2023 Azure-hosted URLs from the validation guide are 404 as of 2024.)
 *
 * We use two HF-hosted files per category:
 *   benchmark/5core/rating_only/<Category>.csv   — [userId, asin, rating, timestamp]
 *   raw/meta_categories/meta_<Category>.jsonl    — item metadata
 *
 * Category file sizes vary massively (Gift_Cards = 1MB, Electronics = 897MB).
 * We default to small categories so cold runs are fast; override with
 * AMAZON_CATEGORIES env var for larger ones.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const HF_BASE = 'https://huggingface.co/datasets/McAuley-Lab/Amazon-Reviews-2023/resolve/main';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data', 'amazon');

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[amazon-loader ${ts}] ${msg}`);
}

async function pathExists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function downloadTo(url, dest) {
  log(`Downloading ${url}`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  const total = Number(resp.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  const reader = resp.body.getReader();
  let seen = 0, lastLog = Date.now();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.length;
    out.write(value);
    if (Date.now() - lastLog > 2000) {
      const pct = total ? ((seen / total) * 100).toFixed(1) : '?';
      log(`  ${(seen / 1048576).toFixed(1)}MB / ${total ? (total / 1048576).toFixed(1) + 'MB' : '?'} (${pct}%)`);
      lastLog = Date.now();
    }
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  log(`  Saved ${(seen / 1048576).toFixed(1)}MB to ${path.basename(dest)}`);
}

/**
 * Ensure both rating CSV and (optionally) meta JSONL are on disk.
 * @param {string} category
 * @param {string} [dataDir]
 * @param {{withMeta?: boolean}} [opts]
 */
export async function ensureAmazonCategory(category, dataDir = DEFAULT_DATA_DIR, { withMeta = true } = {}) {
  await fsp.mkdir(dataDir, { recursive: true });
  const ratingsPath = path.join(dataDir, `${category}.csv`);
  const metaPath = path.join(dataDir, `meta_${category}.jsonl`);
  if (!(await pathExists(ratingsPath))) {
    await downloadTo(`${HF_BASE}/benchmark/5core/rating_only/${category}.csv`, ratingsPath);
  } else {
    log(`${category} ratings already present`);
  }
  if (withMeta && !(await pathExists(metaPath))) {
    try {
      await downloadTo(`${HF_BASE}/raw/meta_categories/meta_${category}.jsonl`, metaPath);
    } catch (err) {
      log(`  ⚠ meta download failed (${err.message}); continuing without titles`);
    }
  } else if (withMeta) {
    log(`${category} meta already present`);
  }
  return { ratingsPath, metaPath: (await pathExists(metaPath)) ? metaPath : null };
}

/**
 * Parse the rating-only CSV.
 * Header: user_id,parent_asin,rating,timestamp
 *
 * @param {string} csvPath
 * @param {number} [sampleLimit]
 */
export async function loadAmazonRatings(csvPath, sampleLimit = Infinity) {
  const ratings = [];
  const rl = readline.createInterface({ input: fs.createReadStream(csvPath, 'utf-8'), crlfDelay: Infinity });
  let header = true;
  for await (const line of rl) {
    if (header) { header = false; continue; }
    if (!line) continue;
    const parts = line.split(',');
    if (parts.length < 4) continue;
    ratings.push({
      userId: parts[0],
      itemId: parts[1],
      rating: Number(parts[2]),
      timestamp: Number(parts[3]) || 0,
    });
    if (ratings.length >= sampleLimit) break;
  }
  return ratings;
}

/**
 * Parse meta JSONL into a Map keyed by parent_asin.
 * Fields used: parent_asin, title, categories, description, main_category.
 *
 * @param {string|null} metaPath
 */
export async function loadAmazonMeta(metaPath) {
  const items = new Map();
  if (!metaPath) return items;
  const rl = readline.createInterface({ input: fs.createReadStream(metaPath, 'utf-8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const id = obj.parent_asin;
    if (!id || items.has(id)) continue;
    const title = obj.title || '';
    const desc = Array.isArray(obj.description) ? obj.description.join(' ').slice(0, 300) : (obj.description || '');
    const cats = Array.isArray(obj.categories) ? obj.categories : [];
    items.set(id, {
      id,
      title,
      story: [title, desc].filter(Boolean).join('. ').slice(0, 400),
      topics: cats.slice(0, 5).map((c) => (c || '').toLowerCase()),
      categories: cats,
      mainCategory: obj.main_category || null,
      price: obj.price ?? null,
      source: 'amazon',
    });
  }
  return items;
}

/**
 * @param {Array} ratings
 * @param {Map} metaItems
 */
export function indexAmazon(ratings, metaItems) {
  const byUser = new Map();
  const items = new Map(metaItems);
  // Fill in any item from ratings that has no meta
  for (const r of ratings) {
    if (!items.has(r.itemId)) {
      items.set(r.itemId, {
        id: r.itemId,
        title: r.itemId,
        story: r.itemId,
        topics: [],
        categories: [],
        source: 'amazon',
      });
    }
    if (!byUser.has(r.userId)) byUser.set(r.userId, []);
    byUser.get(r.userId).push(r);
  }
  for (const list of byUser.values()) list.sort((a, b) => a.timestamp - b.timestamp);
  const popularity = new Map();
  for (const r of ratings) popularity.set(r.itemId, (popularity.get(r.itemId) || 0) + 1);
  return { byUser, items, popularity };
}

export async function loadAmazonCategory(category, { sampleLimit = 150_000, withMeta = true } = {}) {
  const { ratingsPath, metaPath } = await ensureAmazonCategory(category, undefined, { withMeta });
  const ratings = await loadAmazonRatings(ratingsPath, sampleLimit);
  log(`  ${ratings.length} ratings loaded for ${category}`);
  const metaItems = await loadAmazonMeta(metaPath);
  log(`  ${metaItems.size} items with metadata`);
  return indexAmazon(ratings, metaItems);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const cat = process.argv[2] || 'Gift_Cards';
  loadAmazonCategory(cat, { sampleLimit: 20000 })
    .then(({ byUser, items, popularity }) => {
      log(`${cat}: ${byUser.size} users, ${items.size} items, ${popularity.size} popular`);
    })
    .catch((err) => { console.error(err); process.exit(1); });
}
