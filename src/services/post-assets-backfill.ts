import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { MySql2Database } from "drizzle-orm/mysql2";
import * as schema from "@src/db/schema";
import { assetTable, postAssetTable, postTable } from "@src/db/schema";
import {
  extractAssetReferences,
  resolveAssetDestination,
} from "@src/services/asset-references";
import { createAssetFileChecker } from "@src/services/post-assets.service";
import { env } from "@src/shared/env";

export interface BackfillEvent {
  postId: number;
  field: "contentMd" | "thumbnailUrl";
  url: string;
  reason:
    | "external"
    | "missing"
    | "ambiguous"
    | "invalid"
    | "pending"
    | "unavailable";
}

function diagnosticUrl(url: string, reason: BackfillEvent["reason"]): string {
  // Private/draft/trash images can carry credentials or signed paths. External
  // references need only a post/field/reason diagnostic, never their destination.
  if (reason === "external") return "[external image]";
  if (reason === "pending") return "[pending image]";
  if (reason === "invalid") return "[invalid image URL]";
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";

    return parsed.toString();
  } catch {
    return url.split(/[?#]/, 1)[0];
  }
}

/** Run with old writers stopped. Each post commits independently, so retries are safe. */
export async function backfillPostAssets(
  db: MySql2Database<typeof schema>,
  options: {
    verifyOnly?: boolean;
    report?: (event: BackfillEvent) => void;
  } = {},
) {
  let cursor = 0;
  let posts = 0;
  let mismatches = 0;
  while (true) {
    const batch = await db
      .select({ id: postTable.id })
      .from(postTable)
      .where(gt(postTable.id, cursor))
      .orderBy(asc(postTable.id))
      .limit(100);
    if (!batch.length) break;
    for (const { id } of batch) {
      await db.transaction(async (tx) => {
        const [post] = await tx
          .select()
          .from(postTable)
          .where(eq(postTable.id, id))
          .for("update");
        if (!post) return;
        const refs = await extractAssetReferences(post);
        const resolved = refs.map((ref) => ({
          ref,
          destination: resolveAssetDestination(ref.url, env.ASSET_PUBLIC_BASES),
        }));
        const keys = resolved.flatMap(({ destination }) =>
          destination.kind === "internal" ? [destination.storageKey] : [],
        );
        const candidates = keys.length
          ? await tx
              .select()
              .from(assetTable)
              .where(inArray(assetTable.storageKey, keys))
          : [];
        const assets = new Map<string, typeof assetTable.$inferSelect>();
        for (const { id: assetId } of candidates.sort((a, b) => a.id - b.id)) {
          const [asset] = await tx
            .select()
            .from(assetTable)
            .where(eq(assetTable.id, assetId))
            .for("update");
          if (asset) assets.set(asset.storageKey, asset);
        }
        const expected = new Set<number>();
        const fileExists = createAssetFileChecker();
        for (const { ref, destination } of resolved) {
          let reason: BackfillEvent["reason"] | undefined;
          if (destination.kind !== "internal") reason = destination.kind;
          else {
            const asset = assets.get(destination.storageKey);
            if (!asset)
              reason = candidates.some(
                (item) =>
                  item.storageKey.toLowerCase() ===
                  destination.storageKey.toLowerCase(),
              )
                ? "ambiguous"
                : "missing";
            else if (
              asset.retentionStatus === "deleted" ||
              (asset.retentionStatus === "deleting" && !asset.cleanupClaimed)
            )
              reason = "missing";
            else if (asset.retentionStatus !== "permanent")
              reason = "unavailable";
            else if (!(await fileExists(asset.storageKey))) reason = "missing";
            else expected.add(asset.id);
          }
          if (reason)
            options.report?.({
              postId: id,
              field: ref.field,
              url: diagnosticUrl(ref.url, reason),
              reason,
            });
        }
        const current = await tx
          .select()
          .from(postAssetTable)
          .where(eq(postAssetTable.postId, id))
          .for("update");
        const currentIds = new Set(current.map((row) => row.assetId));
        const added = [...expected].filter(
          (assetId) => !currentIds.has(assetId),
        );
        const removed = [...currentIds].filter(
          (assetId) => !expected.has(assetId),
        );
        if (added.length || removed.length) mismatches++;
        if (!options.verifyOnly) {
          if (removed.length)
            await tx
              .delete(postAssetTable)
              .where(
                and(
                  eq(postAssetTable.postId, id),
                  inArray(postAssetTable.assetId, removed),
                ),
              );
          if (added.length)
            await tx
              .insert(postAssetTable)
              .values(added.map((assetId) => ({ postId: id, assetId })));
        }
        posts++;
      });
      cursor = id;
    }
  }

  return { posts, mismatches };
}
