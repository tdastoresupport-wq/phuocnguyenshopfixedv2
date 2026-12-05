/**
 * Worker Thread helper kiểm tra tranh chấp đồng thời thật trên SQLite WAL file
 * cho Phase 01 Durable Fulfillment Engine.
 */

import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { FulfillmentQueueService } from "../../src/services/fulfillment-queue.service.js";

function createFileD1Adapter(db) {
  function makeRunner(query, params = []) {
    return {
      bind(...newParams) {
        return makeRunner(query, newParams);
      },
      async first(col) {
        const stmt = db.prepare(query);
        const row = stmt.get(...params);
        if (!row) return null;
        if (col && typeof col === "string") return row[col];
        return row;
      },
      async all() {
        const stmt = db.prepare(query);
        const rows = stmt.all(...params);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = db.prepare(query);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  return {
    prepare(query) {
      return makeRunner(query, []);
    },
    exec(sql) {
      return db.exec(sql);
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

async function main() {
  const { dbPath, orderId, keyEncryptionKey, ownerTag, startAtMs } = workerData;
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA busy_timeout = 8000;");
  rawDb.exec("PRAGMA foreign_keys = ON;");

  const d1 = createFileD1Adapter(rawDb);
  const env = {
    DB: d1,
    APP_ENV: "test",
    KEY_ENCRYPTION_KEY: keyEncryptionKey,
  };

  // Đồng bộ thời điểm bắt đầu giữa các Worker Thread để tạo va chạm CAS tối đa
  while (Date.now() < startAtMs) {
    await new Promise((r) => setTimeout(r, 1));
  }

  try {
    const stats = await FulfillmentQueueService.processDueJobs(d1, {
      env,
      orderId,
      owner: ownerTag,
      limit: 10,
    });
    parentPort.postMessage({ ok: true, stats });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err?.message || String(err),
    });
  } finally {
    rawDb.close();
  }
}

main();
