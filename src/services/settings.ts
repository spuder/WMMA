/** Non-secret settings (SQLite) and the UI-settable Jev key (encrypted file). */
import { JevClient } from "../jev";
import { SecretsError } from "../secrets";
import { claimAccessUrl } from "../importers/simplefin";
import { ServiceError, type ServiceContext } from "./context";
import { resetGuardForNewConnection, SIMPLEFIN_GUARD } from "./simplefin-guard";

/** Settings the UI may change. Internal bookkeeping keys (e.g. simplefin.last_sync) are read-only. */
const WRITABLE = /^ui\.[a-z0-9_.-]{1,64}$/;

export interface SettingsView {
  settings: Record<string, string>;
  jev: { configured: boolean; source: "env" | "ui" | null; canStoreInUi: boolean };
  simplefin: { configured: boolean; source: "ui" | null; canStoreInUi: boolean; accountsConfigured: boolean };
}

export async function getSettings(ctx: ServiceContext): Promise<SettingsView> {
  const rows = ctx.db.query("SELECT key, value FROM settings ORDER BY key").all() as Array<{ key: string; value: string }>;
  let uiKey: string | null = null;
  let simplefinUrl: string | null = null;
  try {
    uiKey = (await ctx.secrets?.get("jev_api_key")) ?? null;
    simplefinUrl = (await ctx.secrets?.get("simplefin_access_url")) ?? null;
  } catch {
    // unreadable secrets file: report as not configured from the UI
  }
  return {
    // The cached SimpleFIN account list and request log are served by /simplefin/status, not with every settings read.
    settings: Object.fromEntries(rows.filter((r) => r.key !== "simplefin.accounts_snapshot" && r.key !== SIMPLEFIN_GUARD).map((r) => [r.key, r.value])),
    jev: {
      configured: Boolean(ctx.config.jev.apiKey || uiKey),
      source: ctx.config.jev.apiKey ? "env" : uiKey ? "ui" : null,
      canStoreInUi: Boolean(ctx.secrets?.enabled),
    },
    simplefin: {
      configured: Boolean(simplefinUrl),
      source: simplefinUrl ? "ui" : null,
      canStoreInUi: Boolean(ctx.secrets?.enabled),
      accountsConfigured: rows.some((r) => r.key === "simplefin.account_mappings"),
    },
  };
}

function checkedSettings(settings: unknown): Record<string, string | null> {
  if (typeof settings !== "object" || settings === null) throw new ServiceError("settings must be an object");
  for (const [k, v] of Object.entries(settings)) {
    if (!WRITABLE.test(k)) throw new ServiceError(`setting ${JSON.stringify(k)} is not writable (allowed: ui.*)`);
    if (v !== null && !(typeof v === "string" && v.length <= 4096)) throw new ServiceError(`setting ${k} must be a string (max 4096 chars) or null`);
  }
  return settings as Record<string, string | null>;
}

export function jevFromConfig(ctx: ServiceContext, key: string | null): JevClient | null {
  return key ? new JevClient({ apiKey: key, baseUrl: ctx.config.jev.baseUrl, model: ctx.config.jev.model, timeoutMs: ctx.config.jev.timeoutMs }) : null;
}

export async function putSettings(
  ctx: ServiceContext,
  actor: string,
  input: { settings?: Record<string, unknown>; jevApiKey?: string | null; simplefinSetupToken?: string; simplefinDisconnect?: boolean },
): Promise<SettingsView> {
  // Validate everything (including the network claim) before writing anything,
  // so a rejected request never leaves a half-applied, unaudited change behind.
  const settingsEntries = input.settings === undefined ? [] : Object.entries(checkedSettings(input.settings));
  let jevKey: string | null | undefined;
  if (input.jevApiKey !== undefined) {
    if (ctx.config.jev.apiKey) throw new ServiceError("JEV_API_KEY is set in the environment, which takes precedence; change it there", 409);
    if (input.jevApiKey !== null && (typeof input.jevApiKey !== "string" || input.jevApiKey.trim().length < 8)) throw new ServiceError("jevApiKey looks too short");
    if (!ctx.secrets) throw new ServiceError("secret storage is not available", 422);
    jevKey = input.jevApiKey === null ? null : input.jevApiKey.trim();
  }
  if (input.simplefinSetupToken !== undefined && input.simplefinDisconnect) {
    throw new ServiceError("Connect or disconnect SimpleFIN in one request, not both");
  }
  if ((input.simplefinSetupToken !== undefined || input.simplefinDisconnect) && !ctx.secrets?.enabled) {
    throw new ServiceError("encrypted secret storage is not available", 422);
  }
  const simplefinUrl =
    input.simplefinSetupToken !== undefined ? await claimAccessUrl(input.simplefinSetupToken) : input.simplefinDisconnect ? null : undefined;

  const before = await getSettings(ctx);
  try {
    if (jevKey !== undefined) await ctx.secrets!.set("jev_api_key", jevKey);
    if (simplefinUrl !== undefined) await ctx.secrets!.set("simplefin_access_url", simplefinUrl);
  } catch (e) {
    if (e instanceof SecretsError) throw new ServiceError(e.message, 422);
    throw e;
  }
  if (jevKey !== undefined) ctx.jev = jevFromConfig(ctx, jevKey);
  // A new connection starts with nothing synced.
  if (simplefinUrl !== undefined) {
    ctx.db.query("DELETE FROM settings WHERE key = ?").run("simplefin.last_sync");
    resetGuardForNewConnection(ctx);
  }
  if (settingsEntries.length) {
    const put = ctx.db.query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
    const del = ctx.db.query("DELETE FROM settings WHERE key = ?");
    ctx.db.transaction(() => {
      for (const [k, v] of settingsEntries) v === null ? del.run(k) : put.run(k, v);
    })();
  }
  const after = await getSettings(ctx);
  // The key itself is never logged.
  await ctx.audit.append({
    actor,
    operation: "settings.put",
    inputs: {
      settings: input.settings,
      jevApiKey: input.jevApiKey === undefined ? undefined : input.jevApiKey === null ? "(removed)" : "(set)",
      simplefinSetupToken: input.simplefinSetupToken === undefined ? undefined : "(claimed)",
      simplefinDisconnect: input.simplefinDisconnect || undefined,
    },
    before,
    after,
  });
  return after;
}
