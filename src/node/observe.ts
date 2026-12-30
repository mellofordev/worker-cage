import { emptySnapshot } from "../core/meter.ts";
import type { Metric } from "../core/plans.ts";

// The Cloudflare Vite plugin loads modules through its own object and requests.
const viteRunnerObject = "singleton";
const viteRunnerPath = "/__vite_plugin_cloudflare_";

const query = `
SELECT name, kind, parent_id IS NULL AS root, outcome,
  json_extract(attributes, '$."http.response.status_code"') AS status,
  count(*),
  sum(json_extract(attributes, '$."cloudflare.kv.query.keys.count"')),
  sum(json_extract(attributes, '$."cloudflare.d1.response.rows_read"')),
  sum(json_extract(attributes, '$."cloudflare.d1.response.rows_written"')),
  sum(json_extract(attributes, '$."cloudflare.queue.batch_size"'))
FROM spans
WHERE duration_ms IS NOT NULL AND start_ms >= ? AND (? IS NULL OR service = ?)
  AND ifnull(json_extract(attributes, '$."objectId"'), '') != '${viteRunnerObject}'
  AND ifnull(json_extract(attributes, '$."url.path"'), '') NOT LIKE '${viteRunnerPath}%'
GROUP BY name, kind, root, outcome, status`;

type Row = [
  string,
  string,
  number,
  string,
  number | null,
  number,
  number | null,
  number | null,
  number | null,
  number | null,
];

const byName = new Map<string, Metric>([
  ["kv_put", "kv.writes"],
  ["kv_delete", "kv.deletes"],
  ["kv_list", "kv.lists"],
  ["r2_get", "r2.classB"],
  ["r2_head", "r2.classB"],
  ["r2_list", "r2.classA"],
  ["r2_put", "r2.classA"],
  ["r2_createMultipartUpload", "r2.classA"],
  ["r2_uploadPart", "r2.classA"],
  ["r2_completeMultipartUpload", "r2.classA"],
  ["durable_object_subrequest", "do.requests"],
]);

function summarize(rows: Row[]) {
  const state = emptySnapshot();
  const warnings = new Set<string>();
  function add(metric: Metric, n: number) {
    state.usage[metric] = (state.usage[metric] ?? 0) + n;
    const [service = ""] = metric.split(".");
    if (!state.services.includes(service)) state.services.push(service);
  }
  for (const [name, kind, root, outcome, status, count, keys, reads, writes, batch] of rows) {
    if (root && ["http", "queue", "scheduled"].includes(kind)) {
      add("workers.requests", count);
      if (outcome !== "ok") state.errors += count;
      if (status) state.statuses[status] = (state.statuses[status] ?? 0) + count;
      if (kind === "queue" && batch) {
        add("queues.operations", batch * (outcome === "ok" ? 2 : 1));
        warnings.add(
          "Queue deliveries assume one chunk per message and acknowledgement on success.",
        );
      }
      continue;
    }
    const metric = byName.get(name);
    if (metric) add(metric, count);
    else if (name === "kv_get" || name === "kv_getWithMetadata") add("kv.reads", keys ?? count);
    else if (kind === "d1") {
      add("d1.rowsRead", reads ?? 0);
      add("d1.rowsWritten", writes ?? 0);
      if (reads === null || writes === null) {
        state.unavailable = ["d1.rowsRead", "d1.rowsWritten"];
        warnings.add("Some D1 spans omit row counts.");
      }
    } else if (name === "queue_send" || name === "queue_sendBatch") {
      add("queues.operations", count);
      warnings.add("Queue send traces lack sizes and batch counts. Each send counts as one write.");
    }
  }
  state.sample = state.usage;
  state.warnings = [...warnings];
  return state;
}

export async function observe(origin: string, since = 0, worker?: string) {
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use a loopback HTTP origin such as http://127.0.0.1:8787.");
  }
  url.pathname = "/cdn-cgi/local/explorer/api/local/observability/query";
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: query, params: [since, worker ?? null, worker ?? null] }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok)
    throw new Error(
      `Local Explorer query failed (HTTP ${response.status}). Check Wrangler and local observability.`,
    );
  const data = (await response.json()) as { result?: { rows: Row[] } };
  if (!Array.isArray(data.result?.rows)) throw new Error("Unexpected Local Explorer response.");
  return summarize(data.result.rows);
}
