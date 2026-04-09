/**
 * NewsAPI Source Adapter
 * Fetches news from NewsAPI.org
 */

import axios from 'axios';
import { adapterHealth } from '../../core/adapter-health.js';

class NewsAPISource {
    constructor(config = {}) {
        this.config = {
            baseUrl: 'https://newsapi.org/v2',
            timeout: 10000,
            maxItems: 50,
            defaultCountry: 'us',
            defaultCategory: 'technology',
            retry: {
                maxRetries: 2, // NewsAPI has rate limits, fewer retries
                baseDelay: 2000, // Higher delay for rate limits
                maxDelay: 15000
            },
            ...config
        };

        if (!this.config.apiKey) {
            console.warn('NewsAPI: API key not provided. Set NEWSAPI_KEY environment variable.');
        }

        this.client = axios.create({
            baseURL: this.config.baseUrl,
            timeout: this.config.timeout,
            headers: {
                'X-API-Key': this.config.apiKey || process.env.NEWSAPI_KEY
            }
        });

        // Register with centralized health monitor with NewsAPI-specific configuration
        adapterHealth.registerAdapter('newsapi', this, {
            maxErrorRate: 0.2, // NewsAPI is more strict, 20% error rate max
            rateLimitReset: 86400000 // 24 hours for NewsAPI daily limits
        });

        this.adapterName = 'newsapi';
    }

    async fetch(options = {}) {
        const {
            endpoint = 'top-headlines',
            country = this.config.defaultCountry,
            category = this.config.defaultCategory,
            query = null,
            sources = null,
            pageSize = this.config.maxItems,
            page = 1
        } = options;

        if (!this.config.apiKey && !process.env.NEWSAPI_KEY) {
            return {
                source: 'newsapi',
                error: 'API key not configured. Set NEWSAPI_KEY environment variable.',
                fetchedAt: new Date()
            };
        }

        try {
            let params = {
                pageSize: Math.min(pageSize, 100), // NewsAPI limit
                page
            };

            // Build parameters based on endpoint
            if (endpoint === 'top-headlines') {
                if (sources) {
                    params.sources = sources;
                } else {
                    params.country = country;
                    if (category) params.category = category;
                }
                if (query) params.q = query;
            } else if (endpoint === 'everything') {
                if (!query && !sources) {
                    throw new Error('Query or sources parameter required for everything endpoint');
                }
                if (query) params.q = query;
                if (sources) params.sources = sources;
                params.sortBy = options.sortBy || 'publishedAt';
            }

            const response = await adapterHealth.executeWithRetry(
                this.adapterName,
                this.makeRequest,
                endpoint,
                params
            );

            const articles = response.data.articles || [];

            // Convert to standard format
            const standardArticles = articles.map(article => ({
                id: this.generateId(article),
                title: article.title,
                description: article.description || '',
                content: article.content || article.description || '',
                link: article.url,
                publishedAt: new Date(article.publishedAt),
                author: article.author || 'Unknown',
                source: {
                    name: article.source.name,
                    url: article.url,
                    type: 'newsapi'
                },
                categories: [category || 'general'],
                metadata: {
                    urlToImage: article.urlToImage,
                    sourceId: article.source.id
                }
            }));

            return {
                source: 'newsapi',
                endpoint,
                totalResults: response.data.totalResults,
                items: standardArticles,
                fetchedAt: new Date(),
                params: params,
                freshnessIndicators: this.getFreshnessIndicators(standardArticles)
            };

        } catch (error) {
            // Error handling is now managed by adapterHealth system
            const errorMessage = error.response?.data?.message || error.message;

            return {
                source: 'newsapi',
                error: errorMessage,
                fetchedAt: new Date(),
                freshnessIndicators: { status: 'error', reason: 'fetch_failed' }
            };
        }
    }

    generateId(article) {
        // Generate a consistent ID from article data
        const source = `${article.source.name}-${article.title}`;
        return Buffer.from(source).toString('base64').replace(/[^a-zA-Z0-9]/g, '').substring(0, 32);
    }

    getFreshnessIndicators(articles) {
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

        if (!articles || articles.length === 0) {
            return { ...freshness, status: 'no_data' };
        }

        let oldestAge = 0;
        let newestAge = Infinity;

        articles.forEach(article => {
            const age = now - new Date(article.publishedAt).getTime();

            if (age > oldestAge) {
                oldestAge = age;
                freshness.oldestItem = {
                    title: article.title,
                    age: Math.round(age / oneHour),
                    publishedAt: article.publishedAt
                };
            }

            if (age < newestAge) {
                newestAge = age;
                freshness.newestItem = {
                    title: article.title,
                    age: Math.round(age / 60000), // minutes
                    publishedAt: article.publishedAt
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
        const stalePercentage = (freshness.staleCount + freshness.veryStaleCount) / articles.length;

        if (freshness.veryStaleCount > articles.length * 0.5) {
            freshness.status = 'very_stale';
        } else if (stalePercentage > 0.3) {
            freshness.status = 'mostly_stale';
        } else if (stalePercentage > 0.1) {
            freshness.status = 'partially_stale';
        }

        return freshness;
    }

    // Get top headlines
    async getTopHeadlines(options = {}) {
        return this.fetch({ endpoint: 'top-headlines', ...options });
    }

    // Search everything
    async searchEverything(query, options = {}) {
        return this.fetch({ endpoint: 'everything', query, ...options });
    }

    // Get headlines by category
    async getByCategory(category, country = this.config.defaultCountry) {
        return this.fetch({
            endpoint: 'top-headlines',
            category,
            country
        });
    }

    // Get headlines by sources
    async getBySources(sources, options = {}) {
        return this.fetch({
            endpoint: 'top-headlines',
            sources: Array.isArray(sources) ? sources.join(',') : sources,
            ...options
        });
    }

    // Get available sources
    async getSources(options = {}) {
        try {
            const params = {};
            if (options.category) params.category = options.category;
            if (options.language) params.language = options.language;
            if (options.country) params.country = options.country;

            const response = await this.client.get('/sources', { params });
            return {
                source: 'newsapi',
                sources: response.data.sources,
                fetchedAt: new Date()
            };
        } catch (error) {
            return {
                source: 'newsapi',
                error: error.response?.data?.message || error.message,
                fetchedAt: new Date()
            };
        }
    }

    // Popular source lists by category
    getPopularSources(category = 'technology') {
        const sources = {
            technology: ['techcrunch', 'the-verge', 'wired', 'ars-technica', 'hacker-news'],
            business: ['bloomberg', 'business-insider', 'the-wall-street-journal', 'financial-times'],
            general: ['bbc-news', 'cnn', 'reuters', 'associated-press', 'npr'],
            science: ['new-scientist', 'national-geographic', 'scientific-american']
        };
        return sources[category] || sources.technology;
    }

    /**
     * Make HTTP request - used by adapter health system
     */
    async makeRequest(endpoint, params) {
        const response = await this.client.get(`/${endpoint}`, { params });
        return response;
    }

    /**
     * Health check method for the health monitor
     */
    async healthCheck() {
        if (!this.config.apiKey && !process.env.NEWSAPI_KEY) {
            throw new Error('API key not configured');
        }

        try {
            const result = await this.makeRequest('top-headlines', {
                pageSize: 1,
                country: 'us'
            });

            if (!result.data || !result.data.articles) {
                throw new Error('Health check failed: Invalid response structure');
            }

            return { status: 'healthy', articlesAvailable: result.data.totalResults };
        } catch (error) {
            throw new Error(`Health check failed: ${error.message}`);
        }
    }

    // Get health status from centralized monitor
    async getHealthStatus() {
        return await adapterHealth.checkAdapterHealth(this.adapterName);
    }

    // Get rate limit status
    getRateLimitStatus() {
        return adapterHealth.getRateLimitStatus(this.adapterName);
    }
}

export default NewsAPISource;