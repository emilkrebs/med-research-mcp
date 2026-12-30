# Development

```bash
git clone https://github.com/emilkrebs/med-research-mcp.git
cd med-research-mcp
npm install
npm test
```

Requires Node.js 22.22.2 or later on 22, 24.15.0 or later on 24, or 26+ (the floor comes from jsdom).

| Script | Description |
| --- | --- |
| `npm run dev` | Run the MCP server with `tsx watch`, restarting on change. |
| `npm run dev:http` | Same for the hosted HTTP entry (`src/http/index.ts`). |
| `npm run build` | Build `dist/`: [tsup](https://tsup.egoist.dev/) for the JavaScript, `tsc --emitDeclarationOnly` for the type declarations. |
| `npm start` | Run the built server (`node dist/mcp/index.js`). |
| `npm run start:http` | Run the built HTTP server (`node dist/http/index.js`); see [hosting.md](hosting.md). |
| `npm test` | Run the test suite with [vitest](https://vitest.dev/). `npm run test:watch` re-runs on change. |
| `npm run typecheck` | Type-check without emitting. |
| `npm run check:live` | Ask the live upstream databases a few small things and check the shape of the answers ([below](#live-check)). |
| `npm run build:mcpb` | Bundle the server with esbuild and pack `dist/med-research-mcp.mcpb` for Claude Desktop (see below). |

The build uses tsup rather than plain `tsc` because it emits **both ESM and CommonJS** for every entry point (`dist/core/index.js` and `.cjs`, and so on). The MCP server runs as ESM, while CommonJS consumers `require()` `med-research-mcp/core` from the same package. A plain `tsc` build produces one module format and would break one side. Both builds inline the package version (`__MED_RESEARCH_VERSION__`, read by `src/core/version.ts`), because the `.mcpb` bundle ships without a `package.json`.

The `.mcpb` is one esbuild bundle plus two exceptions ([`scripts/build-mcpb.mjs`](../scripts/build-mcpb.mjs)). jsdom reads its own files at runtime, so it stays outside the bundle and its dependency tree, plain JavaScript, is copied into `mcpb/server/node_modules`. pdf-parse loads pdf.js's worker from a file and gets `DOMMatrix` from a native module that can't ship in a cross-platform bundle, so the worker is inlined as a data URL and [`src/core/fulltext/pdf-to-text.ts`](../src/core/fulltext/pdf-to-text.ts) installs a small `DOMMatrix` of its own. [`scripts/smoke-mcpb.mjs`](../scripts/smoke-mcpb.mjs) checks the result end to end.

## Layout

| Path | Contents |
| --- | --- |
| `src/core/` | The library: search, adapters, grader, full text, trial registrations, cache. No MCP dependency. See [how-it-works.md](how-it-works.md#architecture). |
| `src/mcp/` | The MCP server (`server.ts`) and its stdio entry (`index.ts`). |
| `src/http/` | The Streamable HTTP entry for hosted deployments. |
| `skills/` | The agent skills, shipped in the npm package. |
| `mcpb/` | The Claude Desktop bundle's manifest and icon. |
| `tests/` | Unit tests. They make no network calls, except to a local test server. |
| `benchmark/` | The answer-quality benchmark, a separate package. See [benchmark/README.md](../benchmark/README.md). |

## Conventions

- **Scientific claims need primary sources.** Every mapping in the grader, and every claim in the skills, cites a source that was checked, not recalled. [Changing the grader](how-it-works.md#changing-the-grader) has the rules.
- **Upstream calls identify themselves.** Requests send the `User-Agent` from `src/core/version.ts` and the contact emails the databases ask for.
- **Tests stay offline.** Adapters and the full-text resolver take injectable HTTP seams; use them instead of the network.
- **Keep the docs in sync.** A change to a tool's behavior usually touches the tool description in `src/mcp/server.ts`, [tools.md](tools.md), [how-it-works.md](how-it-works.md) and the [`med-research`](../skills/med-research/SKILL.md) skill.
- **Examples are not benchmark queries.** Nothing a model reads before it answers — a skill's worked examples, a tool description, the system prompt — may contain a benchmark query or the id of its answer record, in either query set. `benchmark/test/leak.test.ts` fails if one does. And nothing is tuned against the benchmark's held-out set: develop on the development set ([benchmark/README.md](../benchmark/README.md#the-two-query-sets)).
- **ModelScope reads the README.** A listing takes the server config and environment variables from the first `mcpServers` JSON block of the README it's created from, so in both READMEs that block stays the stdio config, free of comments, with `mcpServers` at the top level. Links and images use absolute URLs: ModelScope shows a relative link as plain text and drops a relative image.
- **[README.zh-CN.md](../README.zh-CN.md) translates README.md**, and adds the Chinese intended-use and ranking statements from [compliance.md](compliance.md#china-modelscope). A change to one README needs the same change in the other; if you can't write the Chinese, say so in the pull request.

## CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every push to `main` and every pull request, on Node 22.22.2, 24 and 26: typecheck, the registry metadata check, tests, both builds, a smoke test that unpacks the `.mcpb`, checks it answers `initialize` with the package version and resolves an HTML page and a PDF through it from a local server, and the benchmark harness's offline tests.

## Live check

The tests are offline, so they can't notice an upstream changing its answers. `npm run check:live` ([`scripts/check-live.ts`](../scripts/check-live.ts)) asks PubMed, Europe PMC, the ChinaRxiv API, Unpaywall and ClinicalTrials.gov one or two small things each through the library: a search and a fetch of long-settled records, a search of ChinaXiv and of RussiaRxiv, an open-access full text by PMCID, an Unpaywall lookup, and a trial search and fetch. It asserts only what can't change (an id, a type, a field that is there), never a count or an order. It prints a line per check, `ok` or one of:

- `CHANGED`: the upstream answered, but not in the expected shape. The run exits 1. Look at the reason, then at the adapter or client that reads that answer.
- `UNREACHABLE`: no answer to judge (network, timeout, 5xx, 429). This alone doesn't fail the run; on GitHub Actions it is also a warning on the run's page. Run it again later. If the same check warns week after week, the upstream may have retired what it asks for.

The upstreams are asked at the same time, each one in turn, and a run ends within a minute. It reads the same environment variables as the server (`NCBI_EMAIL`, `NCBI_API_KEY`, …); without any, requests carry the project's contact address.

[`.github/workflows/live.yml`](../.github/workflows/live.yml) runs it every Wednesday at 06:00 UTC, and on a manual dispatch, without secrets. It doesn't run on pull requests: an upstream's outage must not block a merge.

## Next releases

The `next` job in [`publish.yml`](../.github/workflows/publish.yml) publishes `main`'s tip to npm under the `next` dist-tag once a week (Monday 06:00 UTC), so a change can be tried before it's released without a build per commit. Dispatching the workflow by hand runs the same job immediately:

```bash
npx -y med-research-mcp@next
```

[`scripts/next-version.mjs`](../scripts/next-version.mjs) picks the version, `<x.y.z>-next.<n>.g<commit>`, for example `0.8.1-next.2.gb28f2da`: a pre-release of the version in `package.json` once it's been bumped past the last release, otherwise of the patch after the last release, with `<n>` the number of commits since that release. A build therefore sorts above the last release and below the next. The job sets the version in its own checkout only: it commits nothing, creates no tag or GitHub release and builds no `.mcpb`.

The job publishes nothing when `main` has moved past the checkout during the run, since the next scheduled run picks the newer tip up. It also skips a week when nothing that ships has changed since the commit the current `next` build came from: the non-`dist` entries of `files` in `package.json`, `package.json` and its lockfile, and the build config. Docs, tests, the benchmark and CI changes don't publish. The schedule doesn't wait on the CI workflow: the job runs the registry metadata check, the typecheck and the tests itself before publishing.

## Releasing

1. Make sure CI is green on `main`.
2. Set the version in `package.json` with `npm version <x.y.z> --no-git-tag-version`, then in `mcpb/manifest.json`, `plugin.json`, `mcp.json` and `server.json` (`build:mcpb` refuses a manifest version that differs from `package.json`, and `npm run check:registry` fails when `server.json` and `package.json` disagree). A pre-release has a suffix: `0.7.0-next.0`, `0.7.0-next.1`, …
3. Run the checks the release depends on, then commit and push to `main`, or merge a pull request with the change:

   ```bash
   npm ci
   npm run typecheck && npm run check:registry && npm test
   npm run build && npm run build:mcpb
   npm pack --dry-run   # should list dist/core, dist/mcp, dist/http, src, skills, mcpb/manifest.json
   ```

4. From `main`, create a draft GitHub release with the `.mcpb` attached. Its notes, generated from the merged pull requests, are the project's changelog: edit them on GitHub to say what changed for users, then publish the draft. For a pre-release, add `--prerelease`, so that GitHub's latest release, which the README's Claude Desktop instructions link to, stays the last release.

   ```bash
   git switch main && git pull
   npm run build:mcpb
   gh release create v<x.y.z> dist/med-research-mcp.mcpb --target main --title v<x.y.z> --generate-notes --draft
   ```

Publishing the release runs [`publish.yml`](../.github/workflows/publish.yml). It checks that the tag is `v` plus the version in `package.json` and that the release's pre-release setting matches the version, runs the registry metadata check, the typecheck and tests, and runs `npm publish` with [trusted publishing](https://docs.npmjs.com/trusted-publishers): no token, and npm adds provenance. A pre-release goes to the `next` dist-tag and any other version to `latest`; a version that went to `latest` then goes to the MCP registry too ([below](#the-registry-entry)). The trusted publisher on npmjs.com names the workflow file and the `publish` environment, so renaming either stops publishing until it's changed there too. A run that fails before `npm publish` has published nothing: fix the cause and re-run it, or, if the fix needs a new commit, delete the release and its tag and create them again.

Once it has published, check the package the way a client runs it, from a directory outside the repository and with no environment variables set: it must start, keep stdout clean (stdout is the MCP channel; logs go to stderr), and list five tools.

```bash
cd "$(mktemp -d)"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | npx -y med-research-mcp@<x.y.z>
```

### The registry entry

[`server.json`](../server.json) lists the server in the [official MCP registry](https://registry.modelcontextprotocol.io). `package.json`'s `mcpName` ties the npm package to that entry, and the registry reads `med-research-mcp@<x.y.z>` from npm to check it, so the entry can only be published once npm has the version.

For a stable release, the `registry` job in `publish.yml` publishes it after `npm publish`: it waits until npm serves the version, logs in to the registry with the workflow's GitHub OIDC token, which proves the `io.github.emilkrebs/…` namespace, and runs `mcp-publisher publish`. It skips a pre-release: the registry makes the highest semver version its latest, and `0.9.0-next.0` sorts above `0.8.1`, so registry clients would be offered the pre-release while npm's `latest` and GitHub's latest release stay on the last stable version. The job runs the `mcp-publisher` release named in `MCP_PUBLISHER_VERSION` and checks its Sigstore signature first; raise that version deliberately.

If the job fails, re-run the failed job from the run's page, which doesn't repeat `npm publish`, or publish by hand from a checkout of the release's tag, logged in as the GitHub account that owns the repository:

```bash
brew install mcp-publisher   # once, or download a release binary
mcp-publisher login github
mcp-publisher validate
mcp-publisher publish
```

`status` takes the server name, a version and the new status; it does not list versions. To deprecate one without deleting the entry:

```bash
mcp-publisher status --status deprecated io.github.emilkrebs/med-research-mcp <x.y.z>
```
