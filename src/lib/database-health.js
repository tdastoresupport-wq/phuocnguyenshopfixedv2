import { safeError } from "./logger.js";
/**
 * Module kiểm tra và xử lý trạng thái kết nối & tính toàn vẹn Schema của Cloudflare D1 Database.
 *
 * Nhiệm vụ kiến trúc bắt buộc:
 * - Chặn trang bán hàng (HTML) khi D1 chưa kết nối hoặc lỗi.
 * - Kiểm tra nhẹ bằng câu lệnh SELECT 1 AS ok; trên luồng HTML thường nhật.
 * - Cung cấp kiểm tra toàn vẹn Schema (Bảng, cột cốt lõi, chỉ mục duy nhất, triggers, migrations) và Operational Health.
 * - Trả về giao diện bảo trì 503 an toàn, không để lộ thông tin nhạy cảm.
 */

export const REQUIRED_SCHEMA_TABLES = [
  "admin_audit_logs",
  "announcements",
  "banners",
  "cart_items",
  "carts",
  "categories",
  "idempotency_records",
  "media_assets",
  "order_inventory_restorations",
  "order_items",
  "order_refund_requests",
  "order_status_history",
  "orders",
  "payment_events",
  "payment_reconciliation_logs",
  "payment_transactions",
  "product_deliveries",
  "product_images",
  "products",
  "rate_limits",
  "reviews",
  "service_addons",
  "service_form_fields",
  "service_groups",
  "service_job_history",
  "service_orders",
  "service_packages",
  "services",
  "site_settings",
  "user_sessions",
  "users",
  "wallet_accounts",
  "wallet_ledger_entries",
  "wallet_topups",
  // Migration 0019 Tables
  "dashboard_net_resets",
  "product_key_inventory",
  "product_key_import_batches",
  "product_blindbox_items",
  "product_blindbox_import_batches",
  // Migration 0020 Tables (Reward Pools & Blind Box Engine)
  "reward_pools",
  "reward_pool_items",
  "product_reward_pools",
  "order_blindbox_rewards",
  // Migration 0021 Tables (Seller System & Wholesale)
  "product_price_tiers",
  "seller_profiles",
  "seller_carts",
  "seller_cart_items",
  // Migration 0022 Tables (ZevX FF Mystery Vault)
  "ff_blindbox_pools",
  "ff_blindbox_products",
  "ff_blindbox_accounts",
  "ff_blindbox_account_import_batches",
  "ff_blindbox_account_holds",
  "ff_blindbox_account_deliveries",
  // Migration 0023-0027 Tables (Security Center, Durable Fulfillment, WAF & Abuse Control)
  "security_events",
  "security_ip_blocks",
  "security_event_reviews",
  "security_policies",
  "security_waf_sync_logs",
  "order_fulfillment_jobs",
  "security_waf_block_verifications",
  "security_waf_verification_snapshots",
  "security_challenges",
  "security_challenge_clearances",
  "security_turnstile_replays",
];

export const CRITICAL_SCHEMA_INDEXES = [
  "uq_payment_transactions_one_pending_per_order",
  "uq_wallet_topups_one_pending_per_user",
  "uq_order_refund_active",
  "uq_order_refund_external_ref",
  "uq_payment_tx_provider_txid_paid",
  "uq_wallet_topups_provider_txid_completed",
  "uq_carts_one_active_per_user",
  // Migration 0019 Indexes
  "idx_orders_paid_at",
  "idx_dashboard_net_resets_reset_at",
  "uq_product_key_inventory_product_fingerprint",
  "idx_product_key_inventory_product_status",
  "idx_product_blindbox_product_status",
  // Migration 0020 Indexes
  "uq_order_blindbox_rewards_item",
  // Migration 0021 Indexes
  "uq_seller_carts_active_per_user",
  // Migration 0022 Indexes
  "uq_ff_blindbox_accounts_pool_fingerprint",
  "uq_ff_blindbox_holds_order_item",
  "uq_ff_blindbox_account_deliveries_inventory",
  "uq_ff_blindbox_account_deliveries_item_unit",
  // Migration 0023-0027 Indexes
  "idx_security_events_occurred_at",
  "idx_security_ip_blocks_target_status",
  "idx_order_fulfillment_jobs_due",
  "idx_order_fulfillment_jobs_lease",
  "idx_security_waf_block_verifications_state",
  "idx_security_challenges_ip_status",
  "idx_security_clearances_ip_active",
  "idx_security_turnstile_replays_expires",
];

export const CRITICAL_SCHEMA_COLUMNS = {
  orders: ["idempotency_key", "access_token_hash", "payment_reference", "paid_at", "order_channel"],
  products: ["delivery_mode", "is_unlimited", "reward_pool_id", "channel"],
  categories: ["access_scope"],
  order_items: ["delivery_content_snapshot", "price_tier_snapshot"],
  order_refund_requests: ["external_reference", "refund_type", "status"],
  // Migration 0022 Columns
  ff_blindbox_pools: ["compliance_status", "authorization_reference"],
  ff_blindbox_accounts: ["payload_ciphertext", "payload_iv", "payload_fingerprint", "rarity_tier", "weight", "status"],
  ff_blindbox_account_holds: ["remaining_quantity", "status", "expires_at"],
  ff_blindbox_account_deliveries: ["inventory_id", "order_item_id", "unit_index"],
  // Migration 0023-0027 Columns
  security_events: ["id", "occurred_at", "event_type", "severity", "ip_address"],
  security_ip_blocks: ["id", "target", "scope_type", "action_mode", "status", "waf_sync_status"],
  order_fulfillment_jobs: ["id", "order_id", "job_type", "status", "attempts", "max_attempts", "available_at"],
  security_waf_block_verifications: ["block_id", "enforcement_state", "list_verified", "rule_verified", "waf_protected"],
  security_challenges: ["id", "challenge_token_hash", "ip_address", "route_bucket", "status", "expires_at"],
  security_challenge_clearances: ["id", "clearance_token_hash", "ip_address", "revoked_at", "expires_at"],
};

export const CRITICAL_SCHEMA_TRIGGERS = [
  "trg_wallet_ledger_immutable_update",
  "trg_wallet_ledger_immutable_delete",
  "trg_admin_audit_immutable_update",
  "trg_admin_audit_immutable_delete",
  // Migration 0019 Triggers
  "trg_dashboard_net_resets_immutable_update",
  "trg_dashboard_net_resets_immutable_delete",
  "trg_product_key_inventory_prevent_delete_delivered",
  "trg_product_blindbox_prevent_delete_delivered",
  // Migration 0020 Triggers
  "trg_order_blindbox_rewards_no_update",
  "trg_order_blindbox_rewards_no_delete",
  // Migration 0022 Triggers
  "trg_ff_blindbox_accounts_prevent_delete_delivered",
  "trg_ff_blindbox_accounts_prevent_delivered_to_available",
  "trg_ff_blindbox_account_deliveries_immutable_update",
  "trg_ff_blindbox_account_deliveries_immutable_delete",
  "trg_ff_blindbox_account_holds_quantity_check",
];

export const KNOWN_MIGRATIONS = [
  "0001_create_users.sql",
  "0002_create_categories_products.sql",
  "0003_create_carts.sql",
  "0004_create_orders.sql",
  "0005_create_reviews.sql",
  "0006_create_store_settings.sql",
  "0007_create_media_and_audit_logs.sql",
  "0008_create_indexes.sql",
  "0009_order_idempotency_and_cart_enhancements.sql",
  "0010_rate_limiting_and_account_security.sql",
  "0011_admin_audit_and_media_indexes.sql",
  "0012_payment_automation_and_reconciliation.sql",
  "0013_digital_store_and_services.sql",
  "0014_create_wallet_tables.sql",
  "0015_payment_session_idempotency.sql",
  "0016_announcements.sql",
  "0017_order_restorations_and_refunds.sql",
  "0018_v5_financial_and_schema_hardening.sql",
  "0019_automatic_key_inventory_and_net_reset.sql",
  "0020_blind_box_pools_unlimited_inventory_and_orders.sql",
  "0021_seller_system_and_wholesale.sql",
  "0022_ff_blindbox_account_inventory.sql",
  "0023_security_events.sql",
  "0024_security_center.sql",
  "0025_order_fulfillment_jobs.sql",
  "0026_waf_enforcement_verification.sql",
  "0027_abuse_control_rate_limit_challenge.sql",
  "0028_white_label_brand_identity.sql",
];

export const OPTIONAL_SECURITY_MIGRATIONS = [
  "0023_security_events.sql",
  "0024_security_center.sql",
];

function resolveDatabaseBinding(envOrDb) {
  if (envOrDb?.DB && typeof envOrDb.DB.prepare === "function") {
    return envOrDb.DB;
  }
  if (typeof envOrDb?.prepare === "function") {
    return envOrDb;
  }
  return null;
}

/**
 * Thực hiện truy vấn kiểm tra sức khỏe nhẹ tới Cloudflare D1.
 *
 * @param {Record<string, any>} env Môi trường Worker chứa bindings
 * @returns {Promise<{ ok: boolean, state: 'connected' | 'not_configured' | 'disconnected', reason?: string }>}
 */
export async function checkDatabaseHealth(env) {
  const db = resolveDatabaseBinding(env);
  if (!db) {
    return {
      ok: false,
      state: "not_configured",
      reason: "D1_BINDING_MISSING",
    };
  }

  try {
    const result = await db.prepare("SELECT 1 AS ok;").first();

    const isConnected =
      result?.ok === 1 ||
      result?.connected === 1 ||
      (result && Object.values(result)[0] === 1);

    if (isConnected) {
      return {
        ok: true,
        state: "connected",
      };
    }

    return {
      ok: false,
      state: "disconnected",
      reason: "UNEXPECTED_RESULT",
    };
  } catch (error) {
    safeError("Phước Nguyễn Store", "D1 health check query failed:", error?.message || "Unknown error");
    return {
      ok: false,
      state: "disconnected",
      reason: "QUERY_FAILED",
    };
  }
}

/**
 * Sinh mã HTML cho trang thông báo 503 khi D1 chưa sẵn sàng hoặc mất kết nối.
 *
 * @param {'connected' | 'not_configured' | 'disconnected'} state
 * @returns {string}
 */
export function renderDatabaseUnavailableHtml(state = "disconnected") {
  const isNotConfigured = state === "not_configured";

  const statusLabel = isNotConfigured
    ? "Cơ sở dữ liệu chưa được cấu hình"
    : "Không thể kết nối cơ sở dữ liệu";

  const description = isNotConfigured
    ? "Hệ thống cơ sở dữ liệu Phước Nguyễn Store đang chờ quản trị viên hoàn tất thiết lập Cloudflare D1. Vui lòng quay lại sau ít phút."
    : "Hệ thống đang tạm thời mất kết nối với cơ sở dữ liệu trung tâm. Hệ thống sẽ tự động khôi phục ngay khi kết nối hoạt động trở lại.";

  const codeLabel = isNotConfigured ? "ERR_D1_NOT_CONFIGURED" : "ERR_D1_DISCONNECTED";

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow">
  <meta name="theme-color" content="#f6f7fb">
  <title>Phước Nguyễn Store — Hệ thống đang bảo trì tạm thời (503)</title>
  <link rel="icon" type="image/svg+xml" href="/assets/images/brand/favicon.svg">
  <link rel="stylesheet" href="/assets/css/maintenance.css">
</head>
<body>
  <main>
    <div class="brand-row">
      <img src="/assets/images/brand/phuoc-nguyen-store-logo.svg" alt="Phước Nguyễn Store" class="brand-logo" width="144" height="36">
      <span class="brand">Bảo trì 503</span>
    </div>
    <h1>Website tạm thời chưa sẵn sàng</h1>
    <p>${description}</p>
    <div class="status" role="status">
      <span class="dot" aria-hidden="true"></span>
      <span>${statusLabel}</span>
    </div>
    <div class="actions-row">
      <a href="/" class="retry-link">Thử tải lại trang</a>
    </div>
    <div class="footer-meta">
      Mã trạng thái: <strong>${codeLabel}</strong> (HTTP 503 Service Unavailable).<br>
      Hệ thống đang bảo trì kết nối dữ liệu an toàn; chi tiết máy chủ được ẩn để bảo vệ an ninh.
    </div>
  </main>
</body>
</html>`;
}

/**
 * Thực hiện kiểm tra toàn diện bảng, cột bắt buộc, chỉ mục bảo vệ tài chính và migrations đã áp dụng.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Object>}
 */
export async function checkDatabaseSchemaHealth(env) {
  const db = resolveDatabaseBinding(env);
  if (!db) {
    return {
      ok: false,
      state: "not_configured",
      reason: "D1_BINDING_MISSING",
      existingTables: [],
      missingTables: [...REQUIRED_SCHEMA_TABLES],
      missingIndexes: [...CRITICAL_SCHEMA_INDEXES],
      missingColumns: [],
      missingTriggers: [...CRITICAL_SCHEMA_TRIGGERS],
      missingMigrations: [...KNOWN_MIGRATIONS],
      appliedMigrationsCount: null,
      migrationCommand: "npx wrangler d1 migrations apply phuoc-nguyen-store-db --remote --env production",
    };
  }

  try {
    const masterRows = await db.prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger');"
    ).all();

    const existingTables = new Set();
    const existingIndexes = new Set();
    const existingTriggers = new Set();

    for (const row of masterRows?.results || []) {
      if (row.type === "table") existingTables.add(row.name);
      else if (row.type === "index") existingIndexes.add(row.name);
      else if (row.type === "trigger") existingTriggers.add(row.name);
    }

    const missingTables = REQUIRED_SCHEMA_TABLES.filter((t) => !existingTables.has(t));
    const missingIndexes = CRITICAL_SCHEMA_INDEXES.filter((idx) => !existingIndexes.has(idx));
    const missingTriggers = CRITICAL_SCHEMA_TRIGGERS.filter((trg) => !existingTriggers.has(trg));
    const missingColumns = [];

    for (const [tableName, cols] of Object.entries(CRITICAL_SCHEMA_COLUMNS)) {
      if (!existingTables.has(tableName)) {
        for (const col of cols) missingColumns.push(`${tableName}.${col}`);
        continue;
      }
      const pragmaRes = await db.prepare(`PRAGMA table_info(${tableName});`).all();
      const colNames = new Set((pragmaRes?.results || []).map((c) => c.name));
      for (const col of cols) {
        if (!colNames.has(col)) {
          missingColumns.push(`${tableName}.${col}`);
        }
      }
    }

    let appliedMigrations = [];
    let missingMigrations = [];
    if (existingTables.has("d1_migrations")) {
      try {
        const migRows = await db.prepare("SELECT name FROM d1_migrations;").all();
        appliedMigrations = (migRows?.results || []).map((m) => m.name);
        const appliedSet = new Set(appliedMigrations);
        missingMigrations = KNOWN_MIGRATIONS.filter((m) => !appliedSet.has(m));
      } catch {
        // d1_migrations read failure
      }
    } else {
      // Nếu d1_migrations không tồn tại (vd in-memory test runner), suy luận migration dựa trên schema thực tế
      if (
        !existingTables.has("dashboard_net_resets") ||
        !existingTables.has("product_key_inventory") ||
        missingColumns.some((c) => c.includes("paid_at") || c.includes("delivery_mode"))
      ) {
        missingMigrations.push("0019_automatic_key_inventory_and_net_reset.sql");
      }
      if (
        !existingTables.has("reward_pools") ||
        !existingTables.has("order_blindbox_rewards") ||
        !existingIndexes.has("uq_order_blindbox_rewards_item")
      ) {
        missingMigrations.push("0020_blind_box_pools_unlimited_inventory_and_orders.sql");
      }
      if (
        !existingTables.has("product_price_tiers") ||
        !existingTables.has("seller_profiles") ||
        !existingTables.has("seller_carts") ||
        !existingIndexes.has("uq_seller_carts_active_per_user")
      ) {
        missingMigrations.push("0021_seller_system_and_wholesale.sql");
      }
      if (
        !existingTables.has("ff_blindbox_pools") ||
        !existingTables.has("ff_blindbox_accounts") ||
        !existingTables.has("ff_blindbox_account_holds") ||
        !existingTables.has("ff_blindbox_account_deliveries") ||
        !existingIndexes.has("uq_ff_blindbox_accounts_pool_fingerprint") ||
        !existingIndexes.has("uq_ff_blindbox_account_deliveries_inventory")
      ) {
        missingMigrations.push("0022_ff_blindbox_account_inventory.sql");
      }
      if (
        !existingTables.has("security_events") ||
        !existingIndexes.has("idx_security_events_occurred_at")
      ) {
        missingMigrations.push("0023_security_events.sql");
      }
      if (
        !existingTables.has("security_ip_blocks") ||
        !existingTables.has("security_event_reviews") ||
        !existingTables.has("security_policies") ||
        !existingTables.has("security_waf_sync_logs")
      ) {
        missingMigrations.push("0024_security_center.sql");
      }
      if (
        !existingTables.has("order_fulfillment_jobs") ||
        !existingIndexes.has("idx_order_fulfillment_jobs_due")
      ) {
        missingMigrations.push("0025_order_fulfillment_jobs.sql");
      }
      if (
        !existingTables.has("security_waf_block_verifications") ||
        !existingTables.has("security_waf_verification_snapshots")
      ) {
        missingMigrations.push("0026_waf_enforcement_verification.sql");
      }
      if (
        !existingTables.has("security_challenges") ||
        !existingTables.has("security_challenge_clearances") ||
        !existingTables.has("security_turnstile_replays")
      ) {
        missingMigrations.push("0027_abuse_control_rate_limit_challenge.sql");
      }
    }

    const ok =
      missingTables.length === 0 &&
      missingIndexes.length === 0 &&
      missingColumns.length === 0 &&
      missingTriggers.length === 0 &&
      missingMigrations.length === 0;

    return {
      ok,
      state: ok ? "ready" : "schema_not_ready",
      reason: ok ? undefined : "MISSING_MIGRATIONS_OR_SCHEMA",
      tablesCount: existingTables.size,
      indexesCount: existingIndexes.size,
      triggersCount: existingTriggers.size,
      existingTables: Array.from(existingTables).filter((t) => !t.startsWith("sqlite_")).sort(),
      missingTables,
      missingIndexes,
      missingColumns,
      missingTriggers,
      missingMigrations,
      appliedMigrations,
      appliedMigrationsCount: appliedMigrations.length,
      migrationCommand: missingMigrations.length > 0
        ? "npx wrangler d1 migrations apply phuoc-nguyen-store-db --remote --env production"
        : null,
    };
  } catch (err) {
    safeError("Phước Nguyễn Store", "Schema health check error:", err?.message || err);
    return {
      ok: false,
      state: "error",
      reason: "SCHEMA_CHECK_FAILED",
      existingTables: [],
      missingTables: [...REQUIRED_SCHEMA_TABLES],
      missingIndexes: [...CRITICAL_SCHEMA_INDEXES],
      missingColumns: [],
      missingTriggers: [...CRITICAL_SCHEMA_TRIGGERS],
      missingMigrations: [...KNOWN_MIGRATIONS],
      appliedMigrationsCount: null,
      migrationCommand: "npx wrangler d1 migrations apply phuoc-nguyen-store-db --remote --env production",
    };
  }
}

/**
 * Kiểm tra sức khỏe vận hành tài chính & kho hàng (Operational Health & Invariant Telemetry).
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Object>}
 */
export async function checkOperationalHealth(env) {
  const schema = await checkDatabaseSchemaHealth(env);
  if (!schema.ok) {
    return {
      ok: false,
      schemaReady: false,
      schema,
      anomalies: null,
    };
  }

  try {
    const db = resolveDatabaseBinding(env);
    if (!db) {
      throw new Error("D1 binding unavailable");
    }
    const stuckThresholdIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    const nowIso = new Date().toISOString();
    const [
      stuckEventsRow,
      openReconRow,
      negativeStockRow,
      negativeQueueRow,
      walletMismatchRow,
      pendingManualRefundsRow,
      expiredActiveHoldsRow,
      paidOrderActiveHoldsRow,
      cancelledOrderActiveHoldsRow,
      deliveredMissingLedgerRow,
      ledgerMissingAccountRow,
      duplicateDeliveryAccountRow,
      fulfillmentCountsRow,
      paidMissingJobsRow,
    ] = await Promise.all([
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM payment_events WHERE processing_status = 'processing' AND julianday(received_at) <= julianday(?);"
        )
        .bind(stuckThresholdIso)
        .first(),
      db
        .prepare("SELECT COUNT(*) AS cnt FROM payment_reconciliation_logs WHERE status = 'pending';")
        .first(),
      db
        .prepare("SELECT COUNT(*) AS cnt FROM products WHERE stock_quantity < 0;")
        .first(),
      db
        .prepare("SELECT COUNT(*) AS cnt FROM services WHERE current_queue < 0;")
        .first(),
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM (
             SELECT wa.id, wa.balance, COALESCE(SUM(wle.amount), 0) AS ledger_sum
             FROM wallet_accounts wa
             LEFT JOIN wallet_ledger_entries wle ON wle.wallet_id = wa.id
             GROUP BY wa.id
             HAVING wa.balance != ledger_sum
           );`
        )
        .first(),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM order_refund_requests WHERE status = 'refund_pending_manual';"
        )
        .first(),
      // FF Blindbox Invariant Checks
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM ff_blindbox_account_holds WHERE status = 'active' AND datetime(expires_at) < datetime('now');"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM ff_blindbox_account_holds h JOIN orders o ON o.id = h.order_id WHERE o.payment_status = 'paid' AND h.status = 'active';"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM ff_blindbox_account_holds h JOIN orders o ON o.id = h.order_id WHERE o.order_status = 'cancelled' AND h.status = 'active';"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM ff_blindbox_accounts a LEFT JOIN ff_blindbox_account_deliveries d ON d.inventory_id = a.id WHERE a.status = 'delivered' AND d.id IS NULL;"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM ff_blindbox_account_deliveries d LEFT JOIN ff_blindbox_accounts a ON a.id = d.inventory_id WHERE a.id IS NULL;"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM (SELECT inventory_id, COUNT(*) as c FROM ff_blindbox_account_deliveries GROUP BY inventory_id HAVING c > 1);"
        )
        .first()
        .catch(() => ({ cnt: 0 })),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
             COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing_count,
             COALESCE(SUM(CASE WHEN status = 'retry' THEN 1 ELSE 0 END), 0) AS retry_count,
             COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead_count,
             COALESCE(SUM(CASE WHEN status = 'processing' AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) <= julianday(?) THEN 1 ELSE 0 END), 0) AS stuck_processing_count
           FROM order_fulfillment_jobs;`
        )
        .bind(nowIso)
        .first()
        .catch(() => null),
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM orders o
           WHERE o.payment_status = 'paid'
             AND o.order_status NOT IN ('cancelled', 'refunded')
             AND NOT EXISTS (
               SELECT 1 FROM order_fulfillment_jobs j WHERE j.order_id = o.id
             );`
        )
        .first()
        .catch(() => null),
    ]);

    const anomalies = {
      stuckPaymentEvents: Number(stuckEventsRow?.cnt || 0),
      openReconciliationItems: Number(openReconRow?.cnt || 0),
      negativeStockProducts: Number(negativeStockRow?.cnt || 0),
      negativeQueueServices: Number(negativeQueueRow?.cnt || 0),
      walletLedgerDiscrepancies: Number(walletMismatchRow?.cnt || 0),
      pendingManualRefunds: Number(pendingManualRefundsRow?.cnt || 0),
      expiredActiveHolds: Number(expiredActiveHoldsRow?.cnt || 0),
      paidOrderActiveHolds: Number(paidOrderActiveHoldsRow?.cnt || 0),
      cancelledOrderActiveHolds: Number(cancelledOrderActiveHoldsRow?.cnt || 0),
      deliveredMissingLedger: Number(deliveredMissingLedgerRow?.cnt || 0),
      ledgerMissingAccount: Number(ledgerMissingAccountRow?.cnt || 0),
      duplicateDeliveryAccount: Number(duplicateDeliveryAccountRow?.cnt || 0),
      deadFulfillmentJobs: Number(fulfillmentCountsRow?.dead_count || 0),
      stuckFulfillmentJobs: Number(fulfillmentCountsRow?.stuck_processing_count || 0),
      paidOrdersMissingFulfillmentJobs: Number(paidMissingJobsRow?.cnt || 0),
    };

    const invariantsHealthy =
      anomalies.negativeStockProducts === 0 &&
      anomalies.negativeQueueServices === 0 &&
      anomalies.walletLedgerDiscrepancies === 0 &&
      anomalies.deliveredMissingLedger === 0 &&
      anomalies.ledgerMissingAccount === 0 &&
      anomalies.duplicateDeliveryAccount === 0;

    return {
      ok: invariantsHealthy,
      schemaReady: true,
      schema,
      anomalies,
      fulfillmentQueue: {
        schemaReady: Boolean(fulfillmentCountsRow),
        pendingJobs: Number(fulfillmentCountsRow?.pending_count || 0),
        processingJobs: Number(fulfillmentCountsRow?.processing_count || 0),
        retryJobs: Number(fulfillmentCountsRow?.retry_count || 0),
        deadJobs: Number(fulfillmentCountsRow?.dead_count || 0),
        stuckProcessingJobs: Number(fulfillmentCountsRow?.stuck_processing_count || 0),
        paidOrdersMissingJobs: Number(paidMissingJobsRow?.cnt || 0),
      },
    };
  } catch (err) {
    safeError("Phước Nguyễn Store", "Operational health check error:", err?.message || err);
    return {
      ok: false,
      schemaReady: true,
      reason: "OPERATIONAL_CHECK_FAILED",
      schema,
      anomalies: null,
    };
  }
}
