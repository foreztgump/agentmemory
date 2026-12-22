import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { deleteImage, imageRefLockKey, saveImageToDisk, touchImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getSearchRuntime } from "../state/search-ports.js";
import type { EvictedImageRefCount } from "../types.js";
import { logger } from "../logger.js";

export async function getImageRefCount(kv: StateKV, filePath: string): Promise<number> {
  const count = await kv.get<number>(KV.imageRefs, filePath);
  return count ? Number(count) : 0;
}

async function getEvictedImageRefCount(kv: StateKV, filePath: string): Promise<EvictedImageRefCount> {
  return (await kv.get<EvictedImageRefCount>(KV.imageEvictedRefs, filePath)) ?? 0;
}

async function retainImage(kv: StateKV, filePath: string): Promise<void> {
  const current = await getImageRefCount(kv, filePath);
  await kv.set(KV.imageRefs, filePath, current + 1);
  await touchImage(filePath);
}

export function incrementImageRef(kv: StateKV, filePath: string): Promise<void> {
  return withKeyedLock(imageRefLockKey(filePath), () => retainImage(kv, filePath));
}

export function saveReferencedImage(kv: StateKV, base64Data: string): Promise<{ filePath: string; bytesWritten: number }> {
  return saveImageToDisk(base64Data, (filePath) => retainImage(kv, filePath));
}

export async function teardownImage(kv: StateKV, sdk: IIIClient, filePath: string, evictedRefCount = 0): Promise<number> {
  await kv.delete(KV.imageEmbeddings, filePath);
  getSearchRuntime().images?.remove(filePath);
  if (evictedRefCount > 0) {
    const staleCount = await getEvictedImageRefCount(kv, filePath);
    await kv.set(KV.imageEvictedRefs, filePath, staleCount + evictedRefCount);
  }
  await kv.delete(KV.imageRefs, filePath);
  await kv.delete(KV.retentionImageHolds, filePath);
  const { deletedBytes } = await deleteImage(filePath);
  if (deletedBytes > 0) {
    sdk.trigger({
      function_id: "mem::disk-size-delta",
      payload: { deltaBytes: -deletedBytes },
      action: TriggerAction.Void(),
    });
  }
  return deletedBytes;
}

export async function decrementImageRef(kv: StateKV, sdk: IIIClient, filePath: string): Promise<void> {
  return withKeyedLock(imageRefLockKey(filePath), async () => {
    const staleCount = await getEvictedImageRefCount(kv, filePath);
    if (staleCount > 0) {
      if (staleCount === 1) {
        await kv.delete(KV.imageEvictedRefs, filePath);
      } else {
        await kv.set(KV.imageEvictedRefs, filePath, staleCount - 1);
      }
      return;
    }

    const current = await getImageRefCount(kv, filePath);
    if (current <= 1) {
      await teardownImage(kv, sdk, filePath);
    } else {
      await kv.set(KV.imageRefs, filePath, current - 1);
    }
  });
}

export async function releaseImageRef(kv: StateKV, sdk: IIIClient, ownerId: string, filePath: string): Promise<void> {
  try {
    await decrementImageRef(kv, sdk, filePath);
  } catch (err) {
    logger.warn("Image reference release failed after delete", {
      ownerId,
      imageRef: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
