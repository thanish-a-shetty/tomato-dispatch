import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { config } from "../config";
import { errText, log } from "./errors";

export const sql = new SQL(config.databaseUrl, { max: config.dbPool, idleTimeout: 60, connectionTimeout: 10 });
/** A transaction handle. Inside a transaction use only this, never the pool. */
export type Tx = any;
export const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
export const textArray = (values: string[]) => (sql as any).array(values, "TEXT");

export async function migrate(): Promise<void> {
  const schema = await Bun.file(new URL("../schema.sql", import.meta.url)).text();
  for (let attempt = 1; ; attempt++) {
    try {
      // The advisory lock stops two booting instances from racing on CREATE TABLE.
      await sql.begin(async (tx: Tx) => {
        await tx`SELECT pg_advisory_xact_lock(727274)`;
        await tx.unsafe(schema);
      });
      return;
    } catch (e: any) {
      const starting = !e?.errno || String(e.errno).startsWith("57") || String(e.errno).startsWith("08");
      if (!starting || attempt >= 20) throw e;
      log("warn", "database not ready, retrying", { attempt, error: errText(e) });
      await Bun.sleep(1500);
    }
  }
}
