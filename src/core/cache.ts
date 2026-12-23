/**
 * Cache interface + backends.
 *
 * The interface is what the rest of the library depends on; backends are
 * swappable. Two ship: the in-memory `LRUBackend` (dies with the process) and
 * the persistent `SQLiteBackend` (survives restarts).
 *
 * better-sqlite3 is a native module, so it's loaded lazily — only when the
 * sqlite backend is actually constructed. That keeps `LRUBackend`-only
 * consumers from paying for (or being broken by) a native binding they never
 * use, and lets `createCache` fall back to LRU if the binding fails to load.
 */

import { createRequire } from "node:module";
import { LRUCache } from "lru-cache";
import type SqliteDatabase from "better-sqlite3";
import { DAY_MS } from "./time.js";
import type { FulltextData, Article } from "./types.js";

/** Full texts expire after 30 days — the paper is stable but resolved OA URLs rot. */
export const FULLTEXT_TTL_MS = 30 * DAY_MS;

/**
 * Summaries expire after 7 days. Abstracts don't change, but a summary's
 * metadata does: NLM adds publication types and MeSH when it indexes a record,
 * and retractions, expressions of concern and errata can arrive at any time.
 * A cached summary must not hide a retraction for long.
 */
export const SUMMARY_TTL_MS = 7 * DAY_MS;

/** Entries a memory backend keeps per store when no `max` is given. */
const DEFAULT_MAX_ENTRIES = 200;
/** The file a SQLite backend opens when no `path` is given. */
const DEFAULT_SQLITE_PATH = "./pubmed-cache.db";

/**
 * Where the library keeps what it fetched. What it stores changes between versions (see
 * {@link CACHE_FORMAT_VERSION}): a persistent implementation should keep each version's entries
 * apart, in its keys or tables, as {@link SQLiteBackend} does.
 */
export interface Cache {
  /** Returns a cached summary, or null on a miss or if older than {@link SUMMARY_TTL_MS}. */
  getSummary(id: string): Article | null;
  setSummary(id: string, article: Article): void;
  getAbstract(id: string): string | null;
  setAbstract(id: string, abstract: string): void;
  /** Returns a cached full text, or null on a miss or if older than {@link FULLTEXT_TTL_MS}. */
  getFulltext(id: string): FulltextData | null;
  setFulltext(id: string, data: FulltextData): void;
}

export type CacheBackend = "memory" | "sqlite";

export interface CacheOptions {
  backend: CacheBackend;
  /** Max entries per store for the memory backend. Default 200. */
  max?: number;
  /** Filesystem path for the sqlite backend. Use ":memory:" for an ephemeral DB. Default "./pubmed-cache.db". */
  path?: string;
}

/**
 * In-memory LRU cache. Dies with the process — right for short-lived agent
 * sessions. Abstracts never expire; summaries expire after {@link SUMMARY_TTL_MS}
 * (a server can run for days) and full texts after {@link FULLTEXT_TTL_MS}.
 */
export class LRUBackend implements Cache {
  private readonly summaries: LRUCache<string, Article>;
  private readonly abstracts: LRUCache<string, string>;
  private readonly fulltexts: LRUCache<string, FulltextData>;

  constructor(max = DEFAULT_MAX_ENTRIES) {
    this.summaries = new LRUCache({ max, ttl: SUMMARY_TTL_MS });
    this.abstracts = new LRUCache({ max });
    // The LRU's own TTL evicts stale entries; getFulltext double-checks fetchedAt
    // so a caller-supplied stale timestamp is also honored.
    this.fulltexts = new LRUCache({ max, ttl: FULLTEXT_TTL_MS });
  }

  getSummary(id: string): Article | null {
    return this.summaries.get(id) ?? null;
  }

  setSummary(id: string, article: Article): void {
    this.summaries.set(id, article);
  }

  getAbstract(id: string): string | null {
    return this.abstracts.get(id) ?? null;
  }

  setAbstract(id: string, abstract: string): void {
    this.abstracts.set(id, abstract);
  }

  getFulltext(id: string): FulltextData | null {
    const data = this.fulltexts.get(id);
    if (!data) return null;
    if (Date.now() - data.fetchedAt > FULLTEXT_TTL_MS) {
      this.fulltexts.delete(id);
      return null;
    }
    return data;
  }

  setFulltext(id: string, data: FulltextData): void {
    this.fulltexts.set(id, data);
  }
}

/** A cache that stores nothing — useful for tests or explicit opt-out. */
export class NullCache implements Cache {
  getSummary(): Article | null {
    return null;
  }
  setSummary(): void {}
  getAbstract(): string | null {
    return null;
  }
  setAbstract(): void {}
  getFulltext(): FulltextData | null {
    return null;
  }
  setFulltext(): void {}
}

// ─── SQLite backend ─────────────────────────────────────────────

/**
 * The version of what the cache stores. The SQLite backend keeps each version's entries in tables
 * of their own (`abstracts_v1`) and empties older versions' tables when it opens a file: abstracts
 * never expire, so text parsed by an older version would otherwise be served for good. An older
 * version still running on the same file goes on writing to its own tables, which this one never reads.
 *
 * 1 (0.6.1): PubMed abstracts lost the text of inline markup and kept character references;
 * Europe PMC titles and abstracts carried HTML; Europe PMC full texts could end in an empty
 * References heading. Up to 0.6.0 the tables had no version in their names.
 * 2 (0.8.0): ChinaXiv and RussiaRxiv summaries held author lists as one joined string with
 * affiliation markers, and search previews cut at 500 characters carried no `abstractTruncated`;
 * PubMed and Europe PMC summaries of earlier versions lack the `UpdateOf` links (a published article's
 * preprint or earlier version, see `CORRECTION_TYPES` in types.ts).
 * 3 (0.8.0): a summary holds the record's id under `id` (`Article.id`); summaries of earlier versions hold it
 * under `pmid` and would come back without one. The key column of the tables is `id` (`pmid` up to version 2).
 * 4 (0.8.2): a full text is kept under the source it was fetched from, and with the DOI it belongs to (see
 * `fulltextCacheKey` in fulltext/cache-keys.ts); earlier versions kept it under the id the caller asked with, which could
 * hold the text of another article, and the table has a `doi` column.
 * 5 (0.9.0): a PubMed summary holds the record's trial registry numbers (`Article.registrations`); summaries of earlier
 * versions lack them, and a cached abstract would keep efetch from being asked for them.
 */
export const CACHE_FORMAT_VERSION = 5;

const SUMMARIES = `summaries_v${CACHE_FORMAT_VERSION}`;
const ABSTRACTS = `abstracts_v${CACHE_FORMAT_VERSION}`;
const FULLTEXTS = `fulltexts_v${CACHE_FORMAT_VERSION}`;
/** A table of some version's, as named up to 0.6.0 ("abstracts") or since ("abstracts_v1"). */
const VERSIONED_TABLE = /^(?:summaries|abstracts|fulltexts)(?:_v(\d+))?$/;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${SUMMARIES} (
    id         TEXT PRIMARY KEY,
    article    TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ${ABSTRACTS} (
    id         TEXT PRIMARY KEY,
    abstract   TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ${FULLTEXTS} (
    id         TEXT PRIMARY KEY,
    source     TEXT NOT NULL,
    fulltext   TEXT NOT NULL,
    format     TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    doi        TEXT
);
`;

interface FulltextRow {
  source: string;
  fulltext: string;
  format: string;
  fetched_at: number;
  doi: string | null;
}

/**
 * Loads the native better-sqlite3 module on first use (see the module header).
 *
 * Resolves from this module's own location so better-sqlite3 is found even when
 * med-research-mcp is a nested dependency. `__filename` exists in the CJS build;
 * `import.meta.url` exists in the ESM build — esbuild leaves the other one
 * undefined per format, so `typeof` picks whichever is real. (`typeof` on an
 * undeclared identifier is safe — it evaluates to "undefined" rather than
 * throwing.)
 */
function loadSqlite(): typeof SqliteDatabase {
  const from = typeof __filename !== "undefined" ? __filename : import.meta.url;
  const require = createRequire(from);
  return require("better-sqlite3") as typeof SqliteDatabase;
}

/**
 * Persistent cache backed by a single SQLite file. Drop-in replacement for
 * {@link LRUBackend} — same interface, same semantics, but survives restarts so
 * abstracts are fetched from NCBI at most once.
 *
 * Abstracts never expire. Summaries expire after {@link SUMMARY_TTL_MS} because
 * their metadata changes (indexing, retractions, corrections); full texts after
 * {@link FULLTEXT_TTL_MS} because resolved OA URLs and proxy sessions rot.
 * Expiry is enforced at read time and swept by {@link vacuum}.
 */
export class SQLiteBackend implements Cache {
  private readonly db: SqliteDatabase.Database;
  private readonly stmts: {
    getSummary: SqliteDatabase.Statement<[string]>;
    vacuumSummary: SqliteDatabase.Statement<[number]>;
    setSummary: SqliteDatabase.Statement<[string, string, number]>;
    delSummary: SqliteDatabase.Statement<[string]>;
    getAbstract: SqliteDatabase.Statement<[string]>;
    setAbstract: SqliteDatabase.Statement<[string, string, number]>;
    getFulltext: SqliteDatabase.Statement<[string]>;
    setFulltext: SqliteDatabase.Statement<[string, string, string, string, number, string | null]>;
    delFulltext: SqliteDatabase.Statement<[string]>;
    vacuumFulltext: SqliteDatabase.Statement<[number]>;
  };

  constructor(path: string) {
    const Database = loadSqlite();
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL"); // concurrent reads while another process writes
    this.db.pragma("synchronous = NORMAL"); // safe with WAL, faster writes
    this.db.exec(SCHEMA_SQL);
    this.clearOlderVersions();

    this.stmts = {
      getSummary: this.db.prepare(`SELECT article, fetched_at FROM ${SUMMARIES} WHERE id = ?`),
      vacuumSummary: this.db.prepare(`DELETE FROM ${SUMMARIES} WHERE fetched_at < ?`),
      setSummary: this.db.prepare(`INSERT OR REPLACE INTO ${SUMMARIES} (id, article, fetched_at) VALUES (?, ?, ?)`),
      delSummary: this.db.prepare(`DELETE FROM ${SUMMARIES} WHERE id = ?`),
      getAbstract: this.db.prepare(`SELECT abstract FROM ${ABSTRACTS} WHERE id = ?`),
      setAbstract: this.db.prepare(`INSERT OR REPLACE INTO ${ABSTRACTS} (id, abstract, fetched_at) VALUES (?, ?, ?)`),
      getFulltext: this.db.prepare(`SELECT source, fulltext, format, fetched_at, doi FROM ${FULLTEXTS} WHERE id = ?`),
      setFulltext: this.db.prepare(
        `INSERT OR REPLACE INTO ${FULLTEXTS} (id, source, fulltext, format, fetched_at, doi) VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      delFulltext: this.db.prepare(`DELETE FROM ${FULLTEXTS} WHERE id = ?`),
      vacuumFulltext: this.db.prepare(`DELETE FROM ${FULLTEXTS} WHERE fetched_at < ?`),
    };

    this.vacuum();
  }

  getSummary(id: string): Article | null {
    const row = this.stmts.getSummary.get(id) as { article: string; fetched_at: number } | undefined;
    if (!row) return null;
    if (Date.now() - row.fetched_at > SUMMARY_TTL_MS) {
      this.stmts.delSummary.run(id);
      return null;
    }
    try {
      return JSON.parse(row.article) as Article;
    } catch {
      // Corrupt JSON — drop the row and treat as a miss.
      this.stmts.delSummary.run(id);
      return null;
    }
  }

  setSummary(id: string, article: Article): void {
    this.stmts.setSummary.run(id, JSON.stringify(article), Date.now());
  }

  getAbstract(id: string): string | null {
    const row = this.stmts.getAbstract.get(id) as { abstract: string } | undefined;
    return row ? row.abstract : null;
  }

  setAbstract(id: string, abstract: string): void {
    this.stmts.setAbstract.run(id, abstract, Date.now());
  }

  getFulltext(id: string): FulltextData | null {
    const row = this.stmts.getFulltext.get(id) as FulltextRow | undefined;
    if (!row) return null;
    if (Date.now() - row.fetched_at > FULLTEXT_TTL_MS) {
      this.stmts.delFulltext.run(id);
      return null;
    }
    return {
      source: row.source,
      fulltext: row.fulltext,
      format: row.format === "pdf" ? "pdf" : "markdown",
      fetchedAt: row.fetched_at,
      ...(row.doi ? { doi: row.doi } : {}),
    };
  }

  setFulltext(id: string, data: FulltextData): void {
    this.stmts.setFulltext.run(id, data.source, data.fulltext, data.format, data.fetchedAt ?? Date.now(), data.doi ?? null);
  }

  /**
   * Empty the tables of older versions (see {@link CACHE_FORMAT_VERSION}); a newer version's are left
   * alone. They are emptied, not dropped: an older version still running on the file would fail.
   */
  private clearOlderVersions(): void {
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
    for (const name of tables) {
      const match = VERSIONED_TABLE.exec(name);
      if (match && Number(match[1] ?? 0) < CACHE_FORMAT_VERSION) this.db.exec(`DELETE FROM ${name}`);
    }
  }

  /** Delete every expired summary and full-text row. Runs on construction; call periodically if desired. */
  vacuum(): void {
    this.stmts.vacuumSummary.run(Date.now() - SUMMARY_TTL_MS);
    this.stmts.vacuumFulltext.run(Date.now() - FULLTEXT_TTL_MS);
  }

  /** Total rows across this version's three tables — handy for debugging. */
  get size(): number {
    const count = (table: string): number =>
      (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    return count(SUMMARIES) + count(ABSTRACTS) + count(FULLTEXTS);
  }

  /** Close the database connection. Call on process exit; operations afterward throw. */
  close(): void {
    this.db.close();
  }
}

export function createCache(options: CacheOptions): Cache {
  switch (options.backend) {
    case "memory":
      return new LRUBackend(options.max ?? DEFAULT_MAX_ENTRIES);
    case "sqlite":
      return new SQLiteBackend(options.path ?? DEFAULT_SQLITE_PATH);
    default: {
      const exhaustive: never = options.backend;
      throw new Error(`Unknown cache backend: ${String(exhaustive)}`);
    }
  }
}
