import { initAdminApp, fetchAdminApi, showToast, openModal, closeModal, escapeHtml } from "./admin.js";

let allCategoriesCache = [];

async function loadCategories() {
  const tbody = document.getElementById("categories-tbody");
  try {
    const res = await fetchAdminApi("/api/v1/admin/categories");
    const categories = Array.isArray(res?.data) ? res.data : (res?.data?.categories || res?.data?.items || []);
    allCategoriesCache = categories;

    const parentSelect = document.getElementById("category-parent-select");
    if (parentSelect) {
      parentSelect.innerHTML =
        '<option value="">-- Danh mục gốc (Không có cấp cha) --</option>' +
        categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("");
    }

    if (!categories || categories.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">Chưa có danh mục sản phẩm nào được tạo.</td></tr>';
      return;
    }

    tbody.innerHTML = categories
      .map((c) => {
        const prodCount = Number(c.products_count ?? c.product_count ?? 0);
        return `
<tr>
<td>
<span class="cell-title">${escapeHtml(c.name)}</span>
<span class="cell-sub">${escapeHtml(c.description || "Chưa có mô tả danh mục")}</span>
</td>
<td><code>${escapeHtml(c.slug)}</code></td>
<td>
  ${c.access_scope === "seller_only"
    ? '<span class="badge badge-seller-only">SELLER ONLY</span>'
    : '<span class="badge badge-secondary">Công khai</span>'}
</td>
<td>${c.parent_name ? escapeHtml(c.parent_name) : '<span class="cell-sub">Danh mục gốc</span>'}</td>
<td><span class="badge badge-secondary">${prodCount} sản phẩm</span></td>
<td>
<div class="cell-actions">
<button type="button" class="btn btn-secondary btn-sm btn-edit-category" data-id="${escapeHtml(c.id)}" data-name="${escapeHtml(c.name)}">Sửa</button>
<button type="button" class="btn btn-secondary btn-sm btn-delete-category" data-id="${escapeHtml(c.id)}" data-name="${escapeHtml(c.name)}">Xóa</button>
</div>
</td>
</tr>
`;
      })
      .join("");

    // Event listener cho nút Sửa
    document.querySelectorAll(".btn-edit-category").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        try {
          const detailRes = await fetchAdminApi(`/api/v1/admin/categories/${encodeURIComponent(id)}`);
          const cat = detailRes?.data;
          if (!cat) return;

          document.getElementById("edit-cat-id").value = cat.id;
          document.getElementById("edit-cat-name").value = cat.name || "";
          document.getElementById("edit-cat-slug").value = cat.slug || "";
          document.getElementById("edit-cat-desc").value = cat.description || "";
          document.getElementById("edit-cat-sort").value = cat.sort_order ?? 0;
          document.getElementById("edit-cat-status").value = cat.status || "active";
          if (document.getElementById("edit-cat-access-scope")) {
            document.getElementById("edit-cat-access-scope").value = cat.access_scope || "public";
          }
          document.getElementById("edit-cat-image").value = cat.image_url || "";

          // Populate parent select loại bỏ chính nó để chống gán cha cho chính nó
          const editParentSelect = document.getElementById("edit-category-parent-select");
          if (editParentSelect) {
            editParentSelect.innerHTML =
              '<option value="">-- Danh mục gốc (Không có cấp cha) --</option>' +
              allCategoriesCache
                .filter((c) => c.id !== cat.id)
                .map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === cat.parent_id ? "selected" : ""}>${escapeHtml(c.name)}</option>`)
                .join("");
          }

          openModal("modal-edit-category");
        } catch (err) {
          showToast(err.message || "Không thể tải chi tiết danh mục.", "error");
        }
      });
    });

    // Event listener cho nút Xóa
    document.querySelectorAll(".btn-delete-category").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        const name = btn.getAttribute("data-name");
        if (confirm(`Bạn có chắc chắn muốn xóa danh mục "${name}" không?`)) {
          try {
            await fetchAdminApi(`/api/v1/admin/categories/${encodeURIComponent(id)}`, { method: "DELETE" });
            showToast("Đã xóa danh mục sản phẩm.", "success");
            loadCategories();
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="5" class="table-empty-cell table-error-cell">Lỗi tải danh mục: ${escapeHtml(err.message || "Không thể tải dữ liệu")}</td></tr>`;
    }
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;
  loadCategories();

  const btnOpen = document.getElementById("btn-open-create-category");
  if (btnOpen) {
    btnOpen.addEventListener("click", () => {
      document.getElementById("form-create-category").reset();
      openModal("modal-create-category");
    });
  }

  const formCreate = document.getElementById("form-create-category");
  if (formCreate) {
    formCreate.addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(formCreate);
      const payload = {
        name: formData.get("name"),
        slug: formData.get("slug") || undefined,
        parentId: formData.get("parentId") || null,
        description: formData.get("description") || "",
        sortOrder: parseInt(formData.get("sortOrder") || "0", 10),
        access_scope: formData.get("access_scope") || "public",
      };
      try {
        await fetchAdminApi("/api/v1/admin/categories", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("Đã tạo danh mục mới thành công.", "success");
        closeModal("modal-create-category");
        loadCategories();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  const formEdit = document.getElementById("form-edit-category");
  if (formEdit) {
    formEdit.addEventListener("submit", async (e) => {
      e.preventDefault();
      const catId = document.getElementById("edit-cat-id").value;
      if (!catId) return;

      const formData = new FormData(formEdit);
      const payload = {
        name: formData.get("name"),
        slug: formData.get("slug") || undefined,
        parentId: formData.get("parentId") || null,
        parent_id: formData.get("parentId") || null,
        description: formData.get("description") || "",
        sortOrder: parseInt(formData.get("sortOrder") || "0", 10),
        status: formData.get("status") || "active",
        imageUrl: formData.get("imageUrl") || null,
        image_url: formData.get("imageUrl") || null,
        access_scope: formData.get("access_scope") || "public",
      };

      try {
        await fetchAdminApi(`/api/v1/admin/categories/${encodeURIComponent(catId)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("Đã cập nhật danh mục thành công.", "success");
        closeModal("modal-edit-category");
        loadCategories();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }
});
