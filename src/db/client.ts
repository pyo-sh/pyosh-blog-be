import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "./schema/index";
import { env } from "@src/shared/env";

/**
 * MySQL2 Connection Pool
 */
export const connection = mysql.createPool({
  timezone: "Z",
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PSWD,
  database: env.DB_DTBS,
});

// Drizzle serializes TIMESTAMP values as UTC wall time. Queue this before
// the first query on every physical session, including upload writers.
connection.on("connection", (session) => {
  session.query("SET time_zone = '+00:00'", (error) => {
    if (error) session.destroy();
  });
});

/**
 * Drizzle ORM Client
 */
export const db = drizzle(connection, { schema, mode: "default" });
