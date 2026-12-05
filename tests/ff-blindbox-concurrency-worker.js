/**
 * ZevX Store — Free Fire Blind Box Concurrency Worker Thread
 * (tests/ff-blindbox-concurrency-worker.js)
 */

import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const { scenario, workerId, dbPath } = workerData;

try {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");

  let result = null;

  switch (scenario) {
    case "SCENARIO_1_HOLD_RACE": {
      // 20 concurrent workers competing to create a hold on pool with 3 available accounts
      // Invariant: Total active held quantity + delivered accounts must NEVER exceed total pool accounts
      db.exec("BEGIN IMMEDIATE;");
      try {
        const stats = db.prepare(`
          SELECT
            (SELECT COUNT(*) FROM ff_blindbox_accounts WHERE pool_id = 'pool_race_depletion' AND status = 'available') AS available,
            (SELECT COALESCE(SUM(remaining_quantity), 0) FROM ff_blindbox_account_holds WHERE pool_id = 'pool_race_depletion' AND status = 'active') AS active_holds;
        `).get();

        const netAvailable = Number(stats.available) - Number(stats.active_holds);
        if (netAvailable >= 1) {
          const holdId = `hold_race_worker_${workerId}`;
          const orderItemId = `order_item_race_${workerId}`;
          const orderId = `order_race_${workerId}`;

          db.prepare(`
            INSERT INTO ff_blindbox_account_holds (
              id, pool_id, order_id, order_item_id, user_id, quantity, remaining_quantity,
              status, expires_at
            ) VALUES (?, 'pool_race_depletion', ?, ?, 'user_customer_race', 1, 1, 'active', datetime('now', '+30 minutes'));
          `).run(holdId, orderId, orderItemId);

          db.exec("COMMIT;");
          result = { acquired: true, workerId };
        } else {
          db.exec("ROLLBACK;");
          result = { acquired: false, workerId, reason: "OUT_OF_STOCK" };
        }
      } catch (err) {
        try { db.exec("ROLLBACK;"); } catch {}
        result = { acquired: false, workerId, error: err.message };
      }
      break;
    }

    case "SCENARIO_2_FULFILLMENT_IDEMPOTENCY": {
      // 10 concurrent threads simultaneously fulfilling the exact same paid order
      // Exactly 1 thread must succeed in claiming the hold and inserting the delivery
      db.exec("BEGIN IMMEDIATE;");
      try {
        const hold = db.prepare(`
          SELECT id, pool_id, order_id, order_item_id, status
          FROM ff_blindbox_account_holds
          WHERE id = 'hold_idemp_single' AND status = 'active';
        `).get();

        if (hold) {
          // Consume hold atomically
          db.prepare(`
            UPDATE ff_blindbox_account_holds
            SET status = 'consumed', remaining_quantity = 0, updated_at = datetime('now')
            WHERE id = 'hold_idemp_single';
          `).run();

          // Mark account delivered
          db.prepare(`
            UPDATE ff_blindbox_accounts
            SET status = 'delivered', order_id = 'ord_idemp_1', order_item_id = 'item_idemp_1', unit_index = 1, delivered_at = datetime('now')
            WHERE id = 'acc_idemp_1';
          `).run();

          // Insert immutable delivery
          db.prepare(`
            INSERT INTO ff_blindbox_account_deliveries (
              id, inventory_id, order_id, order_item_id, user_id, product_id, pool_id,
              unit_index, rarity_snapshot, weight_snapshot, delivered_at
            ) VALUES (?, 'acc_idemp_1', 'ord_idemp_1', 'item_idemp_1', 'user_customer_race', 'prod_race_ff', 'pool_race_idemp', 1, 'mythic', 1, datetime('now'));
          `).run(`del_idemp_worker_${workerId}`);

          db.exec("COMMIT;");
          result = { fulfilled: true, workerId };
        } else {
          db.exec("ROLLBACK;");
          // Hold already consumed by another concurrent worker thread
          result = { fulfilled: false, workerId, alreadyFulfilled: true };
        }
      } catch (err) {
        try { db.exec("ROLLBACK;"); } catch {}
        result = { fulfilled: false, workerId, error: err.message };
      }
      break;
    }

    case "SCENARIO_3_DELIVERY_CONTENTION": {
      // 10 concurrent threads each having their own distinct order, drawing from 10 available accounts
      // Each thread must acquire a unique account with zero duplication
      db.exec("BEGIN IMMEDIATE;");
      try {
        // Select an unassigned available account
        const availableAcc = db.prepare(`
          SELECT id, rarity_tier, weight
          FROM ff_blindbox_accounts
          WHERE pool_id = 'pool_race_contention' AND status = 'available'
          LIMIT 1;
        `).get();

        if (availableAcc) {
          const orderId = `ord_contention_${workerId}`;
          const orderItemId = `item_contention_${workerId}`;

          // Atomic CAS claim
          const updateRes = db.prepare(`
            UPDATE ff_blindbox_accounts
            SET status = 'delivered', order_id = ?, order_item_id = ?, unit_index = 1, delivered_at = datetime('now')
            WHERE id = ? AND status = 'available';
          `).run(orderId, orderItemId, availableAcc.id);

          if (updateRes.changes === 1) {
            db.prepare(`
              INSERT INTO ff_blindbox_account_deliveries (
                id, inventory_id, order_id, order_item_id, user_id, product_id, pool_id,
                unit_index, rarity_snapshot, weight_snapshot, delivered_at
              ) VALUES (?, ?, ?, ?, 'user_customer_race', 'prod_race_ff', 'pool_race_contention', 1, ?, ?, datetime('now'));
            `).run(`del_contention_${workerId}`, availableAcc.id, orderId, orderItemId, availableAcc.rarity_tier, availableAcc.weight);

            db.exec("COMMIT;");
            result = { acquired: true, workerId, accountId: availableAcc.id };
          } else {
            db.exec("ROLLBACK;");
            result = { acquired: false, workerId, reason: "CAS_FAILED" };
          }
        } else {
          db.exec("ROLLBACK;");
          result = { acquired: false, workerId, reason: "DEPLETED" };
        }
      } catch (err) {
        try { db.exec("ROLLBACK;"); } catch {}
        result = { acquired: false, workerId, error: err.message };
      }
      break;
    }

    default:
      result = { error: `Unknown scenario: ${scenario}` };
  }

  parentPort.postMessage(result);
} catch (fatal) {
  parentPort.postMessage({ error: fatal.message, stack: fatal.stack });
}
