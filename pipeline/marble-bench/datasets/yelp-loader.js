/**
 * Yelp Open Dataset loader.
 *
 * Source: https://business.yelp.com/data/resources/open-dataset/
 *   Requires registration + ToS acceptance. User must download manually and
 *   point YELP_DATASET_DIR at the extracted directory containing:
 *     yelp_academic_dataset_business.json
 *     yelp_academic_dataset_review.json
 *     yelp_academic_dataset_user.json
 *
 * Full dataset is ~5GB; we stream and only keep businesses in a target city
 * plus a sample of reviews for those businesses.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const REQUIRED_FILES = [
  'yelp_academic_dataset_business.json',
  'yelp_academic_dataset_review.json',
  'yelp_academic_dataset_user.json',
];

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[yelp-loader ${ts}] ${msg}`);
}

async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureYelp(datasetDir = process.env.YELP_DATASET_DIR) {
  if (!datasetDir) {
    throw new Error(
      'YELP_DATASET_DIR not set. Yelp requires manual download and acceptance of their ToS ' +
      'at https://business.yelp.com/data/resources/open-dataset/ — extract the tgz and set ' +
      'YELP_DATASET_DIR to the directory containing yelp_academic_dataset_*.json files.',
    );
  }
  const resolved = path.resolve(datasetDir);
  for (const f of REQUIRED_FILES) {
    if (!(await pathExists(path.join(resolved, f)))) {
      throw new Error(`Missing ${f} in ${resolved}. Extract the full yelp_dataset.tgz first.`);
    }
  }
  return resolved;
}

/**
 * Stream the businesses file and keep only those matching the target city.
 * Yelp cities are case-sensitive in the dataset (e.g. "Las Vegas", "Toronto").
 *
 * @param {string} businessPath
 * @param {string} targetCity
 */
export async function loadBusinesses(businessPath, targetCity) {
  const items = new Map();
  const rl = readline.createInterface({
    input: fs.createReadStream(businessPath, 'utf-8'),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (targetCity && obj.city !== targetCity) continue;
    items.set(obj.business_id, {
      id: obj.business_id,
      title: obj.name,
      story: [
        obj.name,
        (obj.categories || '').split(/,\s*/).join(' '),
        obj.attributes?.RestaurantsPriceRange2 ? `price ${obj.attributes.RestaurantsPriceRange2}` : '',
      ].filter(Boolean).join('. '),
      topics: (obj.categories || '').split(/,\s*/).filter(Boolean).slice(0, 8).map((s) => s.toLowerCase()),
      stars: obj.stars,
      reviewCount: obj.review_count,
      priceRange: obj.attributes?.RestaurantsPriceRange2 ? Number(obj.attributes.RestaurantsPriceRange2) : null,
      city: obj.city,
      source: 'yelp',
    });
  }
  return items;
}

/**
 * Stream reviews, keeping only those referencing businesses in the city set.
 *
 * @param {string} reviewPath
 * @param {Set<string>} businessIds
 * @param {number} [limit]
 */
export async function loadReviews(reviewPath, businessIds, limit = 200000) {
  const reviews = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(reviewPath, 'utf-8'),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!businessIds.has(obj.business_id)) continue;
    reviews.push({
      userId: obj.user_id,
      itemId: obj.business_id,
      rating: obj.stars,
      text: obj.text,
      timestamp: Date.parse(obj.date) || 0,
    });
    if (reviews.length >= limit) break;
  }
  return reviews;
}

export async function loadYelpCity(city = 'Las Vegas') {
  const dir = await ensureYelp();
  log(`Loading businesses in "${city}"...`);
  const businesses = await loadBusinesses(path.join(dir, 'yelp_academic_dataset_business.json'), city);
  log(`  ${businesses.size} businesses`);
  log(`Loading reviews for those businesses (first 200k matched)...`);
  const reviews = await loadReviews(
    path.join(dir, 'yelp_academic_dataset_review.json'),
    new Set(businesses.keys()),
  );
  log(`  ${reviews.length} reviews`);
  return { businesses, reviews };
}
