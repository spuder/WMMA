/**
 * Share counts: exact to 8 decimals (fractional shares, coins), never floats.
 * In the journal a share count is its own commodity: `12.5 "SPYM" @@ $1000.00`.
 */
const PLACES = 8;
const ONE = 10n ** BigInt(PLACES);
/** hledger-web sends quantities as JSON numbers, so the scaled count must stay a safe integer. */
const MAX_UNITS = BigInt(Number.MAX_SAFE_INTEGER);

export interface Shares {
  symbol: string;
  /** Hundred-millionths of a share. */
  units: bigint;
}

/** Ticker as written on a statement: SPYM, BRK.B. Returns null when it isn't one. */
export function parseSymbol(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().toUpperCase().replace("-", ".") : "";
  return /^[A-Z][A-Z0-9]{0,9}(\.[A-Z]{1,2})?$/.test(s) ? s : null;
}

/** "12.5" or "1,234.567" -> units. Returns null for anything negative, malformed or finer than 8 decimals. */
export function parseShares(v: unknown): bigint | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(String(v ?? "").replace(/,/g, "").trim());
  if (!m || !(m[1] || m[2]) || (m[2] ?? "").length > PLACES) return null;
  const units = BigInt(m[1] || "0") * ONE + BigInt((m[2] ?? "").padEnd(PLACES, "0"));
  return units <= MAX_UNITS ? units : null;
}

export function formatShares(units: bigint): string {
  const abs = units < 0n ? -units : units;
  const frac = (abs % ONE).toString().padStart(PLACES, "0").replace(/0+$/, "");
  return `${units < 0n ? "-" : ""}${abs / ONE}${frac ? `.${frac}` : ""}`;
}

export function unitsFromHledger(q: { decimalMantissa: number; decimalPlaces: number }): bigint {
  const n = BigInt(q.decimalMantissa);
  return q.decimalPlaces <= PLACES ? n * 10n ** BigInt(PLACES - q.decimalPlaces) : n / 10n ** BigInt(q.decimalPlaces - PLACES);
}

/** Approximate worth in cents at a price per share. */
export const worthCents = (units: bigint, price: number): number => Math.round((Number(units) / Number(ONE)) * price * 100);
