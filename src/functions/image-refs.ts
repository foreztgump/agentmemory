import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { deleteImage, imageRefLockKey, saveImageToDisk, touchImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getSearchRuntime } from "../state/search-ports.js";

export async function getImageRefCount(kv: StateKV, filePath: string): Promise<number> {
  const count = await kv.get<number>(KV.imageRefs, filePath);
  return count ? Number(count) : 0;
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

export async function teardownImage(kv: StateKV, sdk: IIIClient, filePath: string): Promise<number> {
  await kv.delete(KV.imageEmbeddings, filePath);
  getSearchRuntime().images?.remove(filePath);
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
    const current = await getImageRefCount(kv, filePath);
    if (current <= 1) {
      await teardownImage(kv, sdk, filePath);
    } else {
      await kv.set(KV.imageRefs, filePath, current - 1);
    }
  });
}
