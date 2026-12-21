import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { connection } from "@src/db/client";
import type { RowDataPacket } from "mysql2";

describe("Asset retention migration", () => {
  it("preserves legacy rows and old inserts and rejects ambiguous storage mappings atomically", async () => {
    const table = `asset_migration_${randomUUID().replace(/-/g, "")}`;
    const initial = await readFile(
      "drizzle/0000_rainy_grim_reaper.sql",
      "utf8",
    );
    const create = initial
      .match(/CREATE TABLE `asset_tb` \([\s\S]*?\n\);/)![0]
      .replace(/asset_tb/g, table);
    const migration = (
      await readFile("drizzle/0013_asset_retention.sql", "utf8")
    )
      .replace(/`asset_tb`/g, `\`${table}\``)
      .replace(/asset_local_storage_check/g, `${table}_check`);
    await connection.query(create);
    try {
      await connection.query(
        `ALTER TABLE \`${table}\` ADD category_id int NOT NULL, ADD display_name varchar(200)`,
      );
      const insert = `INSERT INTO \`${table}\` (category_id, display_name, storage_provider, storage_key, mime_type, size_bytes) VALUES (2, 'Legacy', ?, ?, 'image/png', 70)`;
      await connection.query(insert, ["local", "2026/01/old.png"]);
      await connection.query(insert, ["local", "2026/01/old.png"]);
      await expect(connection.query(migration)).rejects.toMatchObject({
        code: "ER_DUP_ENTRY",
      });
      await connection.query(`DELETE FROM \`${table}\` WHERE id = 2`);
      await connection.query(insert, ["remote", "2026/01/remote.png"]);
      await expect(connection.query(migration)).rejects.toMatchObject({
        code: "ER_CHECK_CONSTRAINT_VIOLATED",
      });
      await connection.query(
        `DELETE FROM \`${table}\` WHERE storage_provider = 'remote'`,
      );
      const aliases = [
        "2026//01/old.png",
        "2026/./01/old.png",
        "2026/02/../01/old.png",
        "/2026/01/old.png",
        "2026/01/old.png/",
        "2026\\01\\old.png",
      ];
      for (const alias of aliases) {
        await connection.query(insert, ["local", alias]);
        await expect(connection.query(migration)).rejects.toMatchObject({
          code: "ER_CHECK_CONSTRAINT_VIOLATED",
        });
        await connection.query(
          `DELETE FROM \`${table}\` WHERE storage_key = ?`,
          [alias],
        );
      }
      await connection.query(migration);
      for (const alias of aliases)
        await expect(
          connection.query(insert, ["local", alias]),
        ).rejects.toMatchObject({ code: "ER_CHECK_CONSTRAINT_VIOLATED" });
      await connection.query(insert, ["local", "2026/01/legacy-new.png"]);
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM \`${table}\` ORDER BY id`,
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        storage_key: "2026/01/old.png",
        category_id: 2,
        display_name: "Legacy",
        retention_status: "permanent",
        expires_at: null,
      });
      expect(rows[1]).toMatchObject({
        retention_status: "permanent",
        expires_at: null,
        attachment_id: null,
      });
      await expect(
        connection.query(insert, ["local", "2026/01/old.png"]),
      ).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
    } finally {
      await connection.query(`DROP TABLE \`${table}\``);
    }
  });
});
