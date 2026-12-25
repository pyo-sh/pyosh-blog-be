import { connection, db } from "@src/db/client";
import { backfillPostAssets } from "@src/services/post-assets-backfill";

async function main() {
  try {
    const verifyOnly = process.argv.includes("--verify-only");
    const result = await backfillPostAssets(db, {
      verifyOnly,
      report: (event) => console.log(JSON.stringify(event)),
    });
    console.log("[Post Assets]", result);
    const verified = verifyOnly
      ? result
      : await backfillPostAssets(db, { verifyOnly: true });
    if (verified.mismatches)
      throw new Error(
        `Asset relations incomplete: ${verified.mismatches} posts`,
      );
    console.log("[Post Assets] Verified", verified);
  } finally {
    await connection.end();
  }
}

main().catch((error: unknown) => {
  console.error("[Post Assets] Failed", error);
  process.exitCode = 1;
});
