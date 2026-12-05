/**
 * Repository thao tác với bảng services, service_groups, service_packages,
 * service_addons và service_form_fields trong Cloudflare D1.
 *
 * Mọi truy vấn sử dụng prepared statements với tham số ràng buộc an toàn.
 */

import { generateId } from "../lib/crypto.js";

function safeParseJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export class ServicesRepository {
  // ===========================================================================
  // 1. SERVICE GROUPS (Nhóm game / nền tảng)
  // ===========================================================================

  static async listGroups(db, { activeOnly = true } = {}) {
    const joinClause = activeOnly
      ? "LEFT JOIN services s ON g.id = s.group_id AND s.status = 'active'"
      : "LEFT JOIN services s ON g.id = s.group_id AND s.status != 'archived'";
    let sql = `
      SELECT g.*, COUNT(s.id) AS services_count
      FROM service_groups g
      ${joinClause}
    `;
    if (activeOnly) {
      sql += ` WHERE g.status = 'active'`;
    }
    sql += ` GROUP BY g.id ORDER BY g.sort_order ASC, g.name ASC`;
    const res = await db.prepare(sql).all();
    return res?.results || [];
  }

  static async findGroupById(db, id) {
    const sql = `SELECT * FROM service_groups WHERE id = ?`;
    return await db.prepare(sql).bind(id).first();
  }

  static async findGroupBySlug(db, slug) {
    const sql = `SELECT * FROM service_groups WHERE slug = ?`;
    return await db.prepare(sql).bind(slug).first();
  }

  static async createGroup(db, { name, slug, description, icon_url, sort_order = 0, status = "active" }) {
    const id = generateId("sg_");
    const sql = `
      INSERT INTO service_groups (id, name, slug, description, icon_url, sort_order, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `;
    await db
      .prepare(sql)
      .bind(id, name, slug, description || null, icon_url || null, Number(sort_order) || 0, status)
      .run();
    return await this.findGroupById(db, id);
  }

  static async updateGroup(db, id, { name, slug, description, icon_url, sort_order, status }) {
    const fields = [];
    const params = [];

    if (name !== undefined) {
      fields.push("name = ?");
      params.push(name);
    }
    if (slug !== undefined) {
      fields.push("slug = ?");
      params.push(slug);
    }
    if (description !== undefined) {
      fields.push("description = ?");
      params.push(description === "" ? null : description);
    }
    if (icon_url !== undefined) {
      fields.push("icon_url = ?");
      params.push(icon_url === "" ? null : icon_url);
    }
    if (sort_order !== undefined) {
      fields.push("sort_order = ?");
      params.push(Number(sort_order) || 0);
    }
    if (status !== undefined) {
      fields.push("status = ?");
      params.push(status);
    }

    if (fields.length > 0) {
      fields.push("updated_at = datetime('now')");
      params.push(id);
      await db.prepare(`UPDATE service_groups SET ${fields.join(", ")} WHERE id = ?`).bind(...params).run();
    }

    return await this.findGroupById(db, id);
  }

  static async countServicesByGroupId(db, groupId) {
    const row = await db
      .prepare("SELECT COUNT(*) AS cnt FROM services WHERE group_id = ?")
      .bind(groupId)
      .first();
    return Number(row?.cnt || 0);
  }

  static async deleteGroup(db, id) {
    const res = await db.prepare("DELETE FROM service_groups WHERE id = ?").bind(id).run();
    return Number(res?.meta?.changes || 0) > 0;
  }

  // ===========================================================================
  // 2. SERVICES CATALOG (Danh mục dịch vụ)
  // ===========================================================================

  static async findMany(db, options = {}) {
    const page = Math.max(1, parseInt(options.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const whereClauses = [];
    const params = [];

    // Lọc trạng thái (mặc định 'active' cho storefront)
    if (options.status && options.status !== "all") {
      whereClauses.push("s.status = ?");
      params.push(options.status);
    } else if (options.publicOnly) {
      whereClauses.push("s.status = 'active'");
    } else if (options.status !== "all") {
      whereClauses.push("s.status != 'archived'");
    }

    if (options.featured !== undefined && options.featured !== null) {
      whereClauses.push("s.featured = ?");
      params.push(options.featured ? 1 : 0);
    }

    const effectiveGroupId = options.groupId || options.group_id;
    if (effectiveGroupId) {
      whereClauses.push("s.group_id = ?");
      params.push(effectiveGroupId);
    }

    const effectiveGroupSlug = options.groupSlug || options.group_slug;
    if (effectiveGroupSlug) {
      whereClauses.push("g.slug = ?");
      params.push(effectiveGroupSlug);
    }

    if (options.search && typeof options.search === "string" && options.search.trim()) {
      whereClauses.push("(s.name LIKE ? OR s.short_description LIKE ?)");
      const term = `%${options.search.trim()}%`;
      params.push(term, term);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const countSql = `
      SELECT COUNT(*) as total 
      FROM services s
      LEFT JOIN service_groups g ON s.group_id = g.id
      ${whereSql}
    `;
    const countRow = await db.prepare(countSql).bind(...params).first();
    const total = countRow ? Number(countRow.total) : 0;

    const querySql = `
      SELECT 
        s.*,
        g.name AS group_name,
        g.slug AS group_slug,
        (SELECT MIN(price) FROM service_packages sp WHERE sp.service_id = s.id AND sp.is_active = 1) AS min_package_price,
        (SELECT COUNT(*) FROM service_packages sp WHERE sp.service_id = s.id AND sp.is_active = 1) AS packages_count,
        (SELECT COUNT(*) FROM service_addons sa WHERE sa.service_id = s.id AND sa.is_active = 1) AS addons_count,
        (SELECT COUNT(*) FROM service_form_fields sff WHERE sff.service_id = s.id AND sff.is_active = 1) AS fields_count
      FROM services s
      LEFT JOIN service_groups g ON s.group_id = g.id
      ${whereSql}
      ORDER BY s.sort_order ASC, s.created_at DESC
      LIMIT ? OFFSET ?
    `;
    const queryParams = [...params, limit, offset];
    const rows = await db.prepare(querySql).bind(...queryParams).all();

    return {
      items: rows?.results || [],
      total,
      page,
      limit,
      totalPages: total > 0 ? Math.ceil(total / limit) : 0,
    };
  }

  static async findBySlug(db, slug, { includeDraft = false } = {}) {
    let sql = `
      SELECT s.*, g.name AS group_name, g.slug AS group_slug
      FROM services s
      LEFT JOIN service_groups g ON s.group_id = g.id
      WHERE s.slug = ?
    `;
    if (!includeDraft) {
      sql += ` AND s.status IN ('active', 'paused')`;
    }
    const service = await db.prepare(sql).bind(slug).first();
    if (!service) return null;

    const [packages, addons, formFields] = await Promise.all([
      db.prepare("SELECT * FROM service_packages WHERE service_id = ? AND is_active = 1 ORDER BY sort_order ASC, price ASC").bind(service.id).all(),
      db.prepare("SELECT * FROM service_addons WHERE service_id = ? AND is_active = 1 ORDER BY sort_order ASC").bind(service.id).all(),
      db.prepare("SELECT * FROM service_form_fields WHERE service_id = ? AND is_active = 1 ORDER BY sort_order ASC").bind(service.id).all(),
    ]);

    return {
      ...service,
      packages: packages?.results || [],
      addons: addons?.results || [],
      form_fields: (formFields?.results || []).map((f) => ({
        ...f,
        options: safeParseJsonArray(f.options_json),
      })),
    };
  }

  static async findById(db, id) {
    const sql = `
      SELECT s.*, g.name AS group_name, g.slug AS group_slug
      FROM services s
      LEFT JOIN service_groups g ON s.group_id = g.id
      WHERE s.id = ?
    `;
    const service = await db.prepare(sql).bind(id).first();
    if (!service) return null;

    const [packages, addons, formFields] = await Promise.all([
      db.prepare("SELECT * FROM service_packages WHERE service_id = ? ORDER BY sort_order ASC").bind(id).all(),
      db.prepare("SELECT * FROM service_addons WHERE service_id = ? ORDER BY sort_order ASC").bind(id).all(),
      db.prepare("SELECT * FROM service_form_fields WHERE service_id = ? ORDER BY sort_order ASC").bind(id).all(),
    ]);

    return {
      ...service,
      packages: packages?.results || [],
      addons: addons?.results || [],
      form_fields: (formFields?.results || []).map((f) => ({
        ...f,
        options: safeParseJsonArray(f.options_json),
      })),
    };
  }

  static async createService(db, data) {
    const id = generateId("srv_");
    const estimatedDelivery = data.estimated_delivery_time ?? data.estimated_duration ?? "24 - 48 giờ";
    const sql = `
      INSERT INTO services (
        id, group_id, name, slug, short_description, description, thumbnail_url,
        included_work, excluded_work, prerequisites, preparation_guide,
        estimated_delivery_time, pricing_model, base_price, capacity_limit,
        current_queue, status, featured, sort_order, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        0, ?, ?, ?, datetime('now'), datetime('now')
      )
    `;
    await db.prepare(sql).bind(
      id,
      data.group_id || null,
      data.name,
      data.slug,
      data.short_description || null,
      data.description || null,
      data.thumbnail_url || null,
      data.included_work || null,
      data.excluded_work || null,
      data.prerequisites || null,
      data.preparation_guide || null,
      estimatedDelivery,
      data.pricing_model || "package",
      Math.max(0, Math.round(Number(data.base_price || 0))),
      Math.max(0, Math.round(Number(data.capacity_limit || 0))),
      data.status || "active",
      data.featured ? 1 : 0,
      Number(data.sort_order || 0)
    ).run();

    return await this.findById(db, id);
  }

  static async updateService(db, id, data) {
    const normalized = { ...data };
    if (normalized.estimated_delivery_time === undefined && normalized.estimated_duration !== undefined) {
      normalized.estimated_delivery_time = normalized.estimated_duration;
    }

    const fields = [];
    const params = [];

    const allowed = [
      "group_id", "name", "slug", "short_description", "description",
      "thumbnail_url", "included_work", "excluded_work", "prerequisites",
      "preparation_guide", "estimated_delivery_time", "pricing_model",
      "base_price", "capacity_limit", "status", "featured", "sort_order"
    ];

    for (const key of allowed) {
      if (normalized[key] !== undefined) {
        fields.push(`${key} = ?`);
        if (key === "featured") {
          params.push(normalized[key] ? 1 : 0);
        } else if (key === "base_price" || key === "capacity_limit") {
          params.push(Math.max(0, Math.round(Number(normalized[key] || 0))));
        } else if (key === "sort_order") {
          params.push(Number(normalized[key] || 0));
        } else {
          params.push(normalized[key] === "" && key === "group_id" ? null : normalized[key]);
        }
      }
    }

    if (fields.length === 0) return await this.findById(db, id);

    fields.push("updated_at = datetime('now')");
    params.push(id);

    const sql = `UPDATE services SET ${fields.join(", ")} WHERE id = ?`;
    await db.prepare(sql).bind(...params).run();

    return await this.findById(db, id);
  }

  static async archiveService(db, id) {
    await db.prepare("UPDATE services SET status = 'archived', updated_at = datetime('now') WHERE id = ?").bind(id).run();
    return { success: true, id, status: "archived" };
  }

  // ===========================================================================
  // 3. PACKAGES, ADDONS & FORM FIELDS
  // ===========================================================================

  static async findPackageById(db, id) {
    return await db.prepare("SELECT * FROM service_packages WHERE id = ?").bind(id).first();
  }

  static async addPackage(db, { service_id, name, description, price, original_price, is_default = 0, sort_order = 0 }) {
    const id = generateId("spkg_");
    const sql = `
      INSERT INTO service_packages (id, service_id, name, description, price, original_price, is_default, is_active, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, datetime('now'))
    `;
    await db.prepare(sql).bind(
      id,
      service_id,
      name,
      description || null,
      price,
      original_price || null,
      is_default ? 1 : 0,
      Number(sort_order) || 0
    ).run();
    return await this.findPackageById(db, id);
  }

  static async updatePackage(db, id, data) {
    const fields = [];
    const params = [];
    for (const key of ["name", "description", "price", "original_price", "is_default", "is_active", "sort_order"]) {
      if (data[key] !== undefined) {
        fields.push(`${key} = ?`);
        if (key === "is_default" || key === "is_active") {
          params.push(data[key] ? 1 : 0);
        } else if (key === "price") {
          params.push(Math.max(0, Math.round(Number(data[key] || 0))));
        } else if (key === "original_price") {
          params.push(data[key] === null || data[key] === "" ? null : Math.max(0, Math.round(Number(data[key]))));
        } else {
          params.push(data[key]);
        }
      }
    }
    if (fields.length > 0) {
      params.push(id);
      await db.prepare(`UPDATE service_packages SET ${fields.join(", ")} WHERE id = ?`).bind(...params).run();
    }
    return await this.findPackageById(db, id);
  }

  static async deletePackage(db, id) {
    const usageRow = await db
      .prepare("SELECT COUNT(*) AS cnt FROM service_orders WHERE package_id = ?")
      .bind(id)
      .first();
    if (Number(usageRow?.cnt || 0) > 0) {
      await db.prepare("UPDATE service_packages SET is_active = 0 WHERE id = ?").bind(id).run();
      return { success: true, id, deactivated: true };
    }
    await db.prepare("DELETE FROM service_packages WHERE id = ?").bind(id).run();
    return { success: true, id, deactivated: false };
  }

  static async findAddonById(db, id) {
    return await db.prepare("SELECT * FROM service_addons WHERE id = ?").bind(id).first();
  }

  static async addAddon(db, { service_id, name, description, price, is_required = 0, sort_order = 0 }) {
    const id = generateId("sadd_");
    const sql = `
      INSERT INTO service_addons (id, service_id, name, description, price, is_required, is_active, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, datetime('now'))
    `;
    await db.prepare(sql).bind(
      id,
      service_id,
      name,
      description || null,
      price,
      is_required ? 1 : 0,
      Number(sort_order) || 0
    ).run();
    return await this.findAddonById(db, id);
  }

  static async updateAddon(db, id, data) {
    const fields = [];
    const params = [];
    for (const key of ["name", "description", "price", "is_required", "is_active", "sort_order"]) {
      if (data[key] !== undefined) {
        fields.push(`${key} = ?`);
        if (key === "is_required" || key === "is_active") {
          params.push(data[key] ? 1 : 0);
        } else if (key === "price") {
          params.push(Math.max(0, Math.round(Number(data[key] || 0))));
        } else {
          params.push(data[key]);
        }
      }
    }
    if (fields.length > 0) {
      params.push(id);
      await db.prepare(`UPDATE service_addons SET ${fields.join(", ")} WHERE id = ?`).bind(...params).run();
    }
    return await this.findAddonById(db, id);
  }

  static async deleteAddon(db, id) {
    const usageRow = await db
      .prepare("SELECT COUNT(*) AS cnt FROM service_orders WHERE addons_snapshot_json LIKE ?")
      .bind(`%${id}%`)
      .first();
    if (Number(usageRow?.cnt || 0) > 0) {
      await db.prepare("UPDATE service_addons SET is_active = 0 WHERE id = ?").bind(id).run();
      return { success: true, id, deactivated: true };
    }
    await db.prepare("DELETE FROM service_addons WHERE id = ?").bind(id).run();
    return { success: true, id, deactivated: false };
  }

  static async findFormFieldById(db, id) {
    const row = await db.prepare("SELECT * FROM service_form_fields WHERE id = ?").bind(id).first();
    if (!row) return null;
    return { ...row, options: safeParseJsonArray(row.options_json) };
  }

  static async addFormField(db, {
    service_id,
    field_name,
    label,
    field_type = "text",
    placeholder,
    options_json,
    is_required = 0,
    help_text,
    helper_text,
    validation_regex,
    sort_order = 0,
  }) {
    const id = generateId("sff_");
    const effectiveHelpText = help_text ?? helper_text ?? null;
    const sql = `
      INSERT INTO service_form_fields (id, service_id, field_name, label, field_type, placeholder, options_json, is_required, help_text, validation_regex, sort_order, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
    `;
    await db.prepare(sql).bind(
      id,
      service_id,
      field_name,
      label,
      field_type,
      placeholder || null,
      typeof options_json === "string" ? options_json : (options_json ? JSON.stringify(options_json) : null),
      is_required ? 1 : 0,
      effectiveHelpText,
      validation_regex || null,
      Number(sort_order) || 0
    ).run();
    return await this.findFormFieldById(db, id);
  }

  static async updateFormField(db, id, data) {
    const normalized = { ...data };
    if (normalized.help_text === undefined && normalized.helper_text !== undefined) {
      normalized.help_text = normalized.helper_text;
    }

    const fields = [];
    const params = [];
    for (const key of ["field_name", "label", "field_type", "placeholder", "options_json", "is_required", "help_text", "validation_regex", "sort_order", "is_active"]) {
      if (normalized[key] !== undefined) {
        fields.push(`${key} = ?`);
        if (key === "is_required" || key === "is_active") {
          params.push(normalized[key] ? 1 : 0);
        } else if (key === "options_json") {
          const val = normalized[key] === null || normalized[key] === ""
            ? null
            : (typeof normalized[key] === "string" ? normalized[key] : JSON.stringify(normalized[key]));
          params.push(val);
        } else {
          params.push(normalized[key]);
        }
      }
    }
    if (fields.length > 0) {
      params.push(id);
      await db.prepare(`UPDATE service_form_fields SET ${fields.join(", ")} WHERE id = ?`).bind(...params).run();
    }
    return await this.findFormFieldById(db, id);
  }

  static async deleteFormField(db, id) {
    await db.prepare("DELETE FROM service_form_fields WHERE id = ?").bind(id).run();
    return { success: true, id };
  }
}
