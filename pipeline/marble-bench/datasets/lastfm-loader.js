/**
 * Last.fm 1K users loader.
 *
 * Source: http://ocelma.net/MusicRecommendationDataset/lastfm-1K.html
 *   19M listening events, 1,000 users, Sep 2005 – May 2009.
 *
 * The original ocelma.net / MTG UPF hosts are 403/404 in 2026. We use a
 * community mirror on GitHub (eifuentes/lastfm-dataset-1K v1.0 release):
 *   lastfm-dataset-50.snappy.parquet       — 24MB,  50-user subset
 *   lastfm-dataset-1k.snappy.parquet       — 877MB, full 1K users
 *
 * The 50-user subset is the default — it's more than enough to measure
 * temporal drift, and a 24MB download vs 877MB keeps iteration fast. Set
 * LASTFM_FULL=1 to pull the full 1K.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parquetRead, parquetMetadata } from 'hyparquet';
import { compressors as parquetCompressors } from 'hyparquet-compressors';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data', 'lastfm-1k');

const SOURCES = {
  full: 'https://github.com/eifuentes/lastfm-dataset-1K/releases/download/v1.0/lastfm-dataset-1k.snappy.parquet',
  small: 'https://github.com/eifuentes/lastfm-dataset-1K/releases/download/v1.0/lastfm-dataset-50.snappy.parquet',
};

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[lastfm-loader ${ts}] ${msg}`);
}

async function pathExists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function downloadTo(url, dest) {
  log(`Downloading ${url}`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const resp = await fetch(url, { redirect: 'follow' });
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

export async function ensureLastfm(dataDir = DEFAULT_DATA_DIR, { full = process.env.LASTFM_FULL === '1' } = {}) {
  await fsp.mkdir(dataDir, { recursive: true });
  const url = full ? SOURCES.full : SOURCES.small;
  const dest = path.join(dataDir, full ? 'lastfm-1k.parquet' : 'lastfm-50.parquet');
  if (await pathExists(dest)) {
    log(`${path.basename(dest)} already present`);
  } else {
    await downloadTo(url, dest);
  }
  return dest;
}

/**
 * Parse the snappy-compressed parquet and aggregate per-user per-year
 * artist play counts.
 *
 * Expected columns (per eifuentes/lastfm-dataset-1K release README):
 *   user_id, timestamp (ISO string), artist_mbid, artist_name,
 *   track_mbid, track_name
 *
 * Returns:
 *   byUser: Map<userId, Map<year, Map<artistKey, count>>>
 *   artistNames: Map<artistKey, displayName>
 *
 * @param {string} parquetPath
 * @param {{userCap?: number}} [opts]
 */
export async function loadLastfmParquet(parquetPath, { userCap = Infinity } = {}) {
  const file = (await fsp.readFile(parquetPath)).buffer;
  const meta = parquetMetadata(file);
  log(`Reading ${path.basename(parquetPath)} (${Number(meta.num_rows)} rows, ${meta.row_groups.length} row groups)`);

  const byUser = new Map();
  const artistNames = new Map();

  // Column order in the release is stable; probe first row to find indices.
  let columnOrder = null;

  await parquetRead({
    file,
    compressors: parquetCompressors,
    onComplete: (rows) => {
      if (!columnOrder && rows.length > 0 && !Array.isArray(rows[0])) {
        columnOrder = Object.keys(rows[0]);
      }
      for (const row of rows) {
        // eifuentes parquet columns: user_id, timestamp, artist_id,
        // artist_name, track_id, track_name. Timestamps are ISO strings.
        const obj = Array.isArray(row)
          ? {
              user_id: row[0],
              timestamp: row[1],
              artist_id: row[2],
              artist_name: row[3],
              track_id: row[4],
              track_name: row[5],
            }
          : row;
        const userId = obj.user_id;
        if (!userId) continue;
        if (!byUser.has(userId)) {
          if (byUser.size >= userCap) continue;
          byUser.set(userId, new Map());
        }
        // Timestamps in the eifuentes parquet are JS Date.toString() format
        // like "Fri May 04 2006 19:08:57 GMT+0200". Parse with Date() and
        // extract the year.
        const tsRaw = obj.timestamp;
        let year = '';
        if (tsRaw instanceof Date) {
          year = String(tsRaw.getUTCFullYear());
        } else if (typeof tsRaw === 'string') {
          if (/^\d{4}-\d{2}-\d{2}/.test(tsRaw)) {
            year = tsRaw.slice(0, 4);
          } else {
            const d = new Date(tsRaw);
            if (!Number.isNaN(d.getTime())) year = String(d.getUTCFullYear());
          }
        } else if (typeof tsRaw === 'number' || typeof tsRaw === 'bigint') {
          const ms = Number(tsRaw) * (Number(tsRaw) < 1e12 ? 1000 : 1);
          const d = new Date(ms);
          if (!Number.isNaN(d.getTime())) year = String(d.getUTCFullYear());
        }
        if (!year) continue;
        const artistKey = (obj.artist_id && String(obj.artist_id).trim()) || (obj.artist_name || '').toLowerCase();
        if (!artistKey) continue;
        const yearMap = byUser.get(userId);
        if (!yearMap.has(year)) yearMap.set(year, new Map());
        const counts = yearMap.get(year);
        counts.set(artistKey, (counts.get(artistKey) || 0) + 1);
        if (!artistNames.has(artistKey)) {
          artistNames.set(artistKey, obj.artist_name || artistKey);
        }
      }
    },
  });

  log(`  ${byUser.size} users, ${artistNames.size} unique artists indexed`);
  return { byUser, artistNames };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  ensureLastfm()
    .then((p) => loadLastfmParquet(p, { userCap: 10 }))
    .then(({ byUser, artistNames }) => log(`Sampled ${byUser.size} users, ${artistNames.size} artists`))
    .catch((err) => { console.error(err); process.exit(1); });
}
