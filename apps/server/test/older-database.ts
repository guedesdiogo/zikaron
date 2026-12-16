// An older database for the recovery's tests (#98): `save()` copies the vault's tables, and
// `putBack()` puts the copy back and restarts the object, as a restore does at the next start.
import { runInDurableObject } from "cloudflare:test";
import { recoveryTables } from "../src/recovery.ts";

type Row = Record<string, SqlStorageValue>;
interface Table {
  name: string;
  /** Whether the copy keeps the `rowid`: not for the `WITHOUT ROWID` tables. */
  rowid: boolean;
  rows: Row[];
}
export type SavedDatabase = Table[];

/** The rows of each table a recovery covers; the full-text index follows `versions`. */
export function save(stub: DurableObjectStub): Promise<SavedDatabase> {
  return runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    return recoveryTables(sql)
      .filter((name) => name !== "versions_fts")
      .map((name) => {
        const created = sql
          .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = ?", name)
          .one().sql;
        const rowid = !/WITHOUT ROWID/i.test(created);
        const rows = sql
          .exec<Row>(`SELECT ${rowid ? "rowid AS saved_rowid, " : ""}* FROM "${name}"`)
          .toArray();
        return { name, rowid, rows };
      });
  });
}

/**
 * Puts the saved rows back in place of the current ones, rebuilds the full-text index and ends the
 * object, so no field kept in memory survives. The test takes a new stub.
 */
export async function putBack(stub: DurableObjectStub, saved: SavedDatabase): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      for (const table of saved) {
        sql.exec(`DELETE FROM "${table.name}"`);
        for (const { saved_rowid: rowid, ...row } of table.rows) {
          const columns = [...(table.rowid ? ["rowid"] : []), ...Object.keys(row)];
          const values = [...(table.rowid ? [rowid] : []), ...Object.values(row)];
          sql.exec(
            `INSERT INTO "${table.name}" (${columns.map((c) => `"${c}"`).join(", ")})
             VALUES (${columns.map(() => "?").join(", ")})`,
            ...values,
          );
        }
      }
      sql.exec("INSERT INTO versions_fts (versions_fts) VALUES ('rebuild')");
    });
  });
  await restart(stub);
}

/**
 * Ends the object, so its next start reads the database anew. A call of its own: an abort drops the
 * writes of the call it runs in.
 */
export async function restart(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => state.abort()).catch((error: unknown) => {
    if (!String(error).includes("abort()")) throw error;
  });
}
