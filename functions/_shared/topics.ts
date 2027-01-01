const TOPICS_KEY = "topics.json";
const REFRESH_STATUS_KEY = "refresh-status.json";
const EXPIRY_CHECK_CURSOR_KEY = "expiry-check-cursor";
const RFD_FORUM_BASE = "https://forums.redflagdeals.com";
const DEFAULT_REDIRECTS_URL = "https://raw.githubusercontent.com/davegallant/rfd-redirect-stripper/main/redirects.json";
const DEALS_FETCH_CONCURRENCY = 5;
const REFRESHED_HOT_DEALS_PAGE_COUNT = 3;
const REFRESHED_EXPIRED_DEALS_PAGE_COUNT = 6;
const MAX_STORED_TOPIC_COUNT = 1000;
const EXPIRY_CHECK_BATCH_SIZE = 20;
// Cached deals expiring within this window are re-checked individually: RFD
// sometimes extends a deal past its first expiry date.
const EXPIRY_RECHECK_WINDOW_DAYS = 7;

export interface Env {
  TOPICS_KV: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  RFD_BASE_URL?: string;
  REDIRECTS_URL?: string;
  /** `/mcp` is enabled unless set to "false" or "0". */
  MCP_ENABLED?: string;
  /** Optional bearer secret that unlocks saved search monitor tools on `/mcp`. */
  MCP_AUTH_TOKEN?: string;
}

interface TopicsResponse {
  topics?: Topic[];
}

export interface RefreshStatus {
  ok: boolean;
  refreshed: number;
  stored: number;
  completed_at: string | null;
  attempted_at?: string;
  error?: string;
}

export interface Topic {
  topic_id: number;
  forum_id: number;
  title: string;
  total_views: number;
  total_replies: number;
  web_path: string;
  post_time: string;
  last_post_time: string;
  Votes?: Votes;
  Offer?: Offer;
  votes?: Votes;
  offer?: Offer;
  score?: number;
}

interface Votes {
  total_up: number;
  total_down: number;
}

interface Offer {
  dealer_name?: string;
  url?: string;
  expires_at?: string;
}

interface Redirect {
  name: string;
  pattern: string;
}

interface CompiledRedirect extends Redirect {
  regex: RegExp;
}

export async function readTopicsJson(env: Env): Promise<string> {
  return (await env.TOPICS_KV.get(TOPICS_KEY)) ?? "[]";
}

export async function readTopics(env: Env): Promise<Topic[]> {
  const data = await readTopicsJson(env);
  try {
    const topics = JSON.parse(data);
    return Array.isArray(topics) ? topics : [];
  } catch {
    return [];
  }
}

export async function readRefreshStatusJson(env: Env): Promise<string> {
  return (await env.TOPICS_KV.get(REFRESH_STATUS_KEY)) ?? JSON.stringify({
    ok: false,
    refreshed: 0,
    stored: 0,
    completed_at: null,
  });
}

export async function refreshTopics(env: Env): Promise<Topic[]> {
  const attemptedAt = new Date().toISOString();
  const hotDeals = await getDeals(env, 9, 1, REFRESHED_HOT_DEALS_PAGE_COUNT + 1);
  let refreshedTopics = hotDeals.topics;

  if (refreshedTopics.length === 0 && hotDeals.failedPages === REFRESHED_HOT_DEALS_PAGE_COUNT) {
    const existingTopics = await readTopics(env);
    const previousStatus = await readRefreshStatus(env);
    const error = "all hot-deals pages failed";
    await writeRefreshStatus(env, {
      ok: false,
      refreshed: 0,
      stored: existingTopics.length,
      completed_at: previousStatus?.completed_at ?? null,
      attempted_at: attemptedAt,
      error,
    });
    throw new Error(error);
  }

  refreshedTopics = deduplicateTopics(refreshedTopics);
  refreshedTopics = computeScores(refreshedTopics);
  const redirects = await getRedirects(env);
  refreshedTopics = stripRedirects(refreshedTopics, redirects);

  const expiredDeals = await getDeals(env, 68, 1, REFRESHED_EXPIRED_DEALS_PAGE_COUNT + 1);
  const expiredTopicIds = new Set(expiredDeals.topics.map((topic) => topic.topic_id));
  const existingTopics = (await readTopics(env)).map((topic) => compactTopic(normalizeTopic(topic)));
  const checkedTopics = await checkCachedExpiry(env, existingTopics, expiredTopicIds);
  const topics = deduplicateTopics([...refreshedTopics, ...existingTopics])
    .map((topic) => checkedTopics.has(topic.topic_id) ? {
      ...topic,
      Offer: { ...topic.Offer, expires_at: checkedTopics.get(topic.topic_id) },
    } : topic)
    .filter((topic) => !isExpiredTopic(topic) && !expiredTopicIds.has(topic.topic_id))
    .slice(0, MAX_STORED_TOPIC_COUNT);

  await env.TOPICS_KV.put(TOPICS_KEY, JSON.stringify(topics));
  const failedPages = hotDeals.failedPages + expiredDeals.failedPages;
  await writeRefreshStatus(env, {
    ok: failedPages === 0,
    refreshed: refreshedTopics.length,
    stored: topics.length,
    completed_at: attemptedAt,
    attempted_at: attemptedAt,
    ...(failedPages > 0 ? { error: `${failedPages} upstream page${failedPages === 1 ? "" : "s"} failed` } : {}),
  });
  return topics;
}

async function checkCachedExpiry(env: Env, topics: Topic[], expiredTopicIds: Set<number>): Promise<Map<number, string>> {
  // Deals with no expiry date are always candidates; deals expiring soon are
  // re-checked too, since RFD sometimes extends a deal past its first date.
  const candidates = topics.filter((topic) =>
    !expiredTopicIds.has(topic.topic_id) &&
    (!topic.Offer?.expires_at || expiresWithinDays(topic.Offer.expires_at, EXPIRY_RECHECK_WINDOW_DAYS))
  ).reverse();
  const checked = new Map<number, string>();
  if (candidates.length === 0) return checked;

  const storedCursor = Number(await env.TOPICS_KV.get(EXPIRY_CHECK_CURSOR_KEY));
  const start = Number.isSafeInteger(storedCursor) && storedCursor >= 0 ? storedCursor % candidates.length : 0;
  const batchSize = Math.min(EXPIRY_CHECK_BATCH_SIZE, candidates.length);
  const batch = Array.from({ length: batchSize }, (_, index) => candidates[(start + index) % candidates.length]);
  const base = (env.RFD_BASE_URL || RFD_FORUM_BASE).replace(/\/$/, "");

  for (let index = 0; index < batch.length; index += DEALS_FETCH_CONCURRENCY) {
    const results = await Promise.all(batch.slice(index, index + DEALS_FETCH_CONCURRENCY).map(async (topic) => {
      try {
        const response = await fetch(`${base}/api/topics/${topic.topic_id}`, {
          headers: { "accept": "application/json, text/plain, */*" },
        });
        if (!response.ok) return null;
        const body = await response.json<{ topic?: Topic }>();
        if (body.topic?.topic_id !== topic.topic_id) return null;
        return { topic, current: normalizeTopic(body.topic) };
      } catch (error) {
        console.warn(`error checking cached topic ${topic.topic_id}`, error);
        return null;
      }
    }));

    for (const result of results) {
      if (!result) continue;
      if (result.current.forum_id === 68) expiredTopicIds.add(result.topic.topic_id);
      else if (typeof result.current.Offer?.expires_at === "string") {
        checked.set(result.topic.topic_id, result.current.Offer.expires_at);
      }
    }
  }

  await env.TOPICS_KV.put(EXPIRY_CHECK_CURSOR_KEY, String(start + batchSize));
  return checked;
}

async function writeRefreshStatus(env: Env, status: RefreshStatus): Promise<void> {
  await env.TOPICS_KV.put(REFRESH_STATUS_KEY, JSON.stringify(status));
}

async function readRefreshStatus(env: Env): Promise<RefreshStatus | null> {
  try {
    const status = JSON.parse(await readRefreshStatusJson(env));
    return status && typeof status === "object" ? status : null;
  } catch {
    return null;
  }
}

async function getDeals(env: Env, id: number, firstPage: number, lastPage: number): Promise<{ topics: Topic[]; failedPages: number }> {
  const topics: Topic[] = [];
  let failedPages = 0;
  const base = (env.RFD_BASE_URL || RFD_FORUM_BASE).replace(/\/$/, "");
  const pages = Array.from({ length: lastPage - firstPage }, (_, index) => firstPage + index);

  for (let index = 0; index < pages.length; index += DEALS_FETCH_CONCURRENCY) {
    const batch = pages.slice(index, index + DEALS_FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map((page) => fetchDealsPage(base, id, page)));
    failedPages += results.filter((result) => !result.ok).length;
    topics.push(...results.flatMap((result) => result.topics));
  }

  return { topics, failedPages };
}

async function fetchDealsPage(base: string, id: number, page: number): Promise<{ ok: boolean; topics: Topic[] }> {
  const requestUrl = `${base}/api/topics?forum_id=${id}&per_page=40&page=${page}`;

  try {
    const response = await fetch(requestUrl, {
      headers: {
        "accept": "application/json, text/plain, */*",
        "accept-language": "en-CA,en;q=0.9",
        "cache-control": "no-cache",
        "user-agent": "Mozilla/5.0 (compatible; rfd-fyi/1.0; +https://github.com/davegallant/rfd-fyi)",
      },
    });
    if (!response.ok) {
      console.warn(`unexpected status fetching deals page ${page}: ${response.status}`);
      return { ok: false, topics: [] };
    }

    const body = await response.json<TopicsResponse>();
    return { ok: true, topics: filterNonSponsorTopics(body.topics ?? []).map(normalizeTopic) };
  } catch (error) {
    console.warn("error fetching deals", error);
    return { ok: false, topics: [] };
  }
}

async function getRedirects(env: Env): Promise<Redirect[]> {
  try {
    const response = await fetch(env.REDIRECTS_URL || DEFAULT_REDIRECTS_URL, {
      headers: { "accept": "application/json" },
    });
    if (!response.ok) {
      console.warn(`unexpected status fetching redirects: ${response.status}`);
      return [];
    }

    const redirects = await response.json<Redirect[]>();
    return Array.isArray(redirects) ? redirects : [];
  } catch (error) {
    console.warn("error fetching redirects", error);
    return [];
  }
}

export function computeScores(topics: Topic[]): Topic[] {
  return topics.map((topic) => {
    const normalized = normalizeTopic(topic);
    const votes = normalized.Votes;
    return compactTopic({
      ...normalized,
      score: (votes?.total_up ?? 0) - (votes?.total_down ?? 0),
    });
  });
}

export function deduplicateTopics(topics: Topic[]): Topic[] {
  const seen = new Set<number>();
  const deduplicated: Topic[] = [];

  for (const topic of topics) {
    if (seen.has(topic.topic_id)) continue;
    seen.add(topic.topic_id);
    deduplicated.push(topic);
  }

  return deduplicated;
}

export function filterNonSponsorTopics(topics: Topic[]): Topic[] {
  return topics.filter((topic) => !isSponsoredTopic(topic));
}

function isSponsoredTopic(topic: Topic): boolean {
  const offerUrl = topic.Offer?.url ?? topic.offer?.url ?? "";
  return topic.title.startsWith("[Sponsored]") || offerUrl.includes("pubads.g.doubleclick.net/gampad/clk");
}

function normalizeTopic(topic: Topic): Topic {
  const { votes, offer, ...rest } = topic;
  return {
    ...rest,
    Votes: topic.Votes ?? votes,
    Offer: topic.Offer ?? offer,
  };
}

function compactTopic(topic: Topic): Topic {
  return {
    topic_id: topic.topic_id,
    forum_id: topic.forum_id,
    title: topic.title,
    total_views: topic.total_views,
    total_replies: topic.total_replies,
    web_path: topic.web_path,
    post_time: topic.post_time,
    last_post_time: topic.last_post_time,
    Votes: topic.Votes
      ? {
          total_up: topic.Votes.total_up,
          total_down: topic.Votes.total_down,
        }
      : undefined,
    Offer: topic.Offer
      ? {
          dealer_name: topic.Offer.dealer_name,
          url: topic.Offer.url,
          ...(topic.Offer.expires_at !== undefined ? { expires_at: topic.Offer.expires_at } : {}),
        }
      : undefined,
    score: topic.score,
  };
}

/** True when a YYYY-MM-DD expiry date falls within the next `days` days (inclusive of today). */
function expiresWithinDays(expiresAt: string | undefined, days: number, now = new Date()): boolean {
  if (typeof expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return false;
  const today = now.toISOString().slice(0, 10);
  const latest = new Date(Date.parse(`${today}T00:00:00Z`) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return expiresAt >= today && expiresAt <= latest;
}

function isExpiredTopic(topic: Topic, now = new Date()): boolean {
  const expiresAt = topic.Offer?.expires_at ?? topic.offer?.expires_at;
  if (typeof expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return false;

  const expiryTime = Date.parse(`${expiresAt}T00:00:00Z`);
  if (!Number.isFinite(expiryTime) || new Date(expiryTime).toISOString().slice(0, 10) !== expiresAt) return false;

  return expiresAt < now.toISOString().slice(0, 10);
}

export function stripRedirects(topics: Topic[], redirects: Redirect[]): Topic[] {
  const compiledRedirects = compileRedirects(redirects);

  return topics.map((topic) => {
    const offerUrl = topic.Offer?.url;
    if (!offerUrl) return topic;

    for (const redirect of compiledRedirects) {
      const match = offerUrl.match(redirect.regex);
      const baseUrl = match?.groups?.baseUrl;
      if (!baseUrl) continue;

      try {
        return {
          ...topic,
          Offer: {
            ...topic.Offer,
            url: decodeURIComponent(baseUrl.replace(/\+/g, " ")),
          },
        };
      } catch (error) {
        console.warn("failed to decode redirect URL", error);
        return topic;
      }
    }

    return topic;
  });
}

function compileRedirects(redirects: Redirect[]): CompiledRedirect[] {
  const compiledRedirects: CompiledRedirect[] = [];

  for (const redirect of redirects) {
    try {
      compiledRedirects.push({ ...redirect, regex: new RegExp(redirect.pattern) });
    } catch (error) {
      console.warn(`invalid redirect pattern ${redirect.name}`, error);
    }
  }

  return compiledRedirects;
}
