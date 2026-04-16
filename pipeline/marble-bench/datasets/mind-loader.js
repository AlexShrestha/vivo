/**
 * MIND (Microsoft News Dataset) loader.
 *
 * Source: https://msnews.github.io/
 * Paper:  https://aclanthology.org/2020.acl-main.331/
 *
 * The original MIND Azure blob URLs have been access-restricted since 2024.
 * We use the HuggingFace mirror (mteb/mind_small), which rearranges the data
 * into per-impression triplets:
 *
 *   id       : int64         — row identifier
 *   query    : string[]      — user's click history (news titles)
 *   positive : string[]      — titles the user clicked in THIS impression
 *   negative : string[]      — titles the user did NOT click in THIS impression
 *
 * We derive news metadata (id, title, story) from the unique set of titles
 * observed across rows, and a popularity index from the positive-title counts.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parquetRead, parquetMetadata } from 'hyparquet';
import { tokenize } from '../harness/baselines.js';

const MIND_HF_URLS = {
  train: 'https://huggingface.co/datasets/mteb/mind_small/resolve/refs%2Fconvert%2Fparquet/default/train/0000.parquet',
  test: 'https://huggingface.co/datasets/mteb/mind_small/resolve/refs%2Fconvert%2Fparquet/default/test/0000.parquet',
};

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data', 'mind-small');

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[mind-loader ${ts}] ${msg}`);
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
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
  }
  const total = Number(resp.headers.get('content-length')) || 0;
  let seen = 0;
  const out = fs.createWriteStream(dest);
  const reader = resp.body.getReader();
  let lastLog = Date.now();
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
  await new Promise((resolve, reject) => {
    out.end((err) => (err ? reject(err) : resolve()));
  });
  log(`  Saved ${(seen / 1048576).toFixed(1)}MB to ${dest}`);
}

/**
 * Ensure MIND-small parquet files are on disk.
 * @param {string} [dataDir]
 * @param {{force?: boolean, splits?: Array<'train'|'test'>}} [opts]
 */
export async function ensureMindSmall(
  dataDir = DEFAULT_DATA_DIR,
  { force = false, splits = ['train', 'test'] } = {},
) {
  await fsp.mkdir(dataDir, { recursive: true });
  const paths = {};
  for (const split of splits) {
    const dest = path.join(dataDir, `${split}.parquet`);
    if (!force && (await pathExists(dest))) {
      log(`${split} already present at ${dest}, skipping download`);
    } else {
      await downloadTo(MIND_HF_URLS[split], dest);
    }
    paths[split] = dest;
  }
  return paths;
}

/**
 * Stable short id from a title string.
 * @param {string} title
 */
export function titleToId(title) {
  return 'n' + createHash('sha1').update(title).digest('hex').slice(0, 14);
}

/**
 * Convert a raw triplet row into harness-friendly structures.
 * Titles are deduped → news Map; impression becomes { candidates, labels }.
 *
 * @param {{id: number|bigint, query: string[], positive: string[], negative: string[]}} row
 * @param {Map<string, {id: string, title: string, story: string, categories: string[], topics: string[], source: string}>} newsIndex
 * @returns {{
 *   impressionId: string,
 *   userId: string,
 *   history: Array<{id: string, title: string}>,
 *   impressions: Array<{newsId: string, clicked: number}>,
 * }}
 */
function rowToBehavior(row, newsIndex) {
  const ensureNews = (title) => {
    const id = titleToId(title);
    if (!newsIndex.has(id)) {
      // HF triplet form doesn't ship categories, so we derive "topics" from
      // title keywords (top 5 content tokens by simple frequency). This gives
      // Marble's scorer something to build entity affinities against. It's a
      // weaker proxy than real category labels but is deterministic and
      // keeps all candidates on equal footing.
      const tokens = tokenize(title);
      const topics = tokens.slice(0, 5);
      newsIndex.set(id, {
        id,
        title,
        story: title,
        categories: [],
        topics,
        source: 'mind',
      });
    }
    return id;
  };

  const history = (row.query || []).map((t) => {
    const id = ensureNews(t);
    return { id, title: t };
  });

  const impressions = [];
  for (const t of row.positive || []) {
    impressions.push({ newsId: ensureNews(t), clicked: 1 });
  }
  for (const t of row.negative || []) {
    impressions.push({ newsId: ensureNews(t), clicked: 0 });
  }

  return {
    impressionId: String(row.id),
    userId: `u${row.id}`, // synthetic — HF format doesn't expose stable user IDs
    timestamp: 0,
    history,
    impressions,
  };
}

/**
 * Read the full parquet into memory and produce { news, behaviors, popularity }.
 *
 * For MIND-small this is ~100K rows totaling ~100-200MB in memory. Tolerable.
 *
 * @param {string} parquetPath
 * @returns {Promise<{
 *   news: Map<string, Object>,
 *   behaviors: Array,
 *   popularity: Map<string, number>,
 * }>}
 */
export async function loadMindParquet(parquetPath) {
  const file = (await fsp.readFile(parquetPath)).buffer;
  const meta = parquetMetadata(file);
  log(`Reading ${path.basename(parquetPath)} (${Number(meta.num_rows)} rows, ${meta.row_groups.length} row groups)`);

  const news = new Map();
  const behaviors = [];
  const popularity = new Map();

  await parquetRead({
    file,
    onComplete: (rows) => {
      for (const [id, query, positive, negative] of rows) {
        const behavior = rowToBehavior({ id, query, positive, negative }, news);
        behaviors.push(behavior);
        for (const imp of behavior.impressions) {
          if (imp.clicked > 0) {
            popularity.set(imp.newsId, (popularity.get(imp.newsId) || 0) + 1);
          }
        }
      }
    },
  });

  log(`  ${behaviors.length} impressions, ${news.size} unique articles, ${popularity.size} distinct clicked items`);
  return { news, behaviors, popularity };
}

/**
 * Back-compat helper: returns just the test split's data.
 */
export async function loadMindSplit(splitPath) {
  return loadMindParquet(splitPath);
}

// Allow `node datasets/mind-loader.js` to trigger download + print stats.
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  ensureMindSmall()
    .then(async (paths) => {
      for (const [split, p] of Object.entries(paths)) {
        const { news, behaviors, popularity } = await loadMindParquet(p);
        log(`${split}: ${behaviors.length} impressions, ${news.size} articles, ${popularity.size} popular`);
      }
    })
    .catch((err) => {
      console.error('mind-loader failed:', err);
      process.exit(1);
    });
}
