/**
 * RSS Feed Source Adapter
 * Fetches and parses RSS/Atom feeds
 */

import Parser from 'rss-parser';
import { adapterHealth } from '../../core/adapter-health.js';

class RSSSource {
    constructor(config = {}) {
        this.config = {
            timeout: 10000,
            maxItems: 50,
            defaultFeeds: [
                'https://feeds.feedburner.com/TechCrunch',
                'https://rss.cnn.com/rss/edition.rss',
                'https://www.wired.com/feed/rss'
            ],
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
                    ['content:encoded', 'contentEncoded']
                ]
            }
        });

        // Register with health monitor
        adapterHealth.registerAdapter('rss-source', this, {
            maxErrorRate: 0.3, // Allow up to 30% error rate before marking degraded
            rateLimitReset: 3600000 // 1 hour
        });

        this.adapterName = 'rss-source';
    }

    async fetch(options = {}) {
        const { feeds = this.config.defaultFeeds, maxItems = this.config.maxItems } = options;
        const results = [];
        const concurrency = options.concurrency || 3; // Process feeds in batches

        // Process feeds in chunks to avoid overwhelming servers
        const feedChunks = this.chunkArray(feeds, concurrency);

        for (const chunk of feedChunks) {
            const chunkPromises = chunk.map(feedUrl => this.fetchSingleFeed(feedUrl, maxItems));
            const chunkResults = await Promise.allSettled(chunkPromises);

            for (let i = 0; i < chunkResults.length; i++) {
                const result = chunkResults[i];
                const feedUrl = chunk[i];

                if (result.status === 'fulfilled') {
                    results.push(result.value);
                } else {
                    console.error(`RSS feed failed: ${feedUrl}`, result.reason);
                    results.push({
                        feedUrl,
                        error: result.reason.message || 'Unknown error',
                        fetchedAt: new Date()
                    });
                }
            }
        }

        const allItems = results
            .filter(r => !r.error && r.items)
            .flatMap(r => r.items);

        return {
            source: 'rss',
            totalFeeds: feeds.length,
            successCount: results.filter(r => !r.error).length,
            results,
            fetchedAt: new Date(),
            freshnessIndicators: this.getFreshnessIndicators(allItems)
        };
    }

    async fetchSingleFeed(feedUrl, maxItems) {
        try {
            const feed = await adapterHealth.executeWithRetry(
                this.adapterName,
                this.parseFeed,
                feedUrl
            );

            if (!feed || !feed.items) {
                throw new Error(`Invalid feed structure from ${feedUrl}`);
            }

            const items = feed.items.slice(0, maxItems).map(item => ({
                id: item.guid || item.link || item.title,
                title: item.title || 'Untitled',
                description: item.contentSnippet || item.content || item.summary || '',
                content: item.contentEncoded || item.content || item.summary || '',
                link: item.link,
                publishedAt: item.pubDate || item.isoDate ? new Date(item.pubDate || item.isoDate) : new Date(),
                author: item.creator || item.author || feed.title || 'Unknown',
                source: {
                    name: feed.title || feedUrl,
                    url: feedUrl,
                    type: 'rss'
                },
                categories: item.categories || [],
                mediaContent: item.mediaContent
            })).filter(item => item.title && item.title !== 'Untitled'); // Filter out invalid items

            return {
                feedUrl,
                feedTitle: feed.title,
                feedDescription: feed.description,
                items: items,
                lastBuildDate: feed.lastBuildDate,
                fetchedAt: new Date(),
                freshnessIndicators: this.getFreshnessIndicators(items)
            };

        } catch (error) {
            // Let the health monitor handle the error
            throw error;
        }
    }

    async parseFeed(feedUrl) {
        // Validate URL
        if (!feedUrl || typeof feedUrl !== 'string') {
            throw new Error('Invalid feed URL');
        }

        try {
            new URL(feedUrl); // Validate URL format
        } catch (e) {
            throw new Error(`Invalid URL format: ${feedUrl}`);
        }

        // Parse with timeout
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Feed fetch timeout: ${feedUrl}`)), this.config.timeout)
        );

        const parsePromise = this.parser.parseURL(feedUrl);

        return Promise.race([parsePromise, timeoutPromise]);
    }

    chunkArray(array, chunkSize) {
        const chunks = [];
        for (let i = 0; i < array.length; i += chunkSize) {
            chunks.push(array.slice(i, i + chunkSize));
        }
        return chunks;
    }

    async fetchSingle(feedUrl, maxItems = this.config.maxItems) {
        return this.fetch({ feeds: [feedUrl], maxItems });
    }

    // Health check method for the health monitor
    async healthCheck() {
        // Use a reliable feed for health checking
        const testFeed = 'https://rss.cnn.com/rss/edition.rss';

        try {
            const result = await this.parseFeed(testFeed);
            if (!result || !result.items) {
                throw new Error('Health check failed: Invalid feed structure');
            }
            return { status: 'healthy', itemCount: result.items.length };
        } catch (error) {
            throw new Error(`Health check failed: ${error.message}`);
        }
    }

    // Get popular RSS feeds by category
    getPopularFeeds(category = 'tech') {
        const feeds = {
            tech: [
                'https://feeds.feedburner.com/TechCrunch',
                'https://www.wired.com/feed/rss',
                'https://techcrunch.com/feed/',
                'https://www.theverge.com/rss/index.xml'
            ],
            news: [
                'https://rss.cnn.com/rss/edition.rss',
                'https://feeds.bbci.co.uk/news/rss.xml',
                'https://www.npr.org/rss/rss.php?id=1001'
            ],
            business: [
                'https://feeds.bloomberg.com/markets/news.rss',
                'https://www.wsj.com/xml/rss/3_7085.xml'
            ]
        };
        return feeds[category] || feeds.tech;
    }

    // Get health status from monitor
    async getHealthStatus() {
        return await adapterHealth.checkAdapterHealth(this.adapterName);
    }

    // Get freshness indicators for RSS items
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
                    age: Math.round(age / 60000), // minutes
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

        // Determine overall freshness status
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

    // Get data freshness info from health monitor
    getDataFreshness() {
        return adapterHealth.getDataFreshness(this.adapterName);
    }
}

export default RSSSource;