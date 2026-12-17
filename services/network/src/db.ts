// The service's database: Postgres through `pg` in production, PGlite in the
// tests. Both take the same SQL with $1 parameters.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Several statements, no parameters. */
  exec(sql: string): Promise<void>;
  transaction<T>(run: (db: Db) => Promise<T>): Promise<T>;
}

export function pgDb(pool: pg.Pool): Db {
  // A connection the database drops while idle is replaced on the next query;
  // without a listener it would end the process.
  pool.on("error", (error) => console.error(`[db] ${error.message}`));
  const over = (client: pg.Pool | pg.PoolClient): Db => ({
    query: async (sql, params) => (await client.query(sql, params)).rows,
    exec: async (sql) => {
      await client.query(sql);
    },
    transaction: async (run) => {
      if (client !== pool) return run(over(client));
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const result = await run(over(connection));
        await connection.query("COMMIT");
        return result;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        connection.release();
      }
    },
  });
  return over(pool);
}

/** Applies the files in `dir` (001_name.sql, ...) that have not run yet, each in its own transaction. */
export async function migrate(db: Db, dir: string): Promise<string[]> {
  await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const done = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((row) => row.name));
  const files = (await readdir(dir)).filter((name) => /^[0-9]{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const applied: string[] = [];
  for (const name of files) {
    if (done.has(name)) continue;
    const sql = await readFile(join(dir, name), "utf8");
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    });
    applied.push(name);
  }
  return applied;
}
