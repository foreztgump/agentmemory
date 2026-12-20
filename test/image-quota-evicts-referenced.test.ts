import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "am-image-quota-"));
const previousHome = process.env.HOME;
process.env.HOME = home;

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { registerImageQuotaCleanup } = await import("../src/functions/image-quota-cleanup.js");
const { IMAGES_DIR } = await import("../src/utils/image-store.js");

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> => (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => Array.from(store.get(scope)?.values() ?? []) as T[],
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  const triggered: Array<{ function_id: string; payload: unknown }> = [];
  return {
    triggered,
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      functions.set(typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: unknown }) => {
      triggered.push(input);
      const fn = functions.get(input.function_id);
      return fn ? fn(input.payload) : undefined;
    },
  };
}

const KB = 1024;
const DAY_S = 86_400;

function writeImage(name: string, bytes: number, ageDays: number): string {
  const filePath = join(IMAGES_DIR, name);
  writeFileSync(filePath, Buffer.alloc(bytes, 1));
  const t = Date.now() / 1000 - ageDays * DAY_S;
  utimesSync(filePath, t, t);
  return filePath;
}

function dirBytes(): number {
  return readdirSync(IMAGES_DIR).reduce((sum, f) => sum + statSync(join(IMAGES_DIR, f)).size, 0);
}

describe("image quota cleanup when every image is still referenced", () => {
  let kv: ReturnType<typeof mockKV>;
  let sdk: ReturnType<typeof mockSdk>;

  beforeAll(() => {
    process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES = String(250 * KB);
  });

  afterAll(() => {
    delete process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES;
    process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(IMAGES_DIR, { recursive: true, force: true });
    mkdirSync(IMAGES_DIR, { recursive: true });
    kv = mockKV();
    sdk = mockSdk();
    registerImageQuotaCleanup(sdk as never, kv as never);
  });

  it("evicts the oldest referenced images until the store is under its limit", async () => {
    const oldest = writeImage("a.png", 100 * KB, 30);
    const middle = writeImage("b.png", 100 * KB, 20);
    const newest = writeImage("c.png", 100 * KB, 10);
    for (const p of [oldest, middle, newest]) await kv.set("mem:image-refs", p, 1);
    await kv.set("mem:image-embeddings", oldest, [0.1, 0.2]);

    const result = (await sdk.trigger({ function_id: "mem::image-quota-cleanup", payload: {} })) as {
      evicted: number;
      freedBytes: number;
    };

    expect(dirBytes()).toBeLessThanOrEqual(250 * KB);
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(middle)).toBe(true);
    expect(existsSync(newest)).toBe(true);
    expect(result.evicted).toBe(1);
    expect(result.freedBytes).toBe(100 * KB);
    expect(await kv.get("mem:image-refs", oldest)).toBeNull();
    expect(await kv.get("mem:image-embeddings", oldest)).toBeNull();
    expect(await kv.get("mem:image-refs", middle)).toBe(1);
  });

  it("evicts unreferenced images before referenced ones", async () => {
    const referencedOld = writeImage("a.png", 100 * KB, 30);
    const unreferencedNew = writeImage("b.png", 100 * KB, 20);
    const referencedNew = writeImage("c.png", 100 * KB, 10);
    await kv.set("mem:image-refs", referencedOld, 1);
    await kv.set("mem:image-refs", referencedNew, 1);

    await sdk.trigger({ function_id: "mem::image-quota-cleanup", payload: {} });

    expect(existsSync(unreferencedNew)).toBe(false);
    expect(existsSync(referencedOld)).toBe(true);
    expect(existsSync(referencedNew)).toBe(true);
  });

  it("keeps a recaptured image when an observation from before the eviction lets go of it", async () => {
    const { saveReferencedImage, decrementImageRef } = await import("../src/functions/image-refs.js");
    const pixels = Buffer.alloc(300 * KB, 7).toString("base64");
    const first = await saveReferencedImage(kv as never, pixels);
    await saveReferencedImage(kv as never, pixels);
    const t = Date.now() / 1000 - 30 * DAY_S;
    utimesSync(first.filePath, t, t);

    await sdk.trigger({ function_id: "mem::image-quota-cleanup", payload: {} });
    expect(existsSync(first.filePath)).toBe(false);

    const recaptured = await saveReferencedImage(kv as never, pixels);
    expect(recaptured.filePath).toBe(first.filePath);
    expect(existsSync(recaptured.filePath)).toBe(true);

    await decrementImageRef(kv as never, sdk as never, first.filePath);
    await decrementImageRef(kv as never, sdk as never, first.filePath);

    expect(existsSync(recaptured.filePath)).toBe(true);
    expect(await kv.get("mem:image-refs", recaptured.filePath)).toBe(1);

    await decrementImageRef(kv as never, sdk as never, recaptured.filePath);
    expect(existsSync(recaptured.filePath)).toBe(false);
  });

  it("leaves images inside the grace period alone", async () => {
    const fresh = join(IMAGES_DIR, "fresh.png");
    writeFileSync(fresh, Buffer.alloc(300 * KB, 1));
    await kv.set("mem:image-refs", fresh, 1);

    await sdk.trigger({ function_id: "mem::image-quota-cleanup", payload: {} });

    expect(existsSync(fresh)).toBe(true);
  });
});
