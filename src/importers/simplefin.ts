/**
 * SimpleFIN Bridge client (protocol v2, accepts v1 responses).
 * https://www.simplefin.org/protocol.html
 */
import * as M from "../money";
import type { BankAccountData } from "./bank";

export interface SimplefinAccountSet {
  errlist?: Array<{ code: string; msg: string; conn_id?: string; account_id?: string }>;
  errors?: string[];
  connections?: Array<{ conn_id: string; name: string; org_url?: string }>;
  accounts: Array<{
    id: string;
    name: string;
    conn_id?: string;
    org?: { name?: string; domain?: string; url?: string };
    currency: string;
    balance: string;
    "balance-date": number;
    transactions?: Array<{ id: string; posted: number; amount: string; description: string; payee?: string; memo?: string; pending?: boolean }>;
  }>;
}

export class SimplefinError extends Error {
  override name = "SimplefinError";
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

/** Exchange a one-time SimpleFIN Bridge setup token for its private Access URL. */
export async function claimAccessUrl(setupToken: string, fetcher: typeof fetch = fetch): Promise<string> {
  const token = setupToken.trim();
  if (!token || token.length > 4096) throw new SimplefinError("Enter a valid SimpleFIN Setup Token", 422);
  let claim: URL;
  try {
    const decoded = Buffer.from(token, "base64").toString("utf8");
    claim = new URL(decoded);
  } catch {
    throw new SimplefinError("That Setup Token is not valid base64", 422);
  }
  if (
    claim.protocol !== "https:" ||
    !["bridge.simplefin.org", "beta-bridge.simplefin.org"].includes(claim.hostname.toLowerCase()) ||
    (claim.port && claim.port !== "443") ||
    claim.username || claim.password ||
    !claim.pathname.startsWith("/simplefin/claim/")
  ) {
    throw new SimplefinError("This Setup Token is not a SimpleFIN Bridge claim URL", 422);
  }
  let response: Response;
  try {
    response = await fetcher(claim, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new SimplefinError("Could not reach SimpleFIN Bridge to claim the Setup Token", 502);
  }
  if (response.status === 403) throw new SimplefinError("SimpleFIN rejected this Setup Token. It may already have been claimed; create a new one.", 422);
  if (!response.ok) throw new SimplefinError(`SimpleFIN claim failed: HTTP ${response.status}`, 502);
  const accessUrl = (await response.text()).trim();
  if (accessUrl.length > 4096) throw new SimplefinError("SimpleFIN returned an invalid Access URL", 502);
  try {
    const parsed = new URL(accessUrl);
    if (parsed.protocol !== "https:" || !parsed.username || !parsed.password) throw new Error("invalid access URL");
  } catch {
    throw new SimplefinError("SimpleFIN returned an invalid Access URL", 502);
  }
  return accessUrl;
}

/** Split an access URL into a credential-free base and a Basic auth header. */
export function parseAccessUrl(accessUrl: string): { base: string; authorization: string } {
  let u: URL;
  try {
    u = new URL(accessUrl);
  } catch {
    throw new SimplefinError("SIMPLEFIN_ACCESS_URL is not a valid URL");
  }
  if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
    throw new SimplefinError("SIMPLEFIN_ACCESS_URL must use https");
  }
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  u.username = "";
  u.password = "";
  return { base: u.toString().replace(/\/$/, ""), authorization: `Basic ${btoa(`${user}:${pass}`)}` };
}

export async function fetchAccounts(
  accessUrl: string,
  opts: { startDate: Date; fetch?: typeof fetch },
): Promise<SimplefinAccountSet> {
  const { base, authorization } = parseAccessUrl(accessUrl);
  const qs = new URLSearchParams({ version: "2", "start-date": String(Math.floor(opts.startDate.getTime() / 1000)) });
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`${base}/accounts?${qs}`, {
      headers: { Authorization: authorization, Accept: "application/json" },
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new SimplefinError("Could not reach SimpleFIN Bridge", 502);
  }
  if (res.status === 403) throw new SimplefinError("SimpleFIN rejected the credentials (access revoked or wrong URL)", 403);
  if (res.status === 402) throw new SimplefinError("SimpleFIN subscription payment required", 402);
  if (res.status === 429) throw new SimplefinError("SimpleFIN says WMMA is asking too often", 429);
  if (!res.ok) throw new SimplefinError(`SimpleFIN /accounts: HTTP ${res.status}`, res.status);
  try {
    return (await res.json()) as SimplefinAccountSet;
  } catch {
    throw new SimplefinError("SimpleFIN Bridge sent an unreadable response", 502);
  }
}

/** Epoch seconds -> YYYY-MM-DD in the given IANA timezone. */
export function epochToDate(epoch: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(epoch * 1000));
}

export function simplefinErrors(set: SimplefinAccountSet): string[] {
  const list = set.errlist ?? [];
  // The deprecated `errors` may repeat what `errlist` already says.
  return [...list.map((e) => `${e.code}: ${e.msg}`), ...(set.errors ?? []).filter((m) => !list.some((e) => e.msg === m))];
}

/**
 * Accounts an error in the response is about: their transaction list may be cut
 * short. General errors and warnings (quota, API use) don't name an account.
 */
export function incompleteAccounts(set: SimplefinAccountSet): Set<string> {
  const errors = set.errlist ?? [];
  return new Set(
    set.accounts.filter((a) => errors.some((e) => e.account_id === a.id || (!e.account_id && e.conn_id !== undefined && e.conn_id === a.conn_id))).map((a) => a.id),
  );
}

/** "www.examplebank.com" or "https://www.examplebank.com/" -> "examplebank.com". */
function institutionDomain(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname.toLowerCase().replace(/^www\./, "");
    return /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host) && !/(^|\.)simplefin\.org$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** Drop U+FFFD left by banks that send non-UTF-8 names (e.g. "Way2Save®" → "Way2Save��"). */
const displayName = (s: string) => s.replace(/\uFFFD/g, "").replace(/\s+/g, " ").trim();

export function normaliseSimplefin(set: SimplefinAccountSet, tz: string): BankAccountData[] {
  const connName = new Map((set.connections ?? []).map((c) => [c.conn_id, c.name]));
  const connUrl = new Map((set.connections ?? []).map((c) => [c.conn_id, c.org_url]));
  return set.accounts
    .filter((a) => a.currency.toUpperCase() === "USD")
    .map((a) => {
      const org = (a.conn_id && connName.get(a.conn_id)) || a.org?.name;
      const name = displayName(a.name);
      return {
        externalKey: a.id,
        name: org && !name.toLowerCase().includes(org.toLowerCase()) ? `${displayName(org)} ${name}` : name,
        domain: institutionDomain(a.org?.domain ?? a.org?.url ?? (a.conn_id ? connUrl.get(a.conn_id) : undefined)),
        kindHint: /credit|card|visa|mastercard|amex/i.test(a.name) ? "credit" : /brokerage|ira|401k|invest|roth/i.test(a.name) ? "investment" : null,
        balance: { amount: M.parse(a.balance), asOf: epochToDate(a["balance-date"], tz) },
        records: (a.transactions ?? [])
          .filter((t) => !t.pending && t.posted > 0)
          .map((t) => ({
            externalId: t.id,
            date: epochToDate(t.posted, tz),
            amount: M.parse(t.amount),
            payee: (t.payee || t.description || "Unknown").trim(),
            memo: t.payee && t.description && t.payee !== t.description ? t.description : (t.memo ?? null),
          })),
      };
    });
}
