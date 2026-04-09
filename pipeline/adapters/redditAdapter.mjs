const TWENTY_FOUR_HOURS = 24 * 60 * 60;

export async function fetchSubredditPosts(subreddit, limit = 10) {
  const url = `https://www.reddit.com/r/${subreddit}/top.json?limit=${limit}&t=day`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'jarvis-dashboard/1.0' }
  });

  if (!response.ok) {
    throw new Error(`Reddit API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const nowUtc = Math.floor(Date.now() / 1000);

  return data.data.children
    .map(({ data: post }) => ({
      title: post.title,
      url: post.url,
      score: post.score,
      created_utc: post.created_utc,
      subreddit: post.subreddit,
    }))
    .filter(post => post.score > 50 && nowUtc - post.created_utc < TWENTY_FOUR_HOURS);
}
