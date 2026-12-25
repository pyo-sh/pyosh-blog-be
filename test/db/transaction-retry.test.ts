import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  seedAsset,
  seedCategory,
  seedPost,
  truncateAll,
} from "@test/helpers/seed";
import { db } from "@src/db/client";
import { assetTable, postAssetTable } from "@src/db/schema";
import { retryDeadlockedTransaction } from "@src/db/transaction-retry";

describe("InnoDB transaction deadlock recovery", () => {
  beforeEach(truncateAll);

  it("retries a real first-reference gap-lock deadlock with promotion rolled back", async () => {
    const category = await seedCategory();
    const posts = [await seedPost(category.id), await seedPost(category.id)];
    const assets = [
      await seedAsset({ retentionStatus: "temporary" }),
      await seedAsset({ retentionStatus: "temporary" }),
    ];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attempts = [0, 0];
    let ready = 0;
    await Promise.all(
      posts.map((post, index) =>
        retryDeadlockedTransaction(() =>
          db.transaction(async (tx) => {
            attempts[index]++;
            const [asset] = await tx
              .select()
              .from(assetTable)
              .where(eq(assetTable.id, assets[index].id))
              .for("update");
            // A deadlock victim's first promotion must have rolled back before retry.
            expect(asset.retentionStatus).toBe("temporary");
            await tx
              .update(assetTable)
              .set({ retentionStatus: "permanent" })
              .where(eq(assetTable.id, asset.id));
            await tx
              .select()
              .from(postAssetTable)
              .where(eq(postAssetTable.postId, post.id))
              .for("update");
            if (attempts[index] === 1) {
              if (++ready === 2) release();
              await barrier;
            }
            await tx
              .insert(postAssetTable)
              .values({ postId: post.id, assetId: asset.id });
          }),
        ),
      ),
    );
    expect(attempts.reduce((a, b) => a + b)).toBe(3);
    expect(await db.select().from(postAssetTable)).toHaveLength(2);
    expect(
      (await db.select().from(assetTable)).every(
        (asset) => asset.retentionStatus === "permanent",
      ),
    ).toBe(true);
  });

  it("bounds deadlock retries and never retries other failures", async () => {
    let attempts = 0;
    await expect(
      retryDeadlockedTransaction(async () => {
        attempts++;
        throw { cause: { code: "ER_LOCK_DEADLOCK" } };
      }),
    ).rejects.toMatchObject({ cause: { code: "ER_LOCK_DEADLOCK" } });
    expect(attempts).toBe(3);
    attempts = 0;
    await expect(
      retryDeadlockedTransaction(async () => {
        attempts++;
        throw new Error("unrelated failure");
      }),
    ).rejects.toThrow("unrelated failure");
    expect(attempts).toBe(1);
  });
});
