/** Correcting subscription detection: shared by the Recurring page and the transaction panel. */
import { useState } from "preact/hooks";
import { api, useApi } from "../api";
import { shortDate } from "./report-kit";
import { toast } from "./ui";

export const FREQ: Record<string, string> = {
  weekly: "Every week",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
  bimonthly: "Every 2 months",
  quarterly: "Quarterly",
  semiannual: "Every 6 months",
  yearly: "Yearly",
};

export type Override = { subscription: boolean; frequency: string | null } | null;

/** Save a correction (null = automatic) and offer to put the previous one back. */
export async function saveSubscription(key: string, next: Override, prev: Override, message: string, onChanged: () => void) {
  const put = (o: Override) => api("/recurring/subscription", { method: "PUT", body: { key, subscription: o?.subscription ?? null, frequency: o?.frequency ?? null } });
  try {
    await put(next);
    toast(message, () => {
      put(prev).then(onChanged, (e: Error) => toast(e.message));
    });
    onChanged();
  } catch (e) {
    toast((e as Error).message);
  }
}

/** The correction that turns a series on or off. Only a real disagreement is stored: otherwise it goes back to automatic. */
export function correction(i: { detected: boolean; subscription_auto: boolean }, on: boolean): Override {
  const auto = i.detected && i.subscription_auto;
  return on === auto ? null : on ? { subscription: true, frequency: null } : { subscription: false, frequency: null };
}

/** Billing frequencies to choose from; `hint` is the one the charge dates point to. */
export function FrequencyList({ hint, onPick }: { hint: string | null; onPick: (frequency: string) => void }) {
  return (
    <div class="list">
      {Object.entries(FREQ).map(([f, label]) => (
        <button class="catbtn" onClick={() => onPick(f)}>
          <span>{label}</span>
          {hint === f && <span class="muted small">Suggested</span>}
        </button>
      ))}
    </div>
  );
}

interface Status {
  key: string | null;
  payee: string;
  count: number;
  subscription: boolean;
  subscription_auto: boolean;
  detected: boolean;
  detected_frequency: string | null;
  suggested_frequency: string | null;
  frequency: string | null;
  next_date: string | null;
  override: Override;
}

/** On/off switch that marks a transaction's merchant as a subscription. Hidden for income, refunds and transfers. */
export function SubscriptionToggle({ id, category }: { id: string; category: string }) {
  const { data: s, reload } = useApi<Status>(`/recurring/subscription?transaction=${encodeURIComponent(id)}`, [category]);
  const [choosing, setChoosing] = useState<string | null>(null);
  if (!s?.key) return null;
  const key = s.key;
  const picking = choosing === id;
  const save = (next: Override, message: string) => {
    setChoosing(null);
    void saveSubscription(key, next, s.override, message, reload);
  };
  const toggle = () => {
    if (picking) setChoosing(null);
    else if (s.subscription) save(correction(s, false), `${s.payee} removed from subscriptions`);
    else if (s.detected) save(correction(s, true), `${s.payee} marked as a subscription`);
    else setChoosing(id); // no schedule to follow: ask for one first
  };
  return (
    <div class="card flat stack" style={{ gap: 8 }}>
      <label class="switch-row" style={{ margin: 0, justifyContent: "space-between" }}>
        <span>
          <span class="upper">Subscription</span>
          <br />
          <span class="muted small">
            {s.subscription && s.frequency ? `${FREQ[s.frequency]} · next ${shortDate(s.next_date)}` : `Applies to ${s.count === 1 ? "this and future charges" : `all ${s.count} charges`} from ${s.payee}`}
          </span>
        </span>
        <input type="checkbox" aria-label={`${s.payee} is a subscription`} checked={s.subscription || picking} onChange={toggle} />
      </label>
      {picking ? (
        <>
          <strong>How often does it bill?</strong>
          <FrequencyList
            hint={s.suggested_frequency}
            // Keep following the detected schedule unless a different one was picked.
            onPick={(f) => save({ subscription: true, frequency: f === s.detected_frequency ? null : f }, `${s.payee}: ${FREQ[f]!.toLowerCase()} subscription`)}
          />
        </>
      ) : (
        s.subscription && (
          <button class="linkbtn" style={{ alignSelf: "flex-start", padding: 0 }} onClick={() => setChoosing(id)}>
            Change frequency
          </button>
        )
      )}
    </div>
  );
}
