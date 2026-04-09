/**
 * Indie Hackers / Startup Community Source Adapter
 * Fetches solo builder culture stories - milestones, launches, revenue updates
 * Sources: Indie Hackers RSS, lobste.rs, dev.to trending
 */

import Parser from 'rss-parser';
import { adapterHealth } from '../../core/adapter-health.js';

class IndieHackersSource {
    constructor(config = {}) {
        this.config = {
            timeout: 15000,
            maxItems: 10, // Top 10 stories per source
            feeds: [
                'https://hackernoon.com/feed',
                'https://lobste.rs/rss',
                'https://dev.to/api/articles?tag=buildinpublic&per_page=10'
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
                    ['content:encoded', 'contentEncoded'],
                    ['description', 'description'],
                    ['author', 'author'],
                    ['creator', 'creator']
                ]
            }
        });

        // Register with health monitor
        adapterHealth.registerAdapter('indie-hackers-source', this, {
            maxErrorRate: 0.3,
            rateLimitReset: 3600000
        });

        this.adapterName = 'indie-hackers-source';
    }

    async fetch(options = {}) {
        const { maxItems = this.config.maxItems, feeds = this.config.feeds } = options;
        const results = [];

        try {
            // Fetch from each source in parallel
            for (const feedUrl of feeds) {
                try {
                    const result = await this.fetchFromSource(feedUrl, maxItems);
                    if (result && result.items && result.items.length > 0) {
                        results.push(result);
                    }
                } catch (error) {
                    console.error(`Failed to fetch from ${feedUrl}:`, error.message);
                    results.push({
                        feedUrl,
                        error: error.message,
                        items: [],
                        fetchedAt: new Date()
                    });
                }
            }

            // Combine all items and sort by relevance/date
            const allItems = results
                .filter(r => r.items && r.items.length > 0)
                .flatMap(r => r.items)
                .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))
                .slice(0, maxItems);

            return {
                source: 'indie_hackers',
                totalItems: allItems.length,
                items: allItems,
                fetchedAt: new Date(),
                freshnessIndicators: this.getFreshnessIndicators(allItems),
                successCount: results.filter(r => !r.error).length
            };

        } catch (error) {
            return {
                source: 'indie_hackers',
                error: error.message,
                fetchedAt: new Date(),
                freshnessIndicators: { status: 'error', reason: 'fetch_failed' }
            };
        }
    }

    async fetchFromSource(feedUrl, maxItems) {
        // Handle dev.to API separately
        if (feedUrl.includes('dev.to/api')) {
            return await this.fetchDevToAPI(maxItems);
        }

        // Handle RSS feeds
        const feed = await adapterHealth.executeWithRetry(
            this.adapterName,
            this.parseFeed.bind(this),
            feedUrl
        );

        if (!feed || !feed.items) {
            throw new Error(`Invalid feed structure from ${feedUrl}`);
        }

        const items = feed.items.slice(0, maxItems).map(item =>
            this.normalizeItem(item, feed.title || 'Indie Community')
        ).filter(item => item.title && item.title !== 'Untitled');

        return {
            feedUrl,
            feedTitle: feed.title,
            items,
            fetchedAt: new Date()
        };
    }

    async fetchDevToAPI(maxItems) {
        try {
            const response = await fetch('https://dev.to/api/articles?tag=buildinpublic&per_page=10&top=7');
            if (!response.ok) {
                throw new Error(`Dev.to API error: ${response.status}`);
            }

            const articles = await response.json();
            const items = (Array.isArray(articles) ? articles : [])
                .slice(0, maxItems)
                .map(article => ({
                    id: `devto-${article.id}`,
                    title: article.title,
                    description: article.description || article.body_markdown?.slice(0, 200) || '',
                    content: article.body_markdown || '',
                    link: article.url,
                    publishedAt: new Date(article.published_at),
                    author: article.user?.name || 'Dev.to User',
                    source: {
                        name: 'Dev.to',
                        url: 'https://dev.to',
                        type: 'devto'
                    },
                    categories: article.tag_list || [],
                    metadata: {
                        likes: article.positive_reactions_count || 0,
                        comments: article.comments_count || 0,
                        views: article.page_views_count || 0,
                        tags: article.tag_list
                    }
                }));

            return {
                feedUrl: 'https://dev.to/api/articles',
                feedTitle: 'Dev.to - Building in Public',
                items,
                fetchedAt: new Date()
            };
        } catch (error) {
            console.error('Dev.to API fetch failed:', error.message);
            throw error;
        }
    }

    normalizeItem(item, sourceName) {
        // Extract relevant metadata
        let category = 'Startup Story';
        let relevanceScore = 0;

        // Detect story type and relevance
        const title = (item.title || '').toLowerCase();
        const content = ((item.contentEncoded || item.contentSnippet || item.content || '') + (item.description || '')).toLowerCase();
        const fullText = title + ' ' + content;

        if (title.includes('revenue') || fullText.includes('revenue')) {
            category = 'Revenue & Monetization';
            relevanceScore += 3;
        }
        if (title.includes('launch') || fullText.includes('product launch')) {
            category = 'Launch Story';
            relevanceScore += 3;
        }
        if (title.includes('milestone') || fullText.includes('milestone')) {
            category = 'Milestone';
            relevanceScore += 2;
        }
        if (title.includes('founder') || fullText.includes('solo founder') || fullText.includes('solopreneur')) {
            relevanceScore += 2;
        }

        return {
            id: item.guid || item.link || item.title,
            title: item.title || 'Untitled Story',
            description: item.contentSnippet || item.summary || '',
            content: item.contentEncoded || item.content || item.summary || '',
            link: item.link,
            publishedAt: item.pubDate || item.isoDate ? new Date(item.pubDate || item.isoDate) : new Date(),
            author: item.creator || item.author || sourceName,
            source: {
                name: sourceName,
                url: item.link || 'https://indiehackers.com',
                type: 'indie_hackers'
            },
            categories: [category],
            metadata: {
                category,
                relevanceScore,
                tags: item.categories || []
            }
        };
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

    // Health check method
    async healthCheck() {
        try {
            const result = await this.fetch({ maxItems: 1 });
            if (!result || !result.items || result.items.length === 0) {
                throw new Error('Health check failed: No items fetched');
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

export default IndieHackersSource;
