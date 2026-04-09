/**
 * Product Hunt Source Adapter
 * Fetches daily top product launches from Product Hunt
 */

import Parser from 'rss-parser';
import { adapterHealth } from '../../core/adapter-health.js';

class ProductHuntSource {
    constructor(config = {}) {
        this.config = {
            feedUrl: 'https://www.producthunt.com/feed',
            timeout: 15000,
            maxItems: 5, // Top 5 daily launches
            retry: {
                maxRetries: 3,
                baseDelay: 1000,
                maxDelay: 10000
            },
            ...config
        };

        this.parser = new Parser({
            timeout: this.config.timeout,
            customFields: {
                item: [
                    ['media:content', 'mediaContent'],
                    ['content:encoded', 'contentEncoded'],
                    ['description', 'description'],
                    ['votes', 'votes']
                ]
            }
        });

        // Register with health monitor
        adapterHealth.registerAdapter('producthunt-source', this, {
            maxErrorRate: 0.3,
            rateLimitReset: 3600000
        });

        this.adapterName = 'producthunt-source';
    }

    async fetch(options = {}) {
        const { maxItems = this.config.maxItems, feedUrl = this.config.feedUrl } = options;

        try {
            const result = await adapterHealth.executeWithRetry(
                this.adapterName,
                this.parseFeed,
                feedUrl
            );

            if (!result || !result.items) {
                throw new Error('Invalid Product Hunt feed structure');
            }

            const items = result.items.slice(0, maxItems).map(item =>
                this.normalizeItem(item, result.title)
            ).filter(item => item.title && item.title !== 'Untitled');

            return {
                source: 'producthunt',
                totalLaunches: items.length,
                items,
                fetchedAt: new Date(),
                freshnessIndicators: this.getFreshnessIndicators(items)
            };

        } catch (error) {
            return {
                source: 'producthunt',
                error: error.message,
                fetchedAt: new Date(),
                freshnessIndicators: { status: 'error', reason: 'fetch_failed' }
            };
        }
    }

    normalizeItem(item, sourceName) {
        // Extract voting/upvotes info from description or custom fields
        let upvotes = 0;
        let category = 'Product';

        // Try to extract voting info from description
        if (item.contentEncoded) {
            const upvoteMatch = item.contentEncoded.match(/(\d+)\s*(?:votes|upvotes|👍)/i);
            if (upvoteMatch) {
                upvotes = parseInt(upvoteMatch[1], 10);
            }
        }

        // Try to extract category from description or use tags
        if (item.categories && item.categories.length > 0) {
            category = item.categories[0];
        } else if (item.contentEncoded) {
            const categoryMatch = item.contentEncoded.match(/Category:\s*([^<\n]+)/i);
            if (categoryMatch) {
                category = categoryMatch[1].trim();
            }
        }

        return {
            id: item.guid || item.link || item.title,
            title: item.title || 'Untitled Product',
            description: item.contentSnippet || item.summary || '',
            content: item.contentEncoded || item.content || item.summary || '',
            link: item.link,
            publishedAt: item.pubDate || item.isoDate ? new Date(item.pubDate || item.isoDate) : new Date(),
            author: item.creator || 'Product Hunt',
            source: {
                name: sourceName || 'Product Hunt',
                url: 'https://www.producthunt.com',
                type: 'producthunt'
            },
            categories: [category],
            metadata: {
                upvotes: upvotes,
                category: category,
                tagline: this.extractTagline(item),
                productUrl: item.link
            }
        };
    }

    extractTagline(item) {
        // Try to extract tagline from description
        if (item.contentSnippet) {
            const lines = item.contentSnippet.split('\n');
            return lines.length > 1 ? lines[1].trim() : lines[0].trim();
        }
        return '';
    }

    async parseFeed(feedUrl) {
        if (!feedUrl || typeof feedUrl !== 'string') {
            throw new Error('Invalid feed URL');
        }

        try {
            new URL(feedUrl);
        } catch (e) {
            throw new Error(`Invalid URL format: ${feedUrl}`);
        }

        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Feed fetch timeout: ${feedUrl}`)), this.config.timeout)
        );

        const parsePromise = this.parser.parseURL(feedUrl);

        return Promise.race([parsePromise, timeoutPromise]);
    }

    async getDailyTopLaunches(maxItems = 5) {
        return this.fetch({ maxItems });
    }

    // Health check method
    async healthCheck() {
        try {
            const result = await this.parseFeed(this.config.feedUrl);
            if (!result || !result.items || result.items.length === 0) {
                throw new Error('Health check failed: No items in feed');
            }
            return { status: 'healthy', itemCount: result.items.length };
        } catch (error) {
            throw new Error(`Health check failed: ${error.message}`);
        }
    }

    // Get health status from monitor
    async getHealthStatus() {
        return await adapterHealth.checkAdapterHealth(this.adapterName);
    }

    // Get freshness indicators
    getFreshnessIndicators(items) {
        const now = Date.now();
        const oneHour = 60 * 60 * 1000;
        const sixHours = 6 * oneHour;
        const oneDay = 24 * oneHour;

        const freshness = {
            status: 'fresh',
            staleCount: 0,
            veryStaleCount: 0,
            distribution: { fresh: 0, stale: 0, veryStale: 0 },
            oldestItem: null,
            newestItem: null
        };

        if (!items || items.length === 0) {
            return { ...freshness, status: 'no_data' };
        }

        let oldestAge = 0;
        let newestAge = Infinity;

        items.forEach(item => {
            const age = now - new Date(item.publishedAt).getTime();

            if (age > oldestAge) {
                oldestAge = age;
                freshness.oldestItem = {
                    title: item.title,
                    age: Math.round(age / oneHour),
                    publishedAt: item.publishedAt
                };
            }

            if (age < newestAge) {
                newestAge = age;
                freshness.newestItem = {
                    title: item.title,
                    age: Math.round(age / 60000),
                    publishedAt: item.publishedAt
                };
            }

            if (age > oneDay) {
                freshness.veryStaleCount++;
                freshness.distribution.veryStale++;
            } else if (age > sixHours) {
                freshness.staleCount++;
                freshness.distribution.stale++;
            } else {
                freshness.distribution.fresh++;
            }
        });

        const stalePercentage = (freshness.staleCount + freshness.veryStaleCount) / items.length;

        if (freshness.veryStaleCount > items.length * 0.4) {
            freshness.status = 'very_stale';
        } else if (stalePercentage > 0.6) {
            freshness.status = 'mostly_stale';
        } else if (stalePercentage > 0.2) {
            freshness.status = 'partially_stale';
        }

        return freshness;
    }

    // Get data freshness info
    getDataFreshness() {
        return adapterHealth.getDataFreshness(this.adapterName);
    }
}

export default ProductHuntSource;
