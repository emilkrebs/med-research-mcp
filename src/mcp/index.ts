#!/usr/bin/env node
/**
 * Thin MCP adapter over the med-research-mcp core library.
 *
 * Exposes five stdio tools:
 *   - literature_search   — multi-database search, study designs labeled from NLM metadata (no LLM calls)
 *   - literature_fetch    — fetch full metadata + abstracts for given ids, graded like search results
 *   - literature_fulltext — resolve and return an article's full text as markdown
 *   - trials_search       — ClinicalTrials.gov registrations: plans and status, never graded as evidence
 *   - trials_fetch        — whole registrations for given NCT ids
 *
 * All logic lives in ../core; the server is built in ./server.ts. This file is
 * only the CLI: env warnings, stdio transport, and signal handling.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Cache } from "../core/index.js";
import { buildCache, contactEmailWarning, createServer } from "./server.js";
import { closeCache, onShutdownSignals } from "./shutdown.js";

const contactWarning = contactEmailWarning();
if (contactWarning) console.error(contactWarning);

// Built here (not inside createServer) so shutdown can close a persistent backend.
const cache: Cache = buildCache();
const server = createServer({ cache });

function shutdown(signal: string): void {
  closeCache(cache, signal);
  process.exit(0);
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  onShutdownSignals(shutdown);
  console.error("[med-research-mcp] MCP server ready on stdio.");
}

main().catch((err) => {
  console.error("[med-research-mcp] fatal:", err);
  process.exit(1);
});
