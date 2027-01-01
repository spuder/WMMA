import type { Database } from "bun:sqlite";
import type { AuditLog } from "../audit";
import type { Config } from "../config";
import type { HledgerWebClient } from "../hledger/web";
import type { JournalStore } from "../journal/store";
import type { JevClient } from "../jev";
import type { LogoFetcher } from "../logos/fetch";
import type { SecretStore } from "../secrets";

/** Everything the service layer needs. REST and MCP both call services with this. */
export interface ServiceContext {
  config: Config;
  db: Database;
  store: JournalStore;
  hledger: HledgerWebClient;
  audit: AuditLog;
  /** null/undefined when no Jev key is configured. */
  jev?: JevClient | null;
  secrets?: SecretStore;
  /** Outbound fetch for merchant logos; tests replace it. Defaults to a public-hosts-only fetch. */
  logoFetcher?: LogoFetcher;
  /** Outbound fetch for share prices; tests replace it. */
  priceFetch?: typeof fetch;
}

export class ServiceError extends Error {
  override name = "ServiceError";
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422 | 429 | 502 = 400,
  ) {
    super(message);
  }
}
