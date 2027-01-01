/**
 * Request budget for SimpleFIN Bridge. The Bridge expects at most 24 requests a
 * day, warns when that is exceeded and then disables the Access Token. Every
 * /accounts request WMMA makes shares that quota (scheduled sync, Sync now,
 * account list, CLI, MCP), so they are all recorded here and none may go over
 * the limit. Only the cooldown between syncs leaves the scheduled sync alone.
 */
import { SimplefinError, simplefinErrors, type SimplefinAccountSet } from "../importers/simplefin";
import { ServiceError, type ServiceContext } from "./context";

export const SIMPLEFIN_GUARD = "simplefin.guard";
export const SYNC_COOLDOWN_MS = 15 * 60_000;
/** Hard cap for requests of every kind: half the Bridge's allowance. */
export const MAX_REQUESTS_24H = 12;
const DAY_MS = 86_400_000;

/** scheduled: the cron; sync: someone asked for one; followup: a sync's second request, for older history; accounts: refresh of the account list only. */
export type SimplefinRequestKind = "scheduled" | "sync" | "followup" | "accounts";
export type SyncBlockReason = "cooldown" | "limit" | "paused";

interface GuardState {
  /** When each request of the last 24 hours was made (epoch ms, oldest first). */
  requests: number[];
  /** The last sync attempt; cleared when the choice of accounts changes. */
  cooldownFrom: number | null;
  /** Set when the Bridge says WMMA asks too often. */
  pausedUntil: number | null;
  /** What the Bridge reported last time (empty after a clean response). */
  errors: string[];
}

export interface ManualSync {
  /** When a manual sync is next allowed (null: now). */
  availableAt: string | null;
  reason: SyncBlockReason | null;
  /** Requests of every kind in the last 24 hours, from WMMA's own log: SimpleFIN has no way to ask. */
  requests24h: number;
  /** The most WMMA makes in 24 hours. */
  limit: number;
}

function readGuard(ctx: ServiceContext, now: number): GuardState {
  const row = ctx.db.query("SELECT value FROM settings WHERE key = ?").get(SIMPLEFIN_GUARD) as { value: string } | null;
  let s: Partial<GuardState> = {};
  try {
    s = row ? (JSON.parse(row.value) ?? {}) : {};
  } catch {
    // unreadable: start over
  }
  // Times in the future can only come from a clock that has since been corrected.
  return {
    requests: (s.requests ?? []).filter((t) => t > now - DAY_MS && t <= now),
    cooldownFrom: s.cooldownFrom && s.cooldownFrom <= now ? s.cooldownFrom : null,
    pausedUntil: s.pausedUntil && s.pausedUntil > now && s.pausedUntil <= now + DAY_MS ? s.pausedUntil : null,
    errors: s.errors ?? [],
  };
}

function writeGuard(ctx: ServiceContext, s: GuardState): void {
  ctx.db.query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(SIMPLEFIN_GUARD, JSON.stringify(s));
}

/** The limit that lasts longest, if any applies to this kind of request. */
function blockedUntil(s: GuardState, kind: SimplefinRequestKind, now: number): { until: number; reason: SyncBlockReason } | null {
  const blocks: Array<{ until: number; reason: SyncBlockReason }> = [];
  if (s.pausedUntil) blocks.push({ until: s.pausedUntil, reason: "paused" });
  if (s.requests.length >= MAX_REQUESTS_24H) blocks.push({ until: s.requests[s.requests.length - MAX_REQUESTS_24H]! + DAY_MS, reason: "limit" });
  if (kind === "sync" && s.cooldownFrom) blocks.push({ until: s.cooldownFrom + SYNC_COOLDOWN_MS, reason: "cooldown" });
  return blocks.filter((b) => b.until > now).sort((a, b) => b.until - a.until)[0] ?? null;
}

const wait = (ms: number) => {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.ceil(min / 60);
  return `${h} hour${h === 1 ? "" : "s"}`;
};

/** SimpleFIN's wording isn't documented; bank connection problems must not match. */
const QUOTA = /rate.?limit|quota|too many|\brequests?\b.*\b(per|hour|day|daily)\b|refreshed once/i;
export function isQuotaWarning(set: SimplefinAccountSet): boolean {
  return (set.errlist ?? []).some((e) => /^gen\b/.test(e.code) && QUOTA.test(e.msg)) || (set.errors ?? []).some((m) => QUOTA.test(m));
}

/**
 * Make one Bridge request within the budget: refuse (429) if it is over, and
 * record it before it is sent so failed requests count too. Call inside
 * serial(), or two requests could both pass the check.
 */
export async function guardedRequest(ctx: ServiceContext, kind: SimplefinRequestKind, send: () => Promise<SimplefinAccountSet>): Promise<SimplefinAccountSet> {
  const now = Date.now();
  const before = readGuard(ctx, now);
  const block = blockedUntil(before, kind, now);
  if (block) {
    const again = `Try again in ${wait(block.until - now)}.`;
    throw new ServiceError(
      block.reason === "cooldown"
        ? `SimpleFIN was checked ${wait(now - before.cooldownFrom!)} ago. ${again}`
        : block.reason === "limit"
          ? `WMMA has asked SimpleFIN ${before.requests.length} times in the last 24 hours, and more could get the connection disabled. ${again}`
          : `SimpleFIN said WMMA is asking too often, so syncing is paused. ${again}`,
      429,
    );
  }
  writeGuard(ctx, { ...before, requests: [...before.requests, now], cooldownFrom: kind === "accounts" ? before.cooldownFrom : now });

  const finish = (errors: string[], quota: boolean) => {
    const at = Date.now();
    // Re-read: the account choice may have changed while the request was running.
    const s = readGuard(ctx, at);
    writeGuard(ctx, { ...s, errors, pausedUntil: quota ? at + DAY_MS : s.pausedUntil });
  };
  try {
    const set = await send();
    finish(simplefinErrors(set), isQuotaWarning(set));
    return set;
  } catch (e) {
    if (e instanceof SimplefinError) finish([e.message], e.status === 429);
    throw e;
  }
}

/** Let the next sync skip the cooldown: a newly switched-on account shouldn't have to wait. */
export function clearSyncCooldown(ctx: ServiceContext): void {
  writeGuard(ctx, { ...readGuard(ctx, Date.now()), cooldownFrom: null });
}

/**
 * A new connection starts clean but keeps the request count: reconnecting the
 * same SimpleFIN account must not be a way past the daily limit.
 */
export function resetGuardForNewConnection(ctx: ServiceContext): void {
  const { requests } = readGuard(ctx, Date.now());
  writeGuard(ctx, { requests, cooldownFrom: null, pausedUntil: null, errors: [] });
}

export function simplefinGuardStatus(ctx: ServiceContext): { manualSync: ManualSync; lastErrors: string[] } {
  const now = Date.now();
  const s = readGuard(ctx, now);
  const block = blockedUntil(s, "sync", now);
  return {
    manualSync: { availableAt: block ? new Date(block.until).toISOString() : null, reason: block?.reason ?? null, requests24h: s.requests.length, limit: MAX_REQUESTS_24H },
    lastErrors: s.errors,
  };
}
