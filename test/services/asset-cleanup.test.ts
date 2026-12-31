import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  writeFile,
  stat,
  unlink,
  rmdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, beforeAll, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { connection, db } from "@src/db/client";
import { assetTable, postAssetTable, type NewAsset } from "@src/db/schema";
import { FileStorageService } from "@src/services/file-storage.service";
import { cleanExpired, runCleanup } from "@src/services/asset-cleanup";
import {
  seedAsset,
  seedPost,
  seedCategory,
  truncateAll,
} from "@test/helpers/seed";

vi.hoisted(() => vi.stubEnv("ASSET_PUBLIC_BASES", "https://api.example.com"));
const now = new Date("2026-12-30T15:00:00Z");
let storage: FileStorageService;
const { log } = Fastify();
let dir: string;
const files: string[] = [];
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "assets-131-"));
  vi.stubEnv("UPLOAD_DIR", dir);
  storage = new FileStorageService();
  await mkdir(path.join(dir, "images"));
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateAll();
});
afterAll(async () => {
  await connection.end();
  for (const file of files)
    await unlink(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  await rmdir(path.join(dir, "images"));
  await rmdir(dir);
  vi.unstubAllEnvs();
});
async function temp(overrides: Partial<NewAsset> = {}) {
  const row = await seedAsset({
    retentionStatus: "temporary",
    attachmentId: randomUUID(),
    uploadAdminId: 1,
    storageKey: "images/" + randomUUID() + ".png",
    expiresAt: now,
    ...overrides,
  });
  const file = storage.getFilePath(row.storageKey);
  files.push(file);
  await writeFile(file, "test");
  return { ...row, file };
}
async function state(id: number) {
  return (await db.select().from(assetTable).where(eq(assetTable.id, id)))[0];
}

it("catches up once per Seoul day at the inclusive 72h boundary", async () => {
  const due = await temp({ createdAt: new Date(now.getTime() - 72 * 3600000) });
  const future = await temp({ expiresAt: new Date(+now + 1000) });
  const permanent = await temp({ retentionStatus: "permanent" });
  const manual = await temp({ retentionStatus: "deleting" });
  await runCleanup(storage, log, new Date(+now - 1));
  expect(await stat(due.file)).toBeTruthy();
  await runCleanup(storage, log, now);
  expect(await state(due.id)).toMatchObject({
    retentionStatus: "deleted",
    attachmentId: due.attachmentId,
    storageKey: due.storageKey,
  });
  await expect(stat(due.file)).rejects.toMatchObject({ code: "ENOENT" });
  await runCleanup(storage, log, new Date(+now + 3600000 * 9));
  for (const a of [future, permanent, manual])
    expect(await stat(a.file)).toBeTruthy();
  await runCleanup(storage, log, new Date(+now + 3 * 86400000));
  expect((await state(future.id)).retentionStatus).toBe("deleted");
});

it("serializes workers and recovers old editor reservations including ENOENT", async () => {
  const stale = await temp({
    retentionStatus: "reserved",
    createdAt: new Date(+now - 7200000),
    expiresAt: null,
  });
  const fresh = await temp({
    retentionStatus: "reserved",
    createdAt: now,
    expiresAt: null,
  });
  const missing = await temp();
  await unlink(missing.file);
  const spy = vi.spyOn(storage, "deleteFile");
  await Promise.all([
    runCleanup(storage, log, now),
    runCleanup(storage, log, now),
  ]);
  expect(spy).toHaveBeenCalledTimes(2);
  for (const a of [stale, missing])
    expect((await state(a.id)).retentionStatus).toBe("deleted");
  expect(await stat(fresh.file)).toBeTruthy();
});

it("keeps referenced rows and refuses a run with incomplete backfill", async () => {
  const a = await temp();
  const b = await temp();
  const category = await seedCategory();
  for (const status of ["draft", "archived", "published"] as const) {
    const post = await seedPost(category.id, {
      status,
      visibility: "private",
      deletedAt: status === "published" ? now : null,
      thumbnailUrl: "/uploads/" + a.storageKey,
    });
    await db.insert(postAssetTable).values({ postId: post.id, assetId: a.id });
  }
  await expect(runCleanup(storage, log, now)).rejects.toThrow("verification");
  expect(await stat(b.file)).toBeTruthy();
  expect(await cleanExpired(db, storage, log, now)).toMatchObject({
    skipped: 1,
    removed: 1,
  });
  expect(await stat(a.file)).toBeTruthy();
});

it("retains claims through I/O and finalization failures and continues the batch", async () => {
  const a = await temp(),
    b = await temp(),
    c = await temp(),
    d = await temp();
  vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("claim"));
  vi.spyOn(storage, "deleteFile").mockRejectedValueOnce(new Error("EIO"));
  vi.spyOn(db, "update").mockImplementationOnce(() => {
    throw new Error("finalize");
  });
  expect(await cleanExpired(db, storage, log, now)).toMatchObject({
    failed: 3,
    removed: 1,
  });
  expect((await state(a.id)).retentionStatus).toBe("temporary");
  for (const row of [a, b]) expect(await stat(row.file)).toBeTruthy();
  for (const row of [b, c])
    expect((await state(row.id)).cleanupClaimed).toBe(true);
  for (const row of [c, d])
    await expect(stat(row.file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await runCleanup(storage, log, now)).toBe(true);
  for (const row of [a, b, c, d])
    expect((await state(row.id)).retentionStatus).toBe("deleted");
});

it("rechecks after concurrent promotion, reference insertion and upload completion", async () => {
  const post = await seedPost((await seedCategory()).id);
  for (const mode of ["save", "reference", "upload"]) {
    const row = await temp(
      mode === "upload"
        ? {
            retentionStatus: "reserved",
            createdAt: new Date(+now - 7200000),
            expiresAt: null,
          }
        : {},
    );
    let worker!: ReturnType<typeof cleanExpired>;
    await db.transaction(async (tx) => {
      await tx
        .select()
        .from(assetTable)
        .where(eq(assetTable.id, row.id))
        .for("update");
      const claim = vi.spyOn(db, "transaction");
      worker = cleanExpired(db, storage, log, now);
      await vi.waitFor(() => expect(claim).toHaveBeenCalled());
      claim.mockRestore();
      if (mode !== "reference")
        await tx
          .update(assetTable)
          .set(
            mode === "save"
              ? { retentionStatus: "permanent", expiresAt: null }
              : {
                  retentionStatus: "temporary",
                  expiresAt: new Date(+now + 72 * 3600000),
                },
          )
          .where(eq(assetTable.id, row.id));
      if (mode !== "upload")
        await tx
          .insert(postAssetTable)
          .values({ assetId: row.id, postId: post.id });
    });
    expect((await worker).removed).toBe(0);
    expect(await stat(row.file)).toBeTruthy();
  }
});
