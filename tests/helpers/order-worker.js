import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { OrdersRepository } from "../../src/db/orders.repository.js";

function createDiskConnection(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");

  function makeRunner(query, params = []) {
    const cleanParams = params.map((p) => (p === undefined ? null : p));
    return {
      bind(...newParams) {
        return makeRunner(query, newParams);
      },
      async first(col) {
        const stmt = db.prepare(query);
        const row = stmt.get(...cleanParams);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const rows = stmt.all(...cleanParams);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const info = stmt.run(...cleanParams);
        return {
          success: true,
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  return {
    rawDb: db,
    prepare(query) {
      return makeRunner(query, []);
    },
    exec(sql) {
      return db.exec(sql);
    },
    close() {
      db.close();
    },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        db.exec("COMMIT;");
        return results;
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    },
  };
}

(async () => {
  const { dbFile, orderData, items } = workerData;
  let conn;
  try {
    conn = createDiskConnection(dbFile);
    const order = await OrdersRepository.createOrder(conn, orderData, items);
    parentPort.postMessage({ success: true, order });
  } catch (err) {
    parentPort.postMessage({ success: false, error: err?.message || String(err) });
  } finally {
    if (conn) {
      try {
        conn.close();
      } catch {}
    }
  }
})();
