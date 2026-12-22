import type { DbEngine, SslMode } from "./types";

/** An engine-specific setting, stored in `DbProfile.options[key]`. */
export interface EngineField {
  key: string;
  label: string;
  /** "text" (default) or "checkbox" (stored as "1" when ticked). */
  type?: "text" | "checkbox";
  placeholder?: string;
  hint?: string;
}

export interface EngineUi {
  id: DbEngine;
  label: string;
  defaultPort: number;
  /** Database name used when the field is left empty (shown as placeholder). */
  databasePlaceholder: string;
  usernamePlaceholder: string;
  /** The database is a file, on this computer or fetched from an SSH host. */
  file?: boolean;
  /** TLS modes this engine supports; empty hides the TLS setting. */
  sslModes: SslMode[];
  extraFields: EngineField[];
  /** Starter text for a new query editor. */
  sampleQuery: string;
}

/**
 * Frontend side of the engine registry (backend: `db/registry.rs`).
 * Adding an engine = one entry here + one driver in the backend.
 */
export const DB_ENGINES: Record<DbEngine, EngineUi> = {
  postgres: {
    id: "postgres",
    label: "PostgreSQL",
    defaultPort: 5432,
    databasePlaceholder: "same as user",
    usernamePlaceholder: "postgres",
    sslModes: ["disable", "prefer", "require", "verify-full"],
    extraFields: [
      { key: "application_name", label: "Application name", placeholder: "Shellport", hint: "Shown in pg_stat_activity" },
      {
        key: "pooler",
        label: "Behind a connection pooler (transaction mode)",
        type: "checkbox",
        hint: "For PgBouncer or Supabase's pooler on port 6543. Avoids prepared statements; values then show as text. Shellport also switches automatically if it detects one.",
      },
    ],
    sampleQuery: "SELECT now(), current_user, version();",
  },
  mysql: {
    id: "mysql",
    label: "MySQL / MariaDB",
    defaultPort: 3306,
    databasePlaceholder: "optional",
    usernamePlaceholder: "root",
    sslModes: ["disable", "prefer", "require", "verify-full"],
    extraFields: [],
    sampleQuery: "SELECT now(), current_user(), version();",
  },
  sqlite: {
    id: "sqlite",
    label: "SQLite",
    defaultPort: 0,
    file: true,
    databasePlaceholder: "",
    usernamePlaceholder: "",
    sslModes: [],
    extraFields: [],
    sampleQuery: "SELECT name, type FROM sqlite_master;",
  },
};

export const SSL_LABELS: Record<SslMode, string> = {
  disable: "Disable (no TLS)",
  prefer: "Prefer (TLS if offered, not verified)",
  require: "Require (TLS, not verified)",
  "verify-full": "Verify full (TLS, verified certificate)",
};
