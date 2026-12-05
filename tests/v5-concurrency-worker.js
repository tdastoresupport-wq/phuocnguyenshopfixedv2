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
    case "SCENARIO_1_STOCK": {
      // 50 concurrent workers buying the last inventory item (stock = 1)
      const stmt = db.prepare(
        "UPDATE products SET stock_quantity = stock_quantity - 1, updated_at = datetime('now') WHERE id = 'prod_race_stock' AND stock_quantity >= 1;"
      );
      const res = stmt.run();
      result = {
        acquired: res.changes === 1,
        changes: res.changes,
      };
      break;
    }

    case "SCENARIO_2_IDEMPOTENCY": {
      // 20 concurrent workers claiming the same checkout idempotency key
      try {
        const stmt = db.prepare(`
          INSERT INTO orders (id, order_code, idempotency_key, customer_name, customer_email, subtotal, total_amount, payment_status, order_status)
          VALUES (?, ?, 'race_idemp_key_unique', 'Race Cust', 'race@zevx.store', 10000, 10000, 'unpaid', 'pending');
        `);
        const res = stmt.run(`ord_race_idemp_${workerId}`, `ZX-IDEMP-${workerId}`);
        result = {
          claimed: res.changes === 1,
          changes: res.changes,
        };
      } catch (err) {
        result = {
          claimed: false,
          error: err.message,
          isConstraint: String(err).includes("UNIQUE constraint failed") || String(err).includes("SQLITE_CONSTRAINT"),
        };
      }
      break;
    }

    case "SCENARIO_3_WEBHOOK": {
      // 30 concurrent webhooks delivering the identical provider transaction ID
      try {
        const stmt = db.prepare(`
          INSERT INTO payment_events (id, provider, provider_event_id, event_type, payload_hash, processing_status)
          VALUES (?, 'sepay', 'race_sepay_event_dup', 'payment_in', 'hash_dup_30', 'processing');
        `);
        const res = stmt.run(`pe_race_wh_${workerId}`);
        result = {
          processed: res.changes === 1,
          changes: res.changes,
        };
      } catch (err) {
        result = {
          processed: false,
          error: err.message,
          isConstraint: String(err).includes("UNIQUE constraint failed") || String(err).includes("SQLITE_CONSTRAINT"),
        };
      }
      break;
    }

    case "SCENARIO_4_WALLET_DEBIT": {
      // 20 concurrent wallet debit requests exceeding balance
      // Initial balance 50,000 VND, each thread wants 10,000 VND
      const stmt = db.prepare(`
        UPDATE wallet_accounts
        SET balance = balance - 10000, updated_at = datetime('now')
        WHERE user_id = 'user_race_wallet' AND balance >= 10000;
      `);
      const res = stmt.run();
      result = {
        debited: res.changes === 1,
        changes: res.changes,
      };
      break;
    }

    case "SCENARIO_5_ORDER_CANCEL": {
      // 20 concurrent order cancellation requests -> stock restored exactly once
      try {
        // Atomic guard via durable restoration table
        const insertRestoration = db.prepare(`
          INSERT INTO order_inventory_restorations (id, order_id, restored_by, items_count, restoration_details)
          VALUES (?, 'ord_race_cancel_1', 'admin_race', 3, '{"reason": "race_cancel"}');
        `);
        const restRes = insertRestoration.run(`rest_race_${workerId}`);
        if (restRes.changes === 1) {
          // Restore stock and cancel order
          db.prepare("UPDATE products SET stock_quantity = stock_quantity + 3 WHERE id = 'prod_race_cancel_item';").run();
          db.prepare("UPDATE orders SET order_status = 'cancelled', updated_at = datetime('now') WHERE id = 'ord_race_cancel_1';").run();
          result = { restored: true };
        } else {
          result = { restored: false };
        }
      } catch (err) {
        result = {
          restored: false,
          error: err.message,
          isConstraint: String(err).includes("UNIQUE constraint failed") || String(err).includes("SQLITE_CONSTRAINT"),
        };
      }
      break;
    }

    case "SCENARIO_6_SERVICE_CAPACITY": {
      // 20 concurrent service booking requests on capacity limit = 1
      const stmt = db.prepare(`
        UPDATE services
        SET current_queue = current_queue + 1, updated_at = datetime('now')
        WHERE id = 'srv_race_cap' AND (capacity_limit = 0 OR current_queue < capacity_limit);
      `);
      const res = stmt.run();
      result = {
        booked: res.changes === 1,
        changes: res.changes,
      };
      break;
    }

    case "SCENARIO_7_REFUND_EXTERNAL_REF": {
      // 20 concurrent refund confirmations on the same external reference
      try {
        const stmt = db.prepare(`
          UPDATE order_refund_requests
          SET status = 'refund_confirmed',
              external_reference = 'REF_EXT_RACE_CONCURRENT',
              updated_at = datetime('now')
          WHERE id = ?;
        `);
        const res = stmt.run(`req_race_${workerId}`);
        result = {
          confirmed: res.changes === 1,
          changes: res.changes,
        };
      } catch (err) {
        result = {
          confirmed: false,
          error: err.message,
          isConstraint: String(err).includes("UNIQUE constraint failed") || String(err).includes("SQLITE_CONSTRAINT"),
        };
      }
      break;
    }

    case "SCENARIO_8_CART_MERGE": {
      // 20 concurrent cart merge / creation operations on login
      try {
        const stmt = db.prepare(`
          INSERT INTO carts (id, user_id, status, created_at, updated_at)
          VALUES (?, 'user_race_cart', 'active', datetime('now'), datetime('now'));
        `);
        const res = stmt.run(`cart_race_${workerId}`);
        result = {
          created: res.changes === 1,
          changes: res.changes,
        };
      } catch (err) {
        result = {
          created: false,
          error: err.message,
          isConstraint: String(err).includes("UNIQUE constraint failed") || String(err).includes("SQLITE_CONSTRAINT"),
        };
      }
      break;
    }

    case "SCENARIO_9_SESSION_REVOCATION": {
      // 20 concurrent session revocation requests -> atomic revocation
      const stmt = db.prepare(`
        UPDATE user_sessions
        SET revoked_at = datetime('now')
        WHERE id = 'sess_race_rev_1' AND revoked_at IS NULL;
      `);
      const res = stmt.run();
      result = {
        revoked: res.changes === 1,
        changes: res.changes,
      };
      break;
    }

    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }

  parentPort.postMessage({ success: true, workerId, result });
} catch (error) {
  parentPort.postMessage({ success: false, workerId, error: error.message });
}
