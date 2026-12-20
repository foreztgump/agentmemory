import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { IMAGES_DIR, getMaxBytes, imageRefLockKey } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { logger } from "../logger.js";
import { getImageRefCount, teardownImage } from "./image-refs.js";

const GRACE_PERIOD_MS = 30_000;

function warnOnPathReadFailure(filePath: string, err: NodeJS.ErrnoException): null {
  if (err?.code !== "ENOENT") {
    logger.warn("Image quota cleanup could not read path", {
      filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

export function registerImageQuotaCleanup(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction(
    "mem::image-quota-cleanup",
    async () => {
      return withKeyedLock("system:cleanupLock", async () => {
        const cutoff = Date.now() - GRACE_PERIOD_MS;
        const files = await readdir(IMAGES_DIR).catch((err) => warnOnPathReadFailure(IMAGES_DIR, err));
        if (!files) return { success: true, evicted: 0, freedBytes: 0 };

        let totalSize = 0;
        const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
        for (const file of files) {
          if (file.startsWith(".")) continue;
          const filePath = join(IMAGES_DIR, file);
          const info = await stat(filePath).catch((err) => warnOnPathReadFailure(filePath, err));
          if (!info?.isFile()) continue;
          totalSize += info.size;
          if (info.mtimeMs <= cutoff) candidates.push({ filePath, mtimeMs: info.mtimeMs });
        }

        const limit = getMaxBytes();
        if (totalSize <= limit) {
          return { success: true, evicted: 0, freedBytes: 0, underQuota: true };
        }

        candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

        const totalToFree = totalSize - limit;
        let evicted = 0;
        let referencedEvicted = 0;
        let freedBytes = 0;
        const referencedPaths: string[] = [];

        async function evict(filePath: string, allowReferenced: boolean): Promise<void> {
          await withKeyedLock(imageRefLockKey(filePath), async () => {
            let refCount: number;
            try {
              refCount = await getImageRefCount(kv, filePath);
            } catch (err) {
              logger.error("Failed to read refCount; skipping eviction", {
                filePath,
                error: err instanceof Error ? err.message : String(err),
              });
              return;
            }

            if (refCount > 0 && !allowReferenced) {
              referencedPaths.push(filePath);
              return;
            }

            const info = await stat(filePath).catch((err) => warnOnPathReadFailure(filePath, err));
            if (!info?.isFile() || info.mtimeMs > cutoff) return;

            const deletedBytes = await teardownImage(kv, sdk, filePath, refCount);
            if (deletedBytes <= 0) return;
            freedBytes += deletedBytes;
            evicted++;
            if (refCount > 0) referencedEvicted++;
          });
        }

        for (const { filePath } of candidates) {
          if (freedBytes >= totalToFree) break;
          await evict(filePath, false);
        }
        for (const filePath of referencedPaths) {
          if (freedBytes >= totalToFree) break;
          await evict(filePath, true);
        }

        if (evicted > 0) {
          const freedMb = (freedBytes / (1024 * 1024)).toFixed(1);
          logger.info("Image quota cleanup complete", { evicted, freedMb, referencedEvicted });
        }

        return { success: true, evicted, freedBytes };
      });
    },
  );
}
