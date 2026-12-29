import { DurableObject, env } from "cloudflare:workers";

interface Bindings {
  CACHE: KVNamespace;
  DB: D1Database;
  ARCHIVE: D1Database;
  FILES: R2Bucket;
  AI: Ai;
  JOBS: Queue;
  ORPHANS: Queue;
  EXTERNAL: Queue;
  ROOMS: DurableObjectNamespace<Room>;
}

const { CACHE: capturedCache, DB: capturedDatabase } = env as Bindings;

export class Room extends DurableObject<Bindings> {
  async post(job: string) {
    await this.env.CACHE.put("own-env", "1");
    await (env as Bindings).CACHE.put("imported-env", "1");
    await this.env.JOBS.send(job);
  }

  async store() {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS notes (body TEXT)");
    sql.exec("INSERT INTO notes VALUES (?), (?)", "x".repeat(20_000), "y");
    await this.ctx.storage.put({ a: 1, b: 2 });
    await this.ctx.storage.get("a");
    return sql.exec("SELECT body FROM notes").toArray().length;
  }

  async schedule() {
    await this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm() {
    await this.env.CACHE.put("alarm", "1");
  }

  override fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    socket.send(message);
  }
}

function rethrowQuota(error: Error) {
  if (error.message.startsWith("Worker Cage")) throw error;
}

const routes: Record<string, (bindings: Bindings, ctx: ExecutionContext) => Promise<unknown>> = {
  captured: () => capturedCache.put("captured", "1"),
  later: async (bindings, ctx) => {
    ctx.waitUntil(scheduler.wait(350).then(() => bindings.CACHE.put("later", "1")));
  },
  "failing-later": async (_bindings, ctx) => {
    ctx.waitUntil(
      scheduler.wait(50).then(() => {
        throw new Error("Background failure");
      }),
    );
  },
  room: (bindings) => bindings.ROOMS.getByName("lobby").post("write"),
  "room-store": (bindings) => bindings.ROOMS.getByName("lobby").store(),
  "room-alarm": (bindings) => bindings.ROOMS.getByName("lobby").schedule(),
  "store-kv": async (bindings) => {
    await bindings.CACHE.put("text", "x".repeat(1000));
    await scheduler.wait(1050);
    await bindings.CACHE.put("text", "x".repeat(400));
    await bindings.CACHE.put("stream", new Response("y".repeat(600)).body as ReadableStream);
    await bindings.CACHE.put("gone", "z".repeat(50));
    await bindings.CACHE.delete("gone");
    return bindings.CACHE.get("stream");
  },
  "store-r2": async (bindings) => {
    await bindings.FILES.put("file", "x".repeat(3000));
    await bindings.FILES.put("gone", "x".repeat(500));
    await bindings.FILES.delete(["gone"]);
    const upload = await bindings.FILES.createMultipartUpload("parts");
    await upload.complete([await upload.uploadPart(1, "x".repeat(2000))]);
  },
  "store-d1": async (bindings) => {
    await bindings.DB.prepare("SELECT 1").run();
    await bindings.ARCHIVE.prepare("CREATE TABLE IF NOT EXISTS logs (body TEXT)").run();
    await bindings.ARCHIVE.withSession()
      .prepare("INSERT INTO logs VALUES (?)")
      .bind("x".repeat(50_000))
      .run();
  },
  "large-value": (bindings) =>
    bindings.DB.prepare("SELECT length(?)").bind("x".repeat(2_000_001)).run(),
  "kv-operations": async (bindings) => {
    for (let i = 0; i < 1001; i++) await bindings.CACHE.get("missing");
  },
  cache: async () => {
    for (let i = 0; i < 51; i++) await caches.default.match("https://example.com/missing");
  },
  outbound: () => fetch("http://127.0.0.1:1"),
  "outbound-many": async () => {
    for (let i = 0; i < 51; i++) await fetch("http://127.0.0.1:1").catch(rethrowQuota);
  },
  raw: () => capturedDatabase.prepare("SELECT 1 AS a, 2 AS a, name FROM posts").raw(),
  returning: () =>
    capturedDatabase.prepare("INSERT INTO posts (name) VALUES ('d') RETURNING id, name").raw(),
  exec: (bindings) => bindings.DB.exec("INSERT INTO posts (name) VALUES ('e')"),
  "write-job": (bindings) => bindings.JOBS.send("write"),
  "failing-job": (bindings) => bindings.JOBS.send("retry"),
  "failing-orphan": (bindings) => bindings.ORPHANS.send("retry"),
  "slow-job": (bindings) => bindings.JOBS.send("ack", { delaySeconds: 60 }),
  external: (bindings) => bindings.EXTERNAL.send("job"),
  bigint: (bindings) => bindings.JOBS.send({ n: 1n }, { contentType: "v8" }),
  ai: (bindings) => bindings.AI.run("@cf/meta/llama-3.1-8b-instruct", { prompt: "hi" }),
  subrequests: async (bindings) => {
    for (let i = 0; i < 1001; i++) await bindings.CACHE.get("missing");
  },
};

export default {
  async fetch(request, bindings, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/socket") return bindings.ROOMS.getByName("lobby").fetch(request);
    const route = routes[pathname.slice("/api/".length)];
    if (!route) return new Response("Not found", { status: 404 });
    return Response.json((await route(bindings, ctx)) ?? null);
  },
  async queue(batch, bindings) {
    if (batch.queue === "dead") return;
    for (const { body } of batch.messages) {
      if (body === "write") await bindings.CACHE.put("job", "1");
      if (body === "retry") batch.retryAll();
    }
  },
} satisfies ExportedHandler<Bindings>;
