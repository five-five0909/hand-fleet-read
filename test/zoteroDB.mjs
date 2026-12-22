/* A real SQLite database behind the parts of Zotero.DBConnection the add-on uses,
 * including the rules of Zotero's wrapper that are easy to miss. */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

export function zoteroSqlRules(sql, params) {
  assert.ok(!/^\s*(?:select|pragma)\n/iu.test(sql), `Zotero returns no rows unless SELECT is followed by a space: ${sql}`);
  assert.ok(!/like\s+['"]/iu.test(sql), `Zotero requires bound LIKE patterns: ${sql}`);
  const count = (sql.match(/\?/gu) || []).length;
  if (params?.length || count) assert.equal(params?.length || 0, count, `parameter count: ${sql}`);
  for (const value of params || []) assert.ok(value !== undefined && typeof value !== "boolean", `invalid parameter: ${sql}`);
}

export function DBConnection() {
  const raw = new DatabaseSync(":memory:");
  let inTransaction = false;
  const run = (sql, params = []) => {
    zoteroSqlRules(sql, params);
    const statement = raw.prepare(sql);
    if (!/^\s*(?:select|pragma)/iu.test(sql)) { statement.run(...params); return undefined; }
    return statement.all(...params).map((row) => new Proxy(row, {
      get(target, name) {
        if (name === "then" || typeof name === "symbol") return undefined;
        if (!(name in target)) throw new Error(`DB column '${String(name)}' not found`);
        return target[name];
      }
    }));
  };
  return {
    raw,
    async queryAsync(sql, params) { return run(sql, params); },
    async valueQueryAsync(sql, params) {
      zoteroSqlRules(sql, params);
      const row = raw.prepare(sql).get(...(params || []));
      return row ? Object.values(row)[0] : false;
    },
    async executeTransaction(task) {
      if (inTransaction) return task();
      inTransaction = true;
      raw.exec("BEGIN");
      try { const result = await task(); raw.exec("COMMIT"); return result; }
      catch (error) { raw.exec("ROLLBACK"); throw error; }
      finally { inTransaction = false; }
    },
    async closeDatabase() { raw.close(); },
    /** Test helpers */
    rows: () => raw.prepare("SELECT * FROM comparison_cache").all().map((row) => ({ ...row })),
    put: (row) => raw.prepare("INSERT OR REPLACE INTO comparison_cache (attachment_key, slot, fingerprint, payload, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.attachment_key, row.slot, row.fingerprint, typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload), row.updated_at)
  };
}
