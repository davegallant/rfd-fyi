import type { Env } from "../topics";

/** Saved search monitors, stored as one KV value. */
export const MONITORS_KEY = "rfd-fyi:monitors:v1";

export const MAX_MONITORS = 50;
/** Seen IDs kept per monitor; older ones fall off, by which time the topic has usually expired. */
export const MAX_SEEN_IDS = 500;

export const SEARCH_SORT_KEYS = ["score", "title", "post_time", "thread_start", "replies", "views"] as const;
export type SearchSortKey = (typeof SEARCH_SORT_KEYS)[number];

export const FRESHNESS_KEYS = ["fresh", "active", "aging", "stale"] as const;
export type FreshnessKey = (typeof FRESHNESS_KEYS)[number];

export interface DealSearchParams {
  query: string;
  filters?: string[];
  dealer?: string;
  tag?: string;
  freshness?: FreshnessKey;
  min_score?: number;
  max_score?: number;
  sort: SearchSortKey;
}

export interface SavedMonitor {
  id: string;
  name: string;
  params: DealSearchParams;
  seenTopicIds: string[];
  createdAt: string;
  lastChecked: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readMonitors(env: Env): Promise<SavedMonitor[]> {
  const raw = await env.TOPICS_KV.get(MONITORS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((monitor): monitor is SavedMonitor =>
      isPlainObject(monitor) && typeof monitor.name === "string" && isPlainObject(monitor.params))
      .map((monitor) => ({
        ...monitor,
        seenTopicIds: Array.isArray(monitor.seenTopicIds) ? monitor.seenTopicIds.map(String) : [],
        lastChecked: monitor.lastChecked ?? null,
      }));
  } catch {
    return [];
  }
}

export async function writeMonitors(env: Env, monitors: SavedMonitor[]): Promise<void> {
  await env.TOPICS_KV.put(MONITORS_KEY, JSON.stringify(monitors));
}

/** Monitor names are matched case-insensitively so "SSDs" and "ssds" cannot coexist. */
export function findMonitor(monitors: SavedMonitor[], name: string): SavedMonitor | undefined {
  const key = name.trim().toLowerCase();
  return monitors.find((monitor) => monitor.name.toLowerCase() === key);
}

export async function addMonitor(env: Env, name: string, params: DealSearchParams, now = new Date()): Promise<SavedMonitor> {
  const normalizedName = name.trim();
  if (!normalizedName) throw new Error("Monitor name cannot be empty.");
  if (normalizedName.length > 100) throw new Error("Monitor name must be at most 100 characters.");

  const monitors = await readMonitors(env);
  if (findMonitor(monitors, normalizedName)) {
    throw new Error(`Monitor "${normalizedName}" already exists. Choose a different name.`);
  }
  if (monitors.length >= MAX_MONITORS) {
    throw new Error(`At most ${MAX_MONITORS} monitors can be saved. Delete one first.`);
  }

  const monitor: SavedMonitor = {
    id: crypto.randomUUID(),
    name: normalizedName,
    params,
    seenTopicIds: [],
    createdAt: now.toISOString(),
    lastChecked: null,
  };
  await writeMonitors(env, [...monitors, monitor]);
  return monitor;
}

export async function deleteMonitor(env: Env, name: string): Promise<boolean> {
  const monitors = await readMonitors(env);
  const target = findMonitor(monitors, name);
  if (!target) return false;
  await writeMonitors(env, monitors.filter((monitor) => monitor !== target));
  return true;
}

/** Returns the matched IDs this monitor has not reported before, in match order. */
export function unseenTopicIds(monitor: SavedMonitor, matchedIds: string[]): string[] {
  const seen = new Set(monitor.seenTopicIds);
  return matchedIds.filter((id) => !seen.has(id));
}

/** Records IDs as seen, keeping the newest `MAX_SEEN_IDS`. */
export function markSeen(monitor: SavedMonitor, ids: string[], now = new Date()): SavedMonitor {
  const combined = [...new Set([...monitor.seenTopicIds, ...ids])];
  return { ...monitor, seenTopicIds: combined.slice(-MAX_SEEN_IDS), lastChecked: now.toISOString() };
}
