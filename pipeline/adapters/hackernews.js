/**
 * Hacker News Source Adapter
 * Fetches stories from Hacker News API
 */

import axios from 'axios';
import { adapterHealth } from '../../core/adapter-health.js';

class HackerNewsSource {
    constructor(config = {}) {
        this.config = {
            baseUrl: 'https://hacker-news.firebaseio.com/v0',
            timeout: 10000,
            maxItems: 30,
            storyTypes: ['topstories', 'newstories', 'beststories'],
            retry: {
                maxRetries: 3,
                baseDelay: 1000,
                maxDelay: 8000
            },
            ...config
        };

        this.client = axios.create({
            baseURL: this.config.baseUrl,
            timeout: this.config.timeout
        });

        // Register with health monitor
        adapterHealth.registerAdapter('hackernews-source', this, {
            maxErrorRate: 0.2, // HN is generally reliable, lower tolerance
            rateLimitReset: 3600000 // 1 hour
        });

        this.adapterName = 'hackernews-source';
    }

    async fetch(options = {}) {
        const {
            storyType = 'topstories',
            maxItems = this.config.maxItems,
            includeComments = false
        } = options;

        try {
            // Get story IDs with retry
            const storyIds = await adapterHealth.executeWithRetry(
                this.adapterName,
                this.getStoryIds,
                storyType
            );

            const limitedIds = storyIds.slice(0, maxItems);

            // Fetch story details with retry for each story
            const stories = await Promise.all(
                limitedIds.map(id => this.getStoryDetailsWithRetry(id, includeComments))
            );

            // Filter out null results (deleted stories)
            const validStories = stories.filter(story => story !== null);

            return {
                source: 'hackernews',
                storyType,
                totalStories: validStories.length,
                items: validStories,
                fetchedAt: new Date(),
                freshnessIndicators: this.getFreshnessIndicators(validStories)
            };

        } catch (error) {
            return {
                source: 'hackernews',
                error: error.message,
                fetchedAt: new Date(),
                freshnessIndicators: { status: 'error', reason: 'fetch_failed' }
            };
        }
    }

    async getStoryIds(storyType = 'topstories') {
        const response = await this.client.get(`/${storyType}.json`);
        return response.data;
    }

    async getStoryDetailsWithRetry(storyId, includeComments = false) {
        try {
            return await adapterHealth.executeWithRetry(
                this.adapterName,
                this.getStoryDetails,
                storyId,
                includeComments
            );
        } catch (error) {
            console.error(`Error fetching story ${storyId} after retries:`, error.message);
            return null;
        }
    }

    async getStoryDetails(storyId, includeComments = false) {
        const response = await this.client.get(`/item/${storyId}.json`);
        const story = response.data;

        if (!story || story.deleted || story.dead) {
            return null;
        }

        // Convert HN story to standard format
        const standardStory = {
            id: story.id.toString(),
            title: story.title,
            description: story.text || '',
            content: story.text || '',
            link: story.url || `https://news.ycombinator.com/item?id=${story.id}`,
            publishedAt: new Date(story.time * 1000), // Convert Unix timestamp
            author: story.by,
            source: {
                name: 'Hacker News',
                url: `https://news.ycombinator.com/item?id=${story.id}`,
                type: 'hackernews'
            },
            categories: ['tech'],
            metadata: {
                score: story.score || 0,
                commentCount: story.descendants || 0,
                type: story.type,
                hnUrl: `https://news.ycombinator.com/item?id=${story.id}`
            }
        };

        // Include comments if requested
        if (includeComments && story.kids && story.kids.length > 0) {
            standardStory.comments = await this.getComments(story.kids.slice(0, 10)); // Limit to 10 top-level comments
        }

        return standardStory;
    }

    async getComments(commentIds) {
        const comments = await Promise.all(
            commentIds.map(async (id) => {
                try {
                    const comment = await adapterHealth.executeWithRetry(
                        this.adapterName,
                        this.getCommentDetails,
                        id
                    );
                    return comment;
                } catch (error) {
                    console.error(`Error fetching comment ${id} with retries:`, error.message);
                    return null;
                }
            })
        );

        return comments.filter(comment => comment !== null);
    }

    async getCommentDetails(commentId) {
        const response = await this.client.get(`/item/${commentId}.json`);
        const comment = response.data;

        if (!comment || comment.deleted || comment.dead) {
            return null;
        }

        return {
            id: comment.id,
            text: comment.text,
            author: comment.by,
            publishedAt: new Date(comment.time * 1000),
            parentId: comment.parent
        };
    }

    // Get different types of stories
    async getTopStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'topstories', maxItems });
    }

    async getNewStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'newstories', maxItems });
    }

    async getBestStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'beststories', maxItems });
    }

    async getAskStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'askstories', maxItems });
    }

    async getShowStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'showstories', maxItems });
    }

    async getJobStories(maxItems = this.config.maxItems) {
        return this.fetch({ storyType: 'jobstories', maxItems });
    }

    // Get freshness indicators for stories
    getFreshnessIndicators(stories) {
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

        if (!stories || stories.length === 0) {
            return { ...freshness, status: 'no_data' };
        }

        let oldestAge = 0;
        let newestAge = Infinity;

        stories.forEach(story => {
            const age = now - new Date(story.publishedAt).getTime();

            if (age > oldestAge) {
                oldestAge = age;
                freshness.oldestItem = {
                    title: story.title,
                    age: Math.round(age / oneHour),
                    publishedAt: story.publishedAt
                };
            }

            if (age < newestAge) {
                newestAge = age;
                freshness.newestItem = {
                    title: story.title,
                    age: Math.round(age / 60000), // minutes
                    publishedAt: story.publishedAt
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
        const stalePercentage = (freshness.staleCount + freshness.veryStaleCount) / stories.length;

        if (freshness.veryStaleCount > stories.length * 0.5) {
            freshness.status = 'very_stale';
        } else if (stalePercentage > 0.3) {
            freshness.status = 'mostly_stale';
        } else if (stalePercentage > 0.1) {
            freshness.status = 'partially_stale';
        }

        return freshness;
    }

    // Health check method for the health monitor
    async healthCheck() {
        try {
            const storyIds = await this.getStoryIds('topstories');
            if (!storyIds || storyIds.length === 0) {
                throw new Error('Health check failed: No stories returned');
            }
            return { status: 'healthy', storyCount: storyIds.length };
        } catch (error) {
            throw new Error(`Health check failed: ${error.message}`);
        }
    }

    // Get health status from monitor
    async getHealthStatus() {
        return await adapterHealth.checkAdapterHealth(this.adapterName);
    }

    // Get data freshness info
    getDataFreshness() {
        return adapterHealth.getDataFreshness(this.adapterName);
    }
}

export default HackerNewsSource;