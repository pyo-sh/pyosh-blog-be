import { and, eq, gt, isNotNull, lte, or, sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { backfillPostAssets } from "./post-assets-backfill";
import type { FileStorageService } from "./file-storage.service";
import type { FastifyInstance } from "fastify";
import { connection } from "@src/db/client";
import * as schema from "@src/db/schema";
import {
  assetTable as assets,
  cleanupRunTable,
  postAssetTable,
} from "@src/db/schema";
import { retryDeadlockedTransaction } from "@src/db/transaction-retry";
import { env } from "@src/shared/env";

const kst = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" });
const hour = 3600000;
type Database = MySql2Database<typeof schema>;
type Log = FastifyInstance["log"];
type Storage = Pick<FileStorageService, "deleteFile">;

// Reserved editor uploads hold the row lock throughout file I/O. Allow an
// additional hour for the gap between reservation commit and writer startup.
function eligible(now: Date) {
  return or(
    and(eq(assets.retentionStatus, "temporary"), lte(assets.expiresAt, now)),
    and(
      eq(assets.retentionStatus, "reserved"),
      isNotNull(assets.attachmentId),
      sql`UNIX_TIMESTAMP(${assets.createdAt}) <= ${Math.floor((now.getTime() - hour) / 1000)}`,
    ),
    and(
      eq(assets.retentionStatus, "deleting"),
      eq(assets.cleanupClaimed, true),
    ),
  );
}

async function claim(db: Database, id: number, now: Date) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(assets)
      .where(and(eq(assets.id, id), eligible(now)))
      .for("update");
    if (!row) return;
    const [ref] = await tx
      .select()
      .from(postAssetTable)
      .where(eq(postAssetTable.assetId, id))
      .limit(1)
      .for("update");
    if (ref) return;
    await tx
      .update(assets)
      .set({ retentionStatus: "deleting", cleanupClaimed: true })
      .where(eq(assets.id, id));

    return row.storageKey;
  });
}

export async function cleanExpired(
  db: Database,
  storage: Storage,
  log: Log,
  now: Date,
) {
  let cursor = 0;
  const counts = { removed: 0, failed: 0, skipped: 0 };
  for (;;) {
    const batch = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(gt(assets.id, cursor), eligible(now)))
      .orderBy(assets.id)
      .limit(100);
    if (!batch.length) return counts;
    for (const { id } of batch) {
      cursor = id;
      try {
        const key = await retryDeadlockedTransaction(() => claim(db, id, now));
        if (!key) {
          counts.skipped++;
          continue;
        }
        await storage.deleteFile(key);
        // Keep the unique storage and attachment keys as #130 tombstones.
        const [result] = await db
          .update(assets)
          .set({ retentionStatus: "deleted", cleanupClaimed: false })
          .where(
            and(
              eq(assets.id, id),
              eq(assets.storageKey, key),
              eq(assets.retentionStatus, "deleting"),
              eq(assets.cleanupClaimed, true),
            ),
          );
        if (result.affectedRows !== 1) throw new Error("Lost cleanup claim");
        counts.removed++;
      } catch (err) {
        counts.failed++;
        log.error({ err, assetId: id }, "Asset cleanup failed, will retry");
      }
    }
  }
}

// The lock and all queries share one session. Disconnecting releases the lock
// and prevents a stale worker from claiming more files.
export async function runCleanup(storage: Storage, log: Log, now = new Date()) {
  if (!env.ASSET_PUBLIC_BASES.length)
    throw new Error("Cleanup requires ASSET_PUBLIC_BASES");
  const session = await connection.getConnection();
  try {
    const db = drizzle(session, { schema, mode: "default" });
    const [rows] = await db.execute(
      sql`SELECT GET_LOCK(SHA2(CONCAT(DATABASE(), ':asset-cleanup'),256),0) AS acquired`,
    );
    if ((rows as unknown as Array<{ acquired: number }>)[0].acquired !== 1)
      return false;
    const day = kst.format(now);
    const [last] = await db
      .select()
      .from(cleanupRunTable)
      .where(eq(cleanupRunTable.id, 1));
    if (last && last.completedDay >= day) return true;
    let unsafe = false;
    const { mismatches } = await backfillPostAssets(db, {
      verifyOnly: true,
      report(event) {
        if (
          ["unavailable", "ambiguous", "pending", "invalid"].includes(
            event.reason,
          )
        ) {
          unsafe = true;
          log.warn(
            { postId: event.postId, reason: event.reason },
            "Asset cleanup blocked",
          );
        }
      },
    });
    if (unsafe || mismatches)
      throw new Error("Asset references failed verification");
    const counts = await cleanExpired(db, storage, log, now);
    log.info({ day, ...counts }, "Asset cleanup");
    if (counts.failed) return false;
    await db
      .insert(cleanupRunTable)
      .values({ id: 1, completedDay: day })
      .onDuplicateKeyUpdate({ set: { completedDay: day } });

    return true;
  } finally {
    session.destroy();
  }
}

export function registerAssetCleanup(app: FastifyInstance, storage: Storage) {
  let timer: NodeJS.Timeout;
  let active: Promise<void> | undefined;
  let stopped = false;
  let retryDelay = 60000;
  async function tick() {
    const now = new Date();
    let delay = retryDelay;
    retryDelay = Math.min(hour, retryDelay * 2);
    try {
      if (await runCleanup(storage, app.log, now)) {
        retryDelay = 60000;
        // Asia/Seoul midnight is 15:00 UTC. Catch up immediately on overrun.
        const next = new Date(now);
        next.setUTCHours(15, 0, 0, 0);
        if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
        delay = Math.max(0, next.getTime() - Date.now());
      }
    } catch (err) {
      app.log.error({ err }, "Asset cleanup deferred");
    }
    if (!stopped) timer = setTimeout(start, delay).unref();
  }
  function start() {
    active = tick();
  }
  app.addHook("onReady", async () => {
    start();
  });
  app.addHook("preClose", async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  });
}
