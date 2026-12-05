import { initAdminApp, fetchAdminApi, showToast, escapeHtml } from "./admin.js";

let currentPage = 1;
let totalPages = 1;
let currentStatus = "";
let currentRating = "";
let currentSearch = "";

async function loadReviews(page = 1) {
  currentPage = page;
  const tbody = document.getElementById("reviews-tbody");
  try {
    const params = new URLSearchParams({ page: String(page), limit: "15" });
    if (currentStatus) params.set("status", currentStatus);
    if (currentRating) params.set("rating", currentRating);
    if (currentSearch) params.set("search", currentSearch);

    const res = await fetchAdminApi(`/api/v1/admin/reviews?${params.toString()}`);
    const reviews = Array.isArray(res?.data) ? res.data : (res?.data?.reviews || res?.data?.items || []);
    const total = res?.data?.total ?? reviews.length;
    totalPages = res?.data?.totalPages ?? Math.max(1, Math.ceil(total / 15));

    const infoEl = document.getElementById("review-pagination-info");
    const btnPrev = document.getElementById("btn-prev-reviews");
    const btnNext = document.getElementById("btn-next-reviews");

    if (infoEl) infoEl.textContent = `Trang ${page} / ${totalPages} · Tổng ${total} đánh giá`;
    if (btnPrev) btnPrev.disabled = page <= 1;
    if (btnNext) btnNext.disabled = page >= totalPages;

    if (!reviews || reviews.length === 0) {
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="table-empty-cell">Chưa có đánh giá khách hàng nào trong danh mục lọc này.</td></tr>';
      return;
    }

    if (tbody) {
      tbody.innerHTML = reviews
        .map((r) => {
          let statusBadge = '<span class="badge badge-warning">Chờ duyệt</span>';
          if (r.status === "approved") statusBadge = '<span class="badge badge-success">Đã duyệt</span>';
          else if (r.status === "rejected") statusBadge = '<span class="badge badge-danger">Từ chối</span>';

          const ratingText = r.rating !== null && r.rating !== undefined
            ? `${r.rating} / 5 điểm`
            : '<span class="cell-sub">Chưa chấm điểm</span>';

          return `
            <tr>
              <td><span class="cell-title">${escapeHtml(r.product_name || "Sản phẩm")}</span></td>
              <td>
                <span class="cell-title">${escapeHtml(r.author_username || "Khách")}</span>
                <span class="cell-sub">${escapeHtml(r.author_email || "")}</span>
              </td>
              <td><span class="rating-stars">${ratingText}</span></td>
              <td class="cell-review-body">${r.content ? escapeHtml(r.content) : '<span class="cell-sub">Không kèm bình luận chữ</span>'}</td>
              <td>${statusBadge}</td>
              <td>
                <div class="cell-actions">
                  ${r.status !== "approved" ? `<button type="button" class="btn btn-sm btn-approve-tone btn-approve" data-id="${escapeHtml(r.id)}">Duyệt</button>` : ""}
                  ${r.status !== "rejected" ? `<button type="button" class="btn btn-sm btn-reject-tone btn-reject" data-id="${escapeHtml(r.id)}">Từ chối</button>` : ""}
                  <button type="button" class="btn btn-secondary btn-sm btn-delete-review" data-id="${escapeHtml(r.id)}">Xóa</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join("");
    }

    document.querySelectorAll(".btn-approve").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await fetchAdminApi(`/api/v1/admin/reviews/${encodeURIComponent(btn.getAttribute("data-id"))}/status`, {
            method: "PUT",
            body: JSON.stringify({ status: "approved" }),
          });
          showToast("Đã phê duyệt đánh giá hiển thị công khai.", "success");
          loadReviews(currentPage);
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    document.querySelectorAll(".btn-reject").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await fetchAdminApi(`/api/v1/admin/reviews/${encodeURIComponent(btn.getAttribute("data-id"))}/status`, {
            method: "PUT",
            body: JSON.stringify({ status: "rejected" }),
          });
          showToast("Đã từ chối hiển thị đánh giá.", "info");
          loadReviews(currentPage);
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    document.querySelectorAll(".btn-delete-review").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (confirm("Bạn có chắc chắn muốn xóa vĩnh viễn đánh giá này không?")) {
          try {
            await fetchAdminApi(`/api/v1/admin/reviews/${encodeURIComponent(btn.getAttribute("data-id"))}`, {
              method: "DELETE",
            });
            showToast("Đã xóa đánh giá.", "success");
            loadReviews(currentPage);
          } catch (err) {
            showToast(err.message, "error");
          }
        }
      });
    });
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" class="table-error-cell">Không thể tải danh sách đánh giá: ${escapeHtml(err.message)}</td></tr>`;
    }
    showToast(err.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const authed = await initAdminApp();
  if (!authed) return;
  loadReviews(1);

  const filterStatus = document.getElementById("review-filter-status");
  if (filterStatus) {
    filterStatus.addEventListener("change", (e) => {
      currentStatus = e.target.value;
      loadReviews(1);
    });
  }

  const filterRating = document.getElementById("review-filter-rating");
  if (filterRating) {
    filterRating.addEventListener("change", (e) => {
      currentRating = e.target.value;
      loadReviews(1);
    });
  }

  const searchInput = document.getElementById("review-search-input");
  if (searchInput) {
    let timeout;
    searchInput.addEventListener("input", (e) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        currentSearch = e.target.value.trim();
        loadReviews(1);
      }, 350);
    });
  }

  document.getElementById("btn-prev-reviews")?.addEventListener("click", () => {
    if (currentPage > 1) loadReviews(currentPage - 1);
  });
  document.getElementById("btn-next-reviews")?.addEventListener("click", () => {
    if (currentPage < totalPages) loadReviews(currentPage + 1);
  });
});
