# Design

Worker Cage answers three questions about a local test. What did this action consume? Which limit will it reach first? How does the application respond when the next operation fails?

See [Test an existing Worker](README.md#test-an-existing-worker) for the commands that run these examples in another project.

## Two ways to measure

**Observe** reads completed spans from [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) on a running development server. It changes nothing and cannot make an operation fail.

**Managed** sessions (`dev` and `test`) start Wrangler or Vite with a temporary entry module and isolated local storage. The CLI reads the target project's Wrangler configuration and applies any D1 migrations before startup. Your Worker source stays unchanged.

## Architecture

```mermaid
flowchart TB
    CLI["Worker Cage CLI · dev or test<br/>Read Wrangler config and prepare a session"]
    CLI -->|Default| WR["wrangler dev<br/>Pass the temporary entry"]
    CLI -->|"--vite DIR"| VT["Vite + Cloudflare plugin<br/>workerCage() sets the entry"]
    subgraph RT["Local Workers runtime"]
        ENTRY["setup.ts installs meters<br/>entry.ts loads and wraps your Worker"]
        APP["Your handlers and Durable Objects"]
        METER["Metered bindings<br/>Track usage and check limits"]
        ENTRY --> APP --> METER
    end
    WR --> ENTRY
    VT --> ENTRY
    METER -->|Allowed calls| DATA[("Local KV, D1, R2,<br/>Queues and Durable Objects")]
    METER -. Usage snapshots .-> REPORT["CLI report<br/>Test assertions and exit code"]
```

The [session launcher](src/node/session.ts) generates two modules. `entry.ts` imports `setup.ts` before the application so that even a top-level client such as `const db = drizzle(env.DB)` receives a metered binding.

The entry also passes metered bindings to each handler and subclasses each Durable Object. Vite hands every consumer its own copy of `env`, so changing one shared object is not enough. The subclass is also where rows, storage, alarms and WebSocket messages are counted.

## How the Vite adapter runs a quota test

The [CLI](src/node/vite-server.ts) sets `WORKER_CAGE` for the Vite child process. The [adapter](src/vite.ts) uses it to select the generated entry, configuration path, compatibility flags and temporary storage. It disables remote bindings for that session. When the variable is absent, `workerCage()` returns the original plugin options unchanged. Counters and patched globals live on `globalThis` so they survive a Vite reload in the same isolate.

Each branch below represents a separate run against the [example Worker](examples/worker/index.ts). The Worker catches a failed write and chooses HTTP 503.

```mermaid
sequenceDiagram
    participant C as Cage CLI
    participant V as Vite + plugin
    participant W as Your Worker
    participant K as KV meter
    C->>V: Start with WORKER_CAGE
    V->>W: Load temporary entry
    C->>W: PUT /cache/cart
    W->>K: CACHE.put()
    alt Fresh Free quota
        K-->>W: Local write succeeds
        W-->>C: 201 Created
    else 1,000 writes already used
        K-->>W: Reject before writing
        W-->>C: 503 Cache unavailable
    end
    C->>W: Poll until background work settles
    W-->>C: Counters, violations and pending work
    C->>C: Check status and limits
    C->>V: Stop the test server
```

The wrapper answers snapshot requests carrying the session token before the application's `fetch` handler runs. These polls do not consume the simulated request quota. After the test, the CLI removes the temporary state.

## Metering rules

- **Reserve before forwarding** when the cost is known, so concurrent callers cannot share the last unit.
- **Record after execution** when it is not. D1 reports rows only after a query runs, so the overrun is kept and later queries are blocked. Never claim that a committed write was prevented.
- **Do not change results.** D1's `raw()` and `exec()` discard row counts. Replaying them through `all()` would merge duplicate column names, and running them twice would repeat side effects. Metering the internal request shared by all methods avoids both. That method is not public API, so its absence marks D1 rows `unavailable` instead of zero.
- **Quota errors are expected outcomes.** They are kept apart from application crashes, even when rethrown by a library or through Durable Object RPC.
- **State gaps.** Every billable meter for a service in use has a coverage level. An unmeasured meter must not look like zero.
- **Skip limits the local runtime already enforces**, such as KV value size or D1 statement length. Only plan-dependent and missing ones are added.

## Finishing a test

A response does not end the work it started. The runtime counts unsettled `waitUntil` promises and undelivered queue messages, and `test` polls until both reach zero and the counters stay unchanged for the settle period. A message is finished when it is acknowledged, or when its final retry fails and no local consumer handles the dead-letter queue.

For example, run this from the Worker Cage checkout with one KV write left.

```sh
bun run cage test -c examples/worker/wrangler.jsonc \
  --method POST --path /orders --used kv.writes=999 --expect-status 201
```

This test deliberately exits 1. The HTTP handler uses the last write and returns 201. The local queue consumer and its retry both hit `kv.writes`. Add `--expect-limit kv.writes` to assert that the simulated limit is reached.

## Billing

Session totals drive projections. Period totals drive limits and reset with Cloudflare's daily or monthly boundary. Costs use integer arithmetic and show the subscription once. Storage is a level, not a flow. It never resets, and only its growth is projected. A paid allowance is not a cap, so crossing it adds cost while requests continue.
