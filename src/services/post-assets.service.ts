import { stat } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import { MySql2Database } from "drizzle-orm/mysql2";
import * as schema from "@src/db/schema";
import { assetTable, postAssetTable } from "@src/db/schema";
import { HttpError } from "@src/errors/http-error";
import {
  extractAssetReferences,
  extractPostAssetReferences,
  resolveAssetDestination,
  type InvalidAssetReference,
} from "@src/services/asset-references";
import { FileStorageService } from "@src/services/file-storage.service";
import { env } from "@src/shared/env";

type PostContent = { contentMd: string; thumbnailUrl?: string | null };
const storage = new FileStorageService();

export async function assetFileExists(storageKey: string): Promise<boolean> {
  try {
    return (await stat(storage.getFilePath(storageKey))).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** One physical check per storage key for the lifetime of a locked transaction. */
export function createAssetFileChecker() {
  const checks = new Map<string, Promise<boolean>>();

  return (storageKey: string): Promise<boolean> => {
    if (!checks.has(storageKey))
      checks.set(storageKey, assetFileExists(storageKey));

    return checks.get(storageKey)!;
  };
}

/** Caller holds the post row. Assets are always locked in ascending primary key order. */
export async function syncPostAssets(
  tx: MySql2Database<typeof schema>,
  postId: number,
  next: PostContent,
  previous?: PostContent,
  adminId?: number,
): Promise<void> {
  const { references: refs, pendingComments } =
    await extractPostAssetReferences(next);
  const oldRefs = previous ? await extractAssetReferences(previous) : [];
  // Legacy broken destinations may remain only in their original field.
  // Relationship identity still uses the post/asset pair, independently of field.
  const oldKeys = {
    contentMd: new Set<string>(),
    thumbnailUrl: new Set<string>(),
  };
  const oldInvalidUrls = {
    contentMd: new Set<string>(),
    thumbnailUrl: new Set<string>(),
  };
  for (const ref of oldRefs) {
    const destination = resolveAssetDestination(
      ref.url,
      env.ASSET_PUBLIC_BASES,
    );
    if (destination.kind === "internal")
      oldKeys[ref.field].add(destination.storageKey);
    else if (destination.kind === "invalid")
      oldInvalidUrls[ref.field].add(ref.url);
  }
  const resolved = refs.map((ref) => ({
    ref,
    destination: resolveAssetDestination(ref.url, env.ASSET_PUBLIC_BASES),
  }));
  const keys = [
    ...new Set(
      resolved.flatMap(({ destination }) =>
        destination.kind === "internal" ? [destination.storageKey] : [],
      ),
    ),
  ];
  // This must be the first snapshot read in the transaction: post lookup is a
  // locking read, and slug/tag reads follow synchronization. Candidate state is
  // never trusted: re-read each primary key with an exclusive current read.
  const candidates = keys.length
    ? await tx
        .select({ id: assetTable.id })
        .from(assetTable)
        .where(inArray(assetTable.storageKey, keys))
    : [];
  const assets = new Map<string, typeof assetTable.$inferSelect>();
  for (const { id } of candidates.sort((a, b) => a.id - b.id)) {
    const [asset] = await tx
      .select()
      .from(assetTable)
      .where(eq(assetTable.id, id))
      .for("update");
    if (asset) assets.set(asset.storageKey, asset);
  }
  const invalid: InvalidAssetReference[] = pendingComments;
  const fileExists = createAssetFileChecker();
  const ids = new Set<number>();
  const promote = new Map<number, typeof assetTable.$inferSelect>();
  for (const { ref, destination } of resolved) {
    if (destination.kind === "external") continue;
    if (destination.kind === "pending") {
      invalid.push({
        ...ref,
        reason: "pending",
        placeholderId: destination.placeholderId,
      });
      continue;
    }
    if (destination.kind === "invalid") {
      if (!oldInvalidUrls[ref.field].has(ref.url))
        invalid.push({ ...ref, reason: "invalid" });
      continue;
    }
    const asset = assets.get(destination.storageKey);
    const wasPresent = oldKeys[ref.field].has(destination.storageKey);
    let reason: InvalidAssetReference["reason"] | undefined;
    if (!asset || asset.retentionStatus === "deleted") reason = "missing";
    else if (asset.retentionStatus === "deleting") reason = "deleting";
    else if (asset.retentionStatus === "reserved") reason = "uploading";
    else if (
      asset.retentionStatus === "temporary" &&
      (!asset.expiresAt || asset.expiresAt.getTime() <= Date.now())
    )
      reason = "expired";
    else if (
      asset.retentionStatus === "temporary" &&
      asset.uploadAdminId !== adminId
    )
      reason = "missing";
    else if (!(await fileExists(asset.storageKey))) reason = "missing";
    if (reason) {
      // Preserve already stored broken permanent URLs without retaining a false relation.
      // Temporary/reserved assets never receive the legacy exception.
      if (
        wasPresent &&
        (!asset ||
          ["permanent", "deleting", "deleted"].includes(asset.retentionStatus))
      )
        continue;
      invalid.push({ ...ref, reason });
      continue;
    }
    ids.add(asset!.id);
    if (asset!.retentionStatus === "temporary") promote.set(asset!.id, asset!);
  }
  if (invalid.length) throw HttpError.assetReferences(invalid);
  // Recheck expiration immediately before promotion, after filesystem checks.
  for (const asset of promote.values()) {
    if (!asset.expiresAt || asset.expiresAt.getTime() <= Date.now()) {
      throw HttpError.assetReferences(
        resolved
          .filter(
            ({ destination }) =>
              destination.kind === "internal" &&
              destination.storageKey === asset.storageKey,
          )
          .map(({ ref }) => ({ ...ref, reason: "expired" })),
      );
    }
  }
  if (promote.size)
    await tx
      .update(assetTable)
      .set({ retentionStatus: "permanent", expiresAt: null })
      .where(inArray(assetTable.id, [...promote.keys()]));
  const current = await tx
    .select()
    .from(postAssetTable)
    .where(eq(postAssetTable.postId, postId))
    .for("update");
  const currentIds = new Set(current.map((row) => row.assetId));
  const removed = [...currentIds].filter((id) => !ids.has(id));
  const added = [...ids].filter((id) => !currentIds.has(id));
  if (removed.length)
    await tx
      .delete(postAssetTable)
      .where(
        and(
          eq(postAssetTable.postId, postId),
          inArray(postAssetTable.assetId, removed),
        ),
      );
  if (added.length)
    await tx
      .insert(postAssetTable)
      .values(added.map((assetId) => ({ postId, assetId })));
}
