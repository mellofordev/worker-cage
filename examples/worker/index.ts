import { DurableObject, env } from "cloudflare:workers";

interface Bindings {
  CACHE: KVNamespace;
  FILES: R2Bucket;
  DB: D1Database;
  EVENTS: Queue<string>;
  COUNTERS: DurableObjectNamespace<Counter>;
}

export class Counter extends DurableObject<Bindings> {
  async increment() {
    const value = (await this.ctx.storage.get<number>("count")) ?? 0;
    await this.ctx.storage.put("count", value + 1);
    return value + 1;
  }
}

export default {
  async fetch(request, bindings) {
    const { pathname } = new URL(request.url);
    const key = pathname.slice("/cache/".length);
    if (pathname.startsWith("/cache/")) {
      if (request.method === "PUT") {
        try {
          await (env as Bindings).CACHE.put(key, await request.text());
          return new Response(null, { status: 201 });
        } catch {
          return new Response("Cache unavailable", { status: 503 });
        }
      }
      const value = await bindings.CACHE.get(key);
      return new Response(value, { status: value === null ? 404 : 200 });
    }
    if (pathname === "/orders" && request.method === "POST") {
      const id = crypto.randomUUID();
      await bindings.CACHE.put(id, "created");
      await bindings.FILES.put(id, await request.text());
      await bindings.FILES.head(id);
      await bindings.EVENTS.send(id);
      return Response.json({ id }, { status: 201 });
    }
    if (pathname === "/events" && request.method === "POST") {
      const body = await request.text();
      await bindings.EVENTS.sendBatch([{ body, contentType: "text" }, { body: "retry" }]);
      return new Response(null, { status: 202 });
    }
    if (pathname === "/lookup") {
      const values = await bindings.CACHE.get(["one", "two", "three"]);
      return Response.json(Object.fromEntries(values));
    }
    if (pathname === "/scan") {
      await bindings.DB.prepare("CREATE TABLE IF NOT EXISTS items (name TEXT)").run();
      await bindings.DB.prepare("INSERT INTO items VALUES ('pear'), ('apple')").run();
      const result = await bindings.DB.prepare("SELECT name FROM items WHERE name = ?")
        .bind("apple")
        .all();
      return Response.json(result);
    }
    if (pathname === "/count") {
      return Response.json(await bindings.COUNTERS.getByName("visits").increment());
    }
    if (pathname === "/batch") {
      const db = bindings.DB.withSession();
      await db.batch([
        db.prepare("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY)"),
        db.prepare("INSERT INTO notes DEFAULT VALUES"),
      ]);
      return Response.json(await db.prepare("SELECT id FROM notes").first("id"));
    }
    if (pathname === "/outbound") return fetch("http://127.0.0.1:1");
    return new Response("Not found", { status: 404 });
  },
  async queue(batch, bindings) {
    for (const message of batch.messages) {
      if (message.body === "retry" && message.attempts === 1) {
        message.retry({ delaySeconds: 0 });
        continue;
      }
      await bindings.CACHE.put(`processed:${message.id}`, "yes");
      message.ack();
    }
  },
} satisfies ExportedHandler<Bindings, string>;
