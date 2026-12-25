import { mysqlTable, int, primaryKey, index } from "drizzle-orm/mysql-core";
import { assetTable } from "./assets";
import { postTable } from "./posts";

export const postAssetTable = mysqlTable(
  "post_asset_tb",
  {
    postId: int("post_id")
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    assetId: int("asset_id")
      .notNull()
      .references(() => assetTable.id, { onDelete: "cascade" }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.postId, table.assetId] }),
    assetIdx: index("post_asset_asset_idx").on(table.assetId),
  }),
);

export type PostAsset = typeof postAssetTable.$inferSelect;
export type NewPostAsset = typeof postAssetTable.$inferInsert;
