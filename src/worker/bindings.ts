import { type Meter, QuotaError } from "../core/meter.ts";
import type { Resources } from "../core/resources.ts";
import type { Invocation } from "./invocation.ts";
import { producer } from "./queues.ts";

export type Env = Record<string, unknown>;

type Interceptor = (
  method: string,
  args: unknown[],
  invoke: (args?: unknown[]) => unknown,
) => unknown;

// Native Worker bindings check their receiver, so always invoke methods on the original.
function intercept<T extends object>(target: T, call: Interceptor): T {
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: unknown[]) => {
        try {
          return call(property, args, (replaced = args) => Reflect.apply(value, object, replaced));
        } catch (error) {
          if (error instanceof QuotaError) return Promise.reject(error);
          throw error;
        }
      };
    },
  });
}

function byteLength(value: unknown) {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  return 0;
}

function namespace(kv: KVNamespace, id: string, meter: Meter, invocation: Invocation) {
  async function put(args: unknown[], invoke: (args?: unknown[]) => unknown) {
    const [key, value, ...options] = args;
    const item = `${id}:${key}`;
    let bytes = byteLength(value);
    let body = value;
    if (value instanceof ReadableStream) {
      body = value.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
    }
    meter.checkStorage("kv.storageBytes", item, bytes);
    meter.write("kv.writes", id, String(key));
    await invoke([key, body, ...options]);
    meter.resize("kv.storageBytes", item, bytes);
  }

  return intercept(kv, async (method, args, invoke) => {
    const [key] = args;
    invocation.kvOperation();
    if (method === "put") return put(args, invoke);
    if (method === "get" || method === "getWithMetadata") {
      meter.reserve("kv.reads", Array.isArray(key) ? key.length : 1);
    }
    if (method === "list") meter.reserve("kv.lists");
    if (method !== "delete") return invoke();
    meter.reserve("kv.deletes");
    await invoke();
    meter.resize("kv.storageBytes", `${id}:${key}`, 0);
  });
}

function bucket(r2: R2Bucket, id: string, meter: Meter, invocation: Invocation) {
  function store(object: R2Object | null) {
    if (object) meter.resize("r2.storageBytes", `${id}:${object.key}`, object.size);
    return object;
  }

  const part: Interceptor = (method, _args, invoke) => {
    invocation.internalSubrequest();
    if (method === "uploadPart" || method === "complete") meter.reserve("r2.classA");
    return method === "complete" ? (invoke() as Promise<R2Object>).then(store) : invoke();
  };

  return intercept(r2, (method, [key], invoke) => {
    if (method === "resumeMultipartUpload") return intercept(invoke() as R2MultipartUpload, part);
    invocation.internalSubrequest();
    if (method === "createMultipartUpload") {
      meter.reserve("r2.classA");
      return (invoke() as Promise<R2MultipartUpload>).then((upload) => intercept(upload, part));
    }
    if (method === "put") {
      meter.write("r2.classA", id, String(key));
      return (invoke() as Promise<R2Object | null>).then(store);
    }
    if (method === "delete") {
      return (invoke() as Promise<void>).then(() => {
        for (const name of [key].flat()) meter.resize("r2.storageBytes", `${id}:${name}`, 0);
      });
    }
    if (method === "list") meter.reserve("r2.classA");
    if (method === "head" || method === "get") meter.reserve("r2.classB");
    return invoke();
  });
}

function objects(namespace: DurableObjectNamespace, meter: Meter, invocation: Invocation) {
  const call: Interceptor = (method, _args, invoke) => {
    if (method === "jurisdiction") return intercept(invoke() as DurableObjectNamespace, call);
    if (method !== "get" && method !== "getByName") return invoke();
    return intercept(invoke() as DurableObjectStub, (_method, _params, run) => {
      invocation.internalSubrequest();
      meter.reserve("do.requests");
      return run();
    });
  };
  return intercept(namespace, call);
}

export function meterBindings(
  env: Env,
  resources: Resources,
  meter: Meter,
  invocation: Invocation,
) {
  for (const [binding, id] of Object.entries(resources.kv)) {
    env[binding] = namespace(env[binding] as KVNamespace, id, meter, invocation);
  }
  for (const [binding, id] of Object.entries(resources.r2)) {
    env[binding] = bucket(env[binding] as R2Bucket, id, meter, invocation);
  }
  for (const [binding, name] of Object.entries(resources.queues)) {
    const consumed = name in resources.consumers;
    env[binding] = producer(env[binding] as Queue, name, consumed, meter, invocation);
  }
  for (const binding of Object.keys(resources.objects)) {
    env[binding] = objects(env[binding] as DurableObjectNamespace, meter, invocation);
  }
}
