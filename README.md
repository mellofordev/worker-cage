<p align="center">
  <img src="assets/worker-cage.webp" width="192" height="192" alt="The Cloudflare Workers mark inside an oil-painted birdcage">
</p>

# Worker Cage

Run a Cloudflare Worker locally against Free or Paid plan limits, and estimate what its traffic would cost. Nothing is deployed and no account is needed.

## Install

Requires Node.js 22.19+ and a project using Wrangler `^4.177.0`. Install it with your package manager.

```sh
npm install -D worker-cage
pnpm add -D worker-cage
bun add -d worker-cage
```

The commands below use `npx`. Use `pnpm exec` or `bunx` instead if you prefer.

## Quick start

From a project with a Wrangler configuration, send one request and see what it used.

```sh
npx worker-cage test --path /
```

There is nothing to set up. Cage finds `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`, applies D1 migrations and uses temporary storage that it deletes afterwards. Vite projects need [one change](#vite) to `vite.config.ts`.

Add traffic to project a monthly cost:

```sh
npx worker-cage test --path / --requests 20 --monthly-requests 1000000 --cpu-ms 7
```

The report shows usage against each limit, the first Free limit you would hit, and the projected monthly cost on Paid.

## Commands

| Command | What it does |
| --- | --- |
| `dev` | Runs your Worker with limits enforced and prints usage as it changes |
| `test` | Sends requests, waits for background work, then reports and exits |
| `observe` | Reads usage from a running `wrangler dev` or `vite dev` without enforcing limits |
| `estimate` | Prices usage numbers you supply |

Useful flags are `--plan free|paid`, `--used`, `--limit` and `--json`. See `npx worker-cage --help` for the rest. `test` exits 0 on success, 1 on a failed expectation and 2 on a setup error.

## Test an existing Worker

Run these commands from the target project. Its Wrangler configuration must point to a module Worker with a default `fetch` handler. Use a route that reaches the Worker. A static asset can bypass the handler.

### Wrangler

No changes to your Worker are needed. These commands use the [example Worker's](examples/worker/index.ts) `PUT /cache/cart` route. Substitute a route that writes to KV and the status codes your app returns.

```sh
# A successful write
npx worker-cage test -c wrangler.jsonc \
  --method PUT --path /cache/cart --body coffee --expect-status 201

# The next write exceeds the simulated Free quota
npx worker-cage test -c wrangler.jsonc \
  --method PUT --path /cache/cart --body coffee \
  --used kv.writes=1000 --expect-limit kv.writes --expect-status 503
```

Each command starts a fresh session. The second test passes only if the KV limit is hit and the app returns 503. The example catches the rejected write itself. An uncaught quota error in the HTTP handler produces Cage's synthetic 429.

### Vite

For a project using `@cloudflare/vite-plugin` (v1.72.3 or later in v1), wrap the existing `cloudflare()` options once in `vite.config.ts`. Keep the other plugins in place.

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { workerCage } from "worker-cage/vite";

export default defineConfig({
  plugins: [cloudflare(workerCage({ configPath: "./wrangler.jsonc" }))],
});
```

Stop the project's existing Vite server. Add `--vite .` to either test above to have Cage start Vite from this directory.

```sh
npx worker-cage test --vite . -c wrangler.jsonc \
  --method PUT --path /cache/cart --body coffee \
  --used kv.writes=1000 --expect-limit kv.writes --expect-status 503
```

If the Worker lives in a sibling directory, use its path (for example, `../api/wrangler.jsonc`) for both `configPath` and `-c` when running from the Vite root. The adapter leaves normal `vite dev` and `vite build` unchanged. Managed sessions do not support the plugin's `config` callback or auxiliary Workers.

For manual testing use `npx worker-cage dev --vite . -c wrangler.jsonc`. To inspect an already running server without injecting failures, use `npx worker-cage observe --url http://127.0.0.1:5173` with its actual local port. See the [architecture and Vite sequence diagrams](DESIGN.md#architecture).

## What it covers

| Service | Metered |
| --- | --- |
| Workers | Requests, subrequests, Cache API calls, CPU as a fixed `--cpu-ms` assumption |
| KV | Reads, writes, deletes, lists, stored bytes |
| R2 | Class A and B operations, stored bytes |
| D1 | Rows read and written, database size |
| Queues | Sends, deliveries, retries, acknowledgements, dead letters |
| Durable Objects | Requests, alarms, WebSocket messages, rows, database size, and binding calls made inside objects |

D1 migrations are applied automatically. Real CPU, memory and Durable Object duration are not measured. Reports list what was left out.

Projections scale the whole sample, including one-time setup such as creating an account. Send enough typical traffic for setup to stop mattering. Storage is priced as if a month of growth were kept for a full month.

Service bindings, Hyperdrive, containers and custom builds are not supported by `dev` and `test`.

Prices are a snapshot from 29 December 2026 in [src/core/plans.ts](src/core/plans.ts). R2 storage uses the rate for subscriptions started from 1 January 2027. Treat costs as estimates.

`dev` and `test` block global `fetch` unless you pass `--allow-outbound`, but they are not a sandbox. Only run code you trust.

## Development

Development uses Bun 1.3.5+ to install dependencies and run the tests. The package itself runs on Node.js.

```sh
bun install
bun run check
```

Use `bun run cage` in place of `npx worker-cage` to run the CLI from source, for example against the bundled Worker.

```sh
bun run cage test -c examples/worker/wrangler.jsonc \
  --method POST --path /orders --requests 20 \
  --monthly-requests 1000000 --cpu-ms 7
```

[DESIGN.md](DESIGN.md) explains how metering works.

## License

[MIT](LICENSE)
