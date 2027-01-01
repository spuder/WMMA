import { ACCOUNT_KINDS, ENTITY_TYPES, nowIso, type AccountKind, type EntityType } from "../db";
import type { HledgerTransaction } from "../hledger/web";
import * as M from "../money";
import type { Money } from "../money";
import { accountSegment, KIND_PREFIX, slugify, uniqueSlug } from "../naming";
import { ServiceError, type ServiceContext } from "./context";
import { holdingsView } from "./holdings";
import { accountLogo, logoStatus } from "./logos";

export interface AccountRow {
  slug: string;
  name: string;
  hledger_account: string;
  kind: AccountKind;
  default_entity: string;
  simplefin_id: string | null;
  website_url: string | null;
  /** Institution website used for the account's logo (from SimpleFIN or set by hand). */
  logo_domain: string | null;
  /** JSON-encoded AssetDetails for vehicle / real_estate / other_asset accounts. */
  details: string | null;
  /** The loan or mortgage owed against this asset, if any. */
  linked_loan: string | null;
  status: "open" | "closed";
  created_at: string;
}

export interface EntityRow {
  slug: string;
  name: string;
  type: EntityType;
  status: "active" | "archived";
  created_at: string;
  color: string | null;
}

const ENTITY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function getEntity(ctx: ServiceContext, slug: string): EntityRow | null {
  return ctx.db.query("SELECT * FROM entities WHERE slug = ?").get(slug) as EntityRow | null;
}

/** Return the entity, creating it (type `personal` unless given) if it doesn't exist. */
export function ensureEntity(ctx: ServiceContext, slug: string, type: EntityType = "personal"): { entity: EntityRow; created: boolean } {
  if (!ENTITY_SLUG_RE.test(slug)) throw new ServiceError(`invalid entity slug ${JSON.stringify(slug)}`);
  if (!ENTITY_TYPES.includes(type)) throw new ServiceError(`invalid entity type ${JSON.stringify(type)}`);
  const existing = getEntity(ctx, slug);
  if (existing) return { entity: existing, created: false };
  ctx.db
    .query("INSERT INTO entities (slug, name, type, created_at) VALUES (?, ?, ?, ?)")
    .run(slug, slug, type, nowIso());
  return { entity: getEntity(ctx, slug)!, created: true };
}

export function getAccount(ctx: ServiceContext, slug: string): AccountRow | null {
  return ctx.db.query("SELECT * FROM accounts WHERE slug = ?").get(slug) as AccountRow | null;
}

export function listAccounts(ctx: ServiceContext): AccountRow[] {
  return ctx.db.query("SELECT * FROM accounts ORDER BY hledger_account").all() as AccountRow[];
}

export function findAccountBySource(ctx: ServiceContext, source: string, sourceAccountId: string): AccountRow | null {
  return ctx.db
    .query("SELECT a.* FROM accounts a JOIN account_sources s ON s.account_slug = a.slug WHERE s.source = ? AND s.source_account_id = ?")
    .get(source, sourceAccountId) as AccountRow | null;
}

export function linkAccountSource(ctx: ServiceContext, source: string, sourceAccountId: string, slug: string): void {
  ctx.db
    .query("INSERT OR REPLACE INTO account_sources (source, source_account_id, account_slug) VALUES (?, ?, ?)")
    .run(source, sourceAccountId, slug);
}

export function createAccount(
  ctx: ServiceContext,
  input: { name: string; kind: AccountKind; entity: string; websiteUrl?: string | null; status?: "open" | "closed"; prefix?: string },
): AccountRow {
  if (!ACCOUNT_KINDS.includes(input.kind)) throw new ServiceError(`invalid account kind ${JSON.stringify(input.kind)}`);
  if (!getEntity(ctx, input.entity)) throw new ServiceError(`unknown entity ${JSON.stringify(input.entity)}`, 404);
  const taken = (s: string) => ctx.db.query("SELECT 1 FROM accounts WHERE slug = ?").get(s) !== null;
  const slug = uniqueSlug(slugify(input.name), taken);
  const base = `${input.prefix ?? KIND_PREFIX[input.kind]}:${accountSegment(input.name)}`;
  const hTaken = (h: string) => ctx.db.query("SELECT 1 FROM accounts WHERE hledger_account = ?").get(h) !== null;
  let hledgerAccount = base;
  for (let i = 2; hTaken(hledgerAccount); i++) hledgerAccount = `${base}${i}`;
  ctx.db
    .query("INSERT INTO accounts (slug, name, hledger_account, kind, default_entity, status, created_at, website_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(slug, input.name, hledgerAccount, input.kind, input.entity, input.status ?? "open", nowIso(), input.websiteUrl ?? null);
  return getAccount(ctx, slug)!;
}

/** Sum postings per hledger account (exact account names, no subaccount rollup). */
export function balancesFrom(txns: HledgerTransaction[]): Map<string, Money> {
  const out = new Map<string, Money>();
  for (const t of txns) {
    for (const p of t.tpostings) {
      for (const a of p.pamount) {
        if (a.acommodity !== "$") continue;
        out.set(p.paccount, M.add(out.get(p.paccount) ?? M.ZERO, M.fromHledgerQuantity(a.aquantity)));
      }
    }
  }
  return out;
}

export async function listAccountsWithBalances(ctx: ServiceContext) {
  const txns = await ctx.hledger.transactions();
  const balances = balancesFrom(txns);
  const contributions = new Map<string, Money>();
  for (const txn of txns) {
    const kind = new Map(txn.ttags).get("kind");
    if (kind !== "transfer" && kind !== "contribution") continue;
    for (const posting of txn.tpostings) {
      for (const amount of posting.pamount) {
        if (amount.acommodity !== "$" || amount.aquantity.decimalMantissa <= 0) continue;
        contributions.set(posting.paccount, M.add(contributions.get(posting.paccount) ?? M.ZERO, M.fromHledgerQuantity(amount.aquantity)));
      }
    }
  }
  const valued = new Map(
    (ctx.db.query("SELECT account_slug, MAX(as_of) AS as_of FROM balance_snapshots WHERE source = 'valuation' GROUP BY account_slug").all() as Array<{ account_slug: string; as_of: string }>).map((r) => [r.account_slug, r.as_of]),
  );
  const held = holdingsView(ctx, txns);
  const withStatus = logoStatus(ctx);
  return listAccounts(ctx).map((a) => {
    const h = held.get(a.hledger_account);
    // Share accounts show today's estimate; the ledger only knows what the shares cost.
    const b = h && h.worthCents !== null ? M.cents(h.worthCents) : (balances.get(a.hledger_account) ?? M.ZERO);
    const contributed = contributions.get(a.hledger_account) ?? M.ZERO;
    let details: unknown = null;
    try {
      details = a.details ? JSON.parse(a.details) : null;
    } catch {
      // unreadable details are reported as none
    }
    return { ...a, details, logo: withStatus(accountLogo(a)), balance_cents: M.toCents(b), balance: M.format(b), contributed_cents: M.toCents(contributed),
      /** Date of the last value (or share count) entered by hand, if any. */
      value_as_of: h?.asOf ?? valued.get(a.slug) ?? null,
      /** Shares held, for accounts tracked that way; `balance` is then an estimate, unless a price is missing (then it is cost). */
      holdings: h?.holdings ?? null,
      cost_cents: h?.ledgerCents ?? null,
    };
  });
}
