/**
 * Content Sources Adapter Index
 * Centralizes access to RSS, Hacker News, NewsAPI, Twitter Trending, and Product Hunt sources
 */

import RSSSource from './rss.js';
import HackerNewsSource from './hackernews.js';
import NewsAPISource from './newsapi.js';
import TwitterTrendingSource from './twitter-trending.js';
import ProductHuntSource from './producthunt.js';
import GoogleTrendsSource from './google-trends.js';
import RedditTrendingSource from './reddit-trending.js';
import IndieHackersSource from './indie-hackers.js';

class SourcesManager {
    constructor(config = {}) {
        this.sources = {
            rss: new RSSSource(config.rss),
            hn: new HackerNewsSource(config.hn),
            newsapi: new NewsAPISource(config.newsapi),
            twitter_trending: new TwitterTrendingSource(config.twitter_trending),
            producthunt: new ProductHuntSource(config.producthunt),
            google_trends: new GoogleTrendsSource(config.google_trends),
            reddit_trending: new RedditTrendingSource(config.reddit_trending),
            indie_hackers: new IndieHackersSource(config.indie_hackers)
        };
    }

    async fetchFromSource(sourceType, options = {}) {
        const source = this.sources[sourceType];
        if (!source) {
            throw new Error(`Unknown source type: ${sourceType}`);
        }
        return await source.fetch(options);
    }

    async fetchAll(options = {}) {
        const results = {};
        for (const [type, source] of Object.entries(this.sources)) {
            try {
                results[type] = await source.fetch(options[type] || {});
            } catch (error) {
                results[type] = { error: error.message };
            }
        }
        return results;
    }

    getSources() {
        return Object.keys(this.sources);
    }

    getSource(type) {
        return this.sources[type];
    }
}

export default SourcesManager;
export { RSSSource, HackerNewsSource, NewsAPISource, TwitterTrendingSource, ProductHuntSource, GoogleTrendsSource, RedditTrendingSource, IndieHackersSource };