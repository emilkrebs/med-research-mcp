/**
 * Shutdown steps shared by the two entry points: the stdio CLI (./index.ts) and the
 * HTTP server (../http/index.ts).
 */

import type { Cache } from "../core/index.js";

/**
 * Persistent backends (SQLite) expose close(); flush the DB before exiting. Closing a
 * backend without one (memory) does nothing. A failed close is logged, not thrown, so the
 * process still exits.
 */
export function closeCache(cache: Cache, signal: string): void {
  const maybeClose = (cache as { close?: () => void }).close;
  if (typeof maybeClose === "function") {
    try {
      maybeClose.call(cache);
    } catch (err) {
      console.error(`[med-research-mcp] error closing cache on ${signal}:`, err);
    }
  }
}

/** Calls `shutdown` with the signal name on SIGINT and SIGTERM. */
export function onShutdownSignals(shutdown: (signal: string) => void): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => shutdown(signal));
  }
}
