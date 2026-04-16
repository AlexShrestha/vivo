/**
 * MovieLens 100K loader.
 *
 * Source: https://grouplens.org/datasets/movielens/100k/
 * Download: https://files.grouplens.org/datasets/movielens/ml-100k.zip
 *   943 users, 1,682 items, 100,000 ratings (1–5).
 *
 * We treat items generically (no movie-framing) — they're just "items with
 * genres and metadata". Genres serve as categorical topics.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const ML_URL = 'https://files.grouplens.org/datasets/movielens/ml-100k.zip';
const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data', 'movielens-100k');

const GENRES = [
  'unknown', 'Action', 'Adventure', 'Animation', 'Children', 'Comedy',
  'Crime', 'Documentary', 'Drama', 'Fantasy', 'Film-Noir', 'Horror',
  'Musical', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War', 'Western',
];

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[movielens-loader ${ts}] ${msg}`);
}

async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function downloadTo(url, dest) {
  log(`Downloading ${url}`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  await fsp.writeFile(dest, buf);
  log(`  Saved ${(buf.length / 1048576).toFixed(2)}MB to ${dest}`);
}

function unzip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const child = spawn('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`unzip exited ${code}`))));
  });
}

export async function ensureMovieLens(dataDir = DEFAULT_DATA_DIR) {
  await fsp.mkdir(dataDir, { recursive: true });
  const extracted = path.join(dataDir, 'ml-100k');
  if (await pathExists(path.join(extracted, 'u.data'))) {
    log('ml-100k already present');
    return extracted;
  }
  const zipPath = path.join(dataDir, 'ml-100k.zip');
  if (!(await pathExists(zipPath))) {
    await downloadTo(ML_URL, zipPath);
  }
  await unzip(zipPath, dataDir);
  return extracted;
}

/**
 * Parse u.item: `id | title | release_date | ... | 19 genre flags`.
 * Pipe-separated, Latin-1 encoded (has accented characters).
 *
 * @param {string} itemsPath
 */
export async function loadItems(itemsPath) {
  const buf = await fsp.readFile(itemsPath);
  // u.item is ISO-8859-1
  const text = buf.toString('latin1');
  const items = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 24) continue;
    const [idStr, title, releaseDate] = parts;
    const genreFlags = parts.slice(5, 24).map(Number);
    const genres = GENRES.filter((_, i) => genreFlags[i] === 1);
    const id = `m${idStr}`;
    items.set(id, {
      id,
      title,
      story: `${title}. Genres: ${genres.join(', ') || 'unspecified'}.`,
      topics: genres,
      categories: genres,
      releaseDate,
      timestamp: Date.parse(releaseDate) || 0,
      source: 'movielens',
    });
  }
  return items;
}

/**
 * Parse u.data: `user_id \t item_id \t rating \t timestamp`.
 * @param {string} dataPath
 * @returns {Promise<Array<{userId: string, itemId: string, rating: number, timestamp: number}>>}
 */
export async function loadRatings(dataPath) {
  const ratings = [];
  const rl = readline.createInterface({ input: fs.createReadStream(dataPath, 'utf-8') });
  for await (const line of rl) {
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    ratings.push({
      userId: `u${parts[0]}`,
      itemId: `m${parts[1]}`,
      rating: Number(parts[2]),
      timestamp: Number(parts[3]) * 1000, // seconds → ms
    });
  }
  return ratings;
}

/**
 * Group ratings by user and sort each user's ratings by timestamp (ascending).
 * @param {Array} ratings
 */
export function groupByUser(ratings) {
  const byUser = new Map();
  for (const r of ratings) {
    if (!byUser.has(r.userId)) byUser.set(r.userId, []);
    byUser.get(r.userId).push(r);
  }
  for (const list of byUser.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byUser;
}

/**
 * Popularity index: how many users have rated each item (any rating).
 * @param {Array<{itemId: string}>} ratings
 */
export function buildPopularity(ratings) {
  const counts = new Map();
  for (const r of ratings) {
    counts.set(r.itemId, (counts.get(r.itemId) || 0) + 1);
  }
  return counts;
}

/**
 * Convenience bundle.
 */
export async function loadMovieLens() {
  const dir = await ensureMovieLens();
  const items = await loadItems(path.join(dir, 'u.item'));
  const ratings = await loadRatings(path.join(dir, 'u.data'));
  const byUser = groupByUser(ratings);
  const popularity = buildPopularity(ratings);
  return { items, ratings, byUser, popularity };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  loadMovieLens()
    .then(({ items, ratings, byUser, popularity }) => {
      log(`${items.size} items, ${ratings.length} ratings, ${byUser.size} users, ${popularity.size} popular items`);
    })
    .catch((err) => {
      console.error('movielens-loader failed:', err);
      process.exit(1);
    });
}
