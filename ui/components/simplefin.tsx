import { useEffect, useRef, useState } from "preact/hooks";
import { api, dataChanged, useApi } from "../api";
import { useApp } from "../app";
import { Icon, Sheet, toast } from "./ui";

export type SimplefinMapping = { skip?: boolean; entity?: string; kind?: string; slug?: string | undefined };

export type SfAccount = { id: string; name: string; domain: string | null; kindHint: string | null; balance_cents: number | null; asOf: string | null; linkedAccountSlug: string | null };
export type SfStatus = {
  configured: boolean;
  lastSync: string | null;
  schedule: { cron: string; tz: string };
  snapshotAt: string | null;
  accounts: SfAccount[];
  mappings: Record<string, SimplefinMapping>;
  manualSync: { availableAt: string | null; reason: "cooldown" | "limit" | "paused" | null; requests24h: number; limit: number };
  lastErrors: string[];
};

/** "3 hours ago", "yesterday", "Nov 2". */
export function ago(iso: string | null): string {
  if (!iso) return "never";
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  if (s < 172800) return "yesterday";
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Why a manual sync isn't allowed yet, or null when it is. */
export function syncBlocked(s: SfStatus | null): string | null {
  const at = s?.manualSync.availableAt;
  if (!s || !at) return null;
  const ms = Date.parse(at) - Date.now();
  if (ms <= 0) return null;
  const when = ms < 3_600_000 ? `in ${Math.ceil(ms / 60_000)} min` : `at ${new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  if (s.manualSync.reason === "limit") return `Daily limit reached, try again ${when}`;
  if (s.manualSync.reason === "paused") return `Paused by SimpleFIN, try again ${when}`;
  return `Sync again ${when}`;
}

/** Re-render twice a minute so "4 min ago" and the next allowed sync stay true. */
export function useMinuteTick(): void {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
}

type SyncResult = { added: number; needsReview: number; errors: string[] };

export function syncSummary(r: SyncResult): string {
  const parts = [r.added ? `${r.added} new transaction${r.added === 1 ? "" : "s"}` : null, r.needsReview ? `${r.needsReview} possible duplicate${r.needsReview === 1 ? "" : "s"} to check in Imports` : null].filter(Boolean);
  if (parts.length) return parts.join(" · ");
  return r.errors.length ? "No new transactions. SimpleFIN reported a problem." : "No new transactions. SimpleFIN updates from your bank about once a day.";
}

/** Ask for a sync now. `onSynced` runs after one that worked. `ready` is false until SimpleFIN is connected with an account on. */
export function useSimplefinSync(onSynced: () => void) {
  const status = useApi<SfStatus>("/simplefin/status");
  const [syncing, setSyncing] = useState(false);
  const running = useRef(false);
  const done = useRef(onSynced);
  done.current = onSynced; // the page's filters may change while a sync runs
  useMinuteTick();
  // A home-screen app resumes hours later without reloading, when the count and times are out of date.
  useEffect(() => {
    const on = () => document.visibilityState === "visible" && status.reload();
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  // Keep showing the last known state if one refresh of it fails.
  const last = useRef<SfStatus | null>(null);
  if (status.data) last.current = status.data;
  const s = last.current;
  const blocked = syncBlocked(s);
  const sync = async () => {
    if (running.current) return;
    if (blocked) return toast(blocked);
    running.current = true;
    setSyncing(true);
    try {
      toast(syncSummary(await api<SyncResult>("/sync/simplefin", { body: {} })));
      dataChanged(); // includes the status above
      done.current();
    } catch (e) {
      toast((e as Error).message);
      status.reload();
    } finally {
      running.current = false;
      setSyncing(false);
    }
  };
  return { status: s, ready: Boolean(s?.configured && Object.values(s.mappings).some((m) => !m.skip)), syncing, blocked, sync };
}

/** How many of today's syncs are left, what is holding the next one back, and why there is a limit. */
export function SyncQuota({ status, blocked }: { status: SfStatus; blocked: string | null }) {
  const [open, setOpen] = useState(false);
  const { requests24h, limit } = status.manualSync;
  const left = Math.max(0, limit - requests24h);
  return (
    <div class="sync-quota small">
      <div class="sync-left">
        <span><strong class="num">{left} of {limit}</strong> daily syncs remaining</span>
        {blocked && <span class="muted">{blocked}</span>}
      </div>
      <button class="btn ghost" onClick={() => setOpen(true)} aria-label="Why is there a sync limit?">
        <span class="tiny-ico"><Icon.info /></span>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Why is there a limit?">
        <div class="stack sync-why">
          <p><strong>The daily limit comes from SimpleFIN, not WMMA.</strong> SimpleFIN is the service that connects to your banks. It allows about 24 requests a day and can disconnect apps that keep going over.</p>
          <p>WMMA stops at {limit} to stay safely under that, automatic syncs included, and waits 15 minutes between manual syncs.</p>
          <p>You've used <strong>{requests24h}</strong> in the last 24 hours. That includes automatic syncs, failed ones and account list refreshes. Each one comes back 24 hours after it was used.</p>
          <p class="muted">Syncing more often rarely finds more: SimpleFIN gets new transactions from your bank about once a day.</p>
        </div>
      </Sheet>
    </div>
  );
}

/** What SimpleFIN reported last time, in its own words, until a request comes back clean. */
export function SimplefinProblems({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <div class="error" role="alert">
      <strong>SimpleFIN reported a problem</strong>
      {errors.map((e) => (
        <div>{e.replace(/^(gen|con|act)\.[\w.]*: /, "")}</div>
      ))}
      {errors.some((e) => e.startsWith("con.")) && (
        <a href="https://beta-bridge.simplefin.org/my-account" target="_blank" rel="noreferrer" style={{ textDecoration: "underline" }}>
          Reconnect in SimpleFIN ↗
        </a>
      )}
    </div>
  );
}

/** Running from the home screen, where the browser has no pull-to-reload of its own. */
const isInstalled = () => (navigator as { standalone?: boolean }).standalone === true || window.matchMedia("(display-mode: standalone)").matches;
const PULL_TRIGGER = 70;

/**
 * Pull down at the top of the page to sync. Only in the installed app: in a
 * browser tab the same gesture already reloads the page. Listeners are passive,
 * so scrolling is never held up.
 */
export function PullToSync({ onPull, busy }: { onPull: () => void; busy: boolean }) {
  const [pull, setPull] = useState(0);
  const latest = useRef({ onPull, busy });
  latest.current = { onPull, busy };
  useEffect(() => {
    if (!isInstalled()) return;
    const root = document.documentElement;
    const overscroll = root.style.overscrollBehaviorY;
    root.style.overscrollBehaviorY = "contain"; // Android's installed apps do have a native pull-to-reload
    let start: { x: number; y: number } | null = null;
    let distance = 0;
    const set = (d: number) => setPull((distance = d));
    const cancel = () => {
      start = null;
      if (distance) set(0);
    };
    const down = (e: TouchEvent) => {
      const el = e.target as Element | null;
      cancel();
      if (e.touches.length !== 1 || window.scrollY > 0 || latest.current.busy) return;
      if (el?.closest?.("input, .sheet, .scrim, .cellmenu-pop, .bottomnav") || document.querySelector(".sheet")) return;
      start = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
    };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const dx = Math.abs(e.touches[0]!.clientX - start.x);
      const dy = e.touches[0]!.clientY - start.y;
      // A sideways swipe (the filter chips), a second finger or a normal scroll isn't a pull.
      if (e.touches.length !== 1 || window.scrollY > 0 || (!distance && (dy < 0 || dx > Math.abs(dy)))) return cancel();
      set(Math.min(100, Math.max(0, (dy - 10) / 2)));
    };
    const up = () => {
      const fire = start && distance >= PULL_TRIGGER;
      cancel();
      if (fire) latest.current.onPull();
    };
    const passive = { passive: true } as const;
    window.addEventListener("touchstart", down, passive);
    window.addEventListener("touchmove", move, passive);
    window.addEventListener("touchend", up, passive);
    window.addEventListener("touchcancel", cancel, passive);
    return () => {
      root.style.overscrollBehaviorY = overscroll;
      window.removeEventListener("touchstart", down);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", up);
      window.removeEventListener("touchcancel", cancel);
    };
  }, []);
  if (!pull) return null;
  return (
    <div class={`pull-sync${pull >= PULL_TRIGGER ? " ready" : ""}`} style={{ transform: `translate(-50%, ${pull}px)`, opacity: Math.min(1, pull / 40) }} aria-hidden="true">
      <span class="tiny-ico" style={{ transform: `rotate(${pull * 3}deg)` }}><Icon.refresh /></span>
      {pull >= PULL_TRIGGER ? "Release to sync" : "Pull to sync"}
    </div>
  );
}

export const ACCOUNT_KINDS: Array<[string, string]> = [
  ["bank", "Cash · checking or savings"],
  ["credit", "Credit card"],
  ["investment", "Investment"],
  ["loan", "Loan"],
];

const PROFILE_TYPES: Array<[string, string]> = [
  ["schedule_c", "Business · Schedule C"],
  ["s_corp_1120s", "Business · S corp"],
  ["partnership_1065", "Business · Partnership"],
  ["schedule_e", "Rental · Schedule E"],
  ["personal", "Personal profile"],
];

/**
 * Ask SimpleFIN for its current account list (one request against its daily quota).
 * The server keeps the result as a snapshot that /simplefin/status serves from then on.
 */
export async function refreshSimplefinAccounts(): Promise<number> {
  const r = await api<{ accounts: unknown[] }>("/simplefin/accounts");
  return r.accounts.length;
}

type LinkAccount = { id: string; name: string; kindHint: string | null; linkedAccountSlug: string | null };
type ExistingAccount = { slug: string; name: string; default_entity: string; status?: string };

/**
 * Connect one SimpleFIN account: which profile owns it, and whether it feeds a new
 * WMMA account or an existing one. Closing (Esc, scrim, Cancel) leaves it off.
 */
export function SimplefinLinkSheet({
  account,
  mapping,
  existingAccounts,
  takenSlugs,
  editing,
  onClose,
  onSave,
}: {
  account: LinkAccount;
  mapping: SimplefinMapping | undefined;
  existingAccounts: ExistingAccount[];
  /** WMMA accounts already fed by a different SimpleFIN account. */
  takenSlugs: Set<string>;
  /** True when changing an account that already syncs (vs. switching one on). */
  editing: boolean;
  onClose: () => void;
  onSave: (mapping: SimplefinMapping) => Promise<void>;
}) {
  const { entities, reloadEntities } = useApp();
  const [profiles, setProfiles] = useState(entities.filter((e) => e.status === "active"));
  const linked = existingAccounts.find((a) => a.slug === account.linkedAccountSlug);
  const [slug, setSlug] = useState<string>(mapping?.slug ?? account.linkedAccountSlug ?? "");
  const [entity, setEntity] = useState<string>(
    mapping?.entity || linked?.default_entity || profiles.find((e) => e.type === "personal")?.slug || profiles[0]?.slug || "",
  );
  const [kind, setKind] = useState<string>(mapping?.kind ?? account.kindHint ?? "bank");
  const [adding, setAdding] = useState(profiles.length === 0);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState("schedule_c");
  const [busy, setBusy] = useState(false);

  const createProfile = async () => {
    if (!newName.trim()) return;
    setBusy(true);
    try {
      const profile = await api<{ slug: string; name: string; type: string; status: string }>("/entities", { body: { name: newName.trim(), type: newType } });
      setProfiles((current) => [...current, profile as any]);
      setEntity(profile.slug);
      setNewName("");
      setAdding(false);
      reloadEntities();
      toast(`${profile.name} added`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      await onSave({ ...(slug ? { slug } : {}), entity, kind, skip: false });
    } finally {
      setBusy(false);
    }
  };
  const pickExisting = (value: string) => {
    setSlug(value);
    const target = existingAccounts.find((a) => a.slug === value);
    if (target) setEntity(target.default_entity);
  };

  return (
    <Sheet open onClose={onClose} title={editing ? "Edit synced account" : "Sync this account"}>
      <div class="stack">
        <div class="card flat" style={{ background: "var(--surface-2)" }}>
          <strong>{account.name}</strong>
        </div>
        <div class="field">
          <label>Add as</label>
          {account.linkedAccountSlug ? (
            <div class="muted small">Linked to {linked?.name ?? "an existing WMMA account"}.</div>
          ) : (
            <select class="input" value={slug} onChange={(e) => pickExisting((e.target as HTMLSelectElement).value)}>
              <option value="">Create a new account</option>
              {existingAccounts.map((existing) => {
                const taken = takenSlugs.has(existing.slug);
                return (
                  <option value={existing.slug} disabled={taken}>
                    {existing.name} · {profiles.find((p) => p.slug === existing.default_entity)?.name ?? existing.default_entity}
                    {taken ? " (already linked)" : ""}
                  </option>
                );
              })}
            </select>
          )}
        </div>
        <div class="field">
          <label>Belongs to</label>
          <select
            class="input"
            value={adding ? "__new__" : entity}
            onChange={(e) => {
              const value = (e.target as HTMLSelectElement).value;
              if (value === "__new__") setAdding(true);
              else {
                setAdding(false);
                setEntity(value);
              }
            }}
          >
            {profiles.length === 0 && <option value="" disabled>Choose profile</option>}
            {profiles.map((p) => <option value={p.slug}>{p.name}</option>)}
            <option value="__new__">＋ New business or personal profile</option>
          </select>
          {adding && (
            <div class="card flat stack" style={{ marginTop: 8, gap: 8, background: "var(--surface-2)" }}>
              <input class="input" value={newName} onInput={(e) => setNewName((e.target as HTMLInputElement).value)} placeholder="Business name" autoFocus />
              <select class="input" value={newType} onChange={(e) => setNewType((e.target as HTMLSelectElement).value)}>
                {PROFILE_TYPES.map(([value, label]) => <option value={value}>{label}</option>)}
              </select>
              <div class="row">
                <button class="btn primary small" disabled={!newName.trim() || busy} onClick={createProfile}>Add and select</button>
                {profiles.length > 0 && <button class="btn ghost small" disabled={busy} onClick={() => setAdding(false)}>Cancel</button>}
              </div>
            </div>
          )}
        </div>
        {!slug && !account.linkedAccountSlug && (
          <div class="field">
            <label>Account type</label>
            <select class="input" value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value)}>
              {ACCOUNT_KINDS.map(([value, label]) => <option value={value}>{label}</option>)}
            </select>
          </div>
        )}
        <div class="spread">
          <button class="btn ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button class="btn primary" disabled={busy || adding || !entity} onClick={save}>
            {busy ? "Saving…" : editing ? "Save" : "Turn on sync"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
