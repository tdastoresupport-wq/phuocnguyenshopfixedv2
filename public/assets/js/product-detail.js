/**
 * Phước Nguyễn Store — Product Detail Controller (product-detail.js)
 *
 * Features:
 * - Loads product by ?slug=<slug> via GET /api/v1/products/:slug
 * - Resolves original SVG artwork via ZevXProductCard.resolveThumbnail
 * - Renders gallery, truthful stock & discount badges, delivery expectations,
 *   accessible quantity stepper, Buy Now + Add to Cart actions
 * - Safely formats both literal "\n" and newline characters into paragraphs/bullet lists
 * - Zero inline styles (uses .is-hidden class for CSP compliance)
 */
(() => {
  "use strict";

  const PLACEHOLDER_IMG = "/assets/images/placeholders/product-placeholder.svg";
  const BRANDED_LOADER = "/assets/images/brand/phuoc-nguyen-store-loader.svg";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getSlugFromUrl() {
    const params = new URLSearchParams(window.location.search);
    return params.get("slug") || "";
  }

  function formatCurrency(amount) {
    if (typeof amount !== "number" || isNaN(amount)) return "0 ₫";
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount);
  }

  function calculateDiscountPercent(price, originalPrice) {
    if (!originalPrice || originalPrice <= price) return null;
    return Math.round(((originalPrice - price) / originalPrice) * 100);
  }

  function getDeliveryExpectation(categorySlug = "") {
    const slug = String(categorySlug).toLowerCase();
    if (slug.includes("account")) {
      return "Bàn giao thông tin đăng nhập qua trang tra cứu đơn hàng hoặc email sau khi thanh toán được xác nhận.";
    }
    if (slug.includes("service")) {
      return "Nhân viên kỹ thuật liên hệ xác nhận lịch thực hiện theo thứ tự đơn đã thanh toán.";
    }
    if (slug.includes("ios")) {
      return "Cung cấp file cài đặt, chứng chỉ IPA hoặc cấu hình bản quyền iOS/iPadOS trực tiếp qua email.";
    }
    if (slug.includes("android")) {
      return "Cung cấp liên kết tải gói cài đặt APK an toàn và tài liệu hướng dẫn kích hoạt qua email.";
    }
    if (slug.includes("pc") || slug.includes("windows")) {
      return "Gửi license key hoặc mã kích hoạt phần mềm kèm link tải bộ cài Windows chính thức qua email.";
    }
    return "Bàn giao mã bản quyền / tài khoản số tự động qua email đăng ký đơn hàng sau khi đối soát thành công.";
  }

  function renderLoading() {
    const container = document.getElementById("product-detail-container");
    if (!container) return;

    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box is-loading";

    const spinner = document.createElement("img");
    spinner.className = "zevx-inline-loader-gif";
    spinner.src = BRANDED_LOADER;
    spinner.alt = "Đang tải sản phẩm";
    box.appendChild(spinner);

    const title = document.createElement("p");
    title.className = "state-desc";
    title.textContent = "Đang tải thông tin chi tiết sản phẩm...";
    box.appendChild(title);

    container.appendChild(box);
  }

  function renderError(message, retryFn) {
    const container = document.getElementById("product-detail-container");
    if (!container) return;
    container.replaceChildren();
    const box = document.createElement("div");
    box.className = "store-state-box";
    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = "error";
    visual.setAttribute("aria-hidden", "true");
    box.appendChild(visual);
    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = "Không Thể Tải Sản Phẩm";
    box.appendChild(title);
    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = message;
    box.appendChild(desc);
    const actions = document.createElement("div");
    actions.className = "store-state-actions";
    if (retryFn) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary btn-sm";
      retryBtn.textContent = "Thử tải lại";
      retryBtn.addEventListener("click", retryFn);
      actions.appendChild(retryBtn);
    }
    const backBtn = document.createElement("a");
    backBtn.className = "btn btn-outline btn-sm";
    backBtn.href = "/products.html";
    backBtn.textContent = "Quay về danh sách sản phẩm";
    actions.appendChild(backBtn);
    box.appendChild(actions);
    container.appendChild(box);
  }

  function renderNotFound(
    message = "Sản phẩm không tồn tại hoặc đã tạm ngừng kinh doanh."
  ) {
    const container = document.getElementById("product-detail-container");
    if (!container) return;

    container.replaceChildren();

    const box = document.createElement("div");
    box.className = "store-state-box";

    const visual = document.createElement("div");
    visual.className = "store-state-visual";
    visual.dataset.state = "error";
    visual.setAttribute("aria-hidden", "true");
    box.appendChild(visual);

    const title = document.createElement("h2");
    title.className = "state-title";
    title.textContent = "Không Tìm Thấy Sản Phẩm";
    box.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "state-desc";
    desc.textContent = message;
    box.appendChild(desc);

    const backBtn = document.createElement("a");
    backBtn.className = "btn btn-primary";
    backBtn.href = "/products.html";
    backBtn.textContent = "Quay về danh sách sản phẩm";
    box.appendChild(backBtn);

    container.appendChild(box);

    const breadcrumbName = document.getElementById("breadcrumb-product-name");
    if (breadcrumbName) breadcrumbName.textContent = "Không tìm thấy";
  }

  async function loadRelatedProducts(categorySlug, currentProductId) {
    const container = document.getElementById("related-products-container");
    const section = document.getElementById("related-products-section");
    if (!container || !categorySlug) return;

    try {
      const res = await window.ZevXAPI.getProducts({
        category: categorySlug,
        limit: 5,
      });
      const items = (res?.items || [])
        .filter((p) => p.id !== currentProductId)
        .slice(0, 4);

      if (items.length === 0) {
        if (section) section.classList.add("is-hidden");
        return;
      }

      if (section) section.classList.remove("is-hidden");
      container.replaceChildren();

      const grid = document.createElement("div");
      grid.className = "product-grid";

      items.forEach((p) => {
        grid.appendChild(window.ZevXProductCard.create(p));
      });

      container.appendChild(grid);
    } catch {
      if (section) section.classList.add("is-hidden");
    }
  }

  function renderFormattedDescription(rawText) {
    const wrap = document.createElement("div");
    wrap.className = "content-text";

    // Normalize both literal "\n" sequences and real newlines
    const normalized = String(rawText || "")
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\r\n/g, "\n");

    const blocks = normalized
      .split(/\n{2,}/)
      .map((b) => b.trim())
      .filter(Boolean);

    blocks.forEach((block) => {
      const lines = block
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      const isBulletList =
        lines.length > 1 && lines.every((l) => /^[-•*]\s+/.test(l));

      if (isBulletList) {
        const ul = document.createElement("ul");
        lines.forEach((line) => {
          const li = document.createElement("li");
          li.textContent = line.replace(/^[-•*]\s+/, "");
          ul.appendChild(li);
        });
        wrap.appendChild(ul);
      } else {
        lines.forEach((line) => {
          const p = document.createElement("p");
          p.textContent = line;
          wrap.appendChild(p);
        });
      }
    });

    return wrap;
  }

  function renderProductDetail(product) {
    try {
      let canonicalLink = document.querySelector('link[rel="canonical"]');
      if (!canonicalLink) {
        canonicalLink = document.createElement("link");
        canonicalLink.rel = "canonical";
        document.head.appendChild(canonicalLink);
      }
      canonicalLink.href = `${window.location.origin}/product-detail.html?slug=${encodeURIComponent(product.slug)}`;
    } catch {}

    const container = document.getElementById("product-detail-container");
    if (!container) return;

    document.title = `${product.name} — Phước Nguyễn Store`;

    const bcCat = document.getElementById("breadcrumb-category");
    const bcProd = document.getElementById("breadcrumb-product-name");
    if (bcCat) {
      bcCat.textContent = product.category_name || "Sản phẩm";
      bcCat.href = `/products.html?category=${encodeURIComponent(
        product.category_slug || ""
      )}`;
    }
    if (bcProd) {
      bcProd.textContent = product.name;
    }

    container.replaceChildren();

    const shell = document.createElement("div");
    shell.className = "product-detail-shell";

    // LEFT COLUMN: GALLERY
    const galleryCol = document.createElement("div");
    galleryCol.className = "product-gallery-col";

    const mainImgWrap = document.createElement("div");
    mainImgWrap.className = "product-gallery-main";

    const mainImg = document.createElement("img");
    mainImg.id = "gallery-main-image";
    const resolvedPrimaryImg = window.ZevXProductCard
      ? window.ZevXProductCard.resolveThumbnail(product)
      : product.thumbnail_url || PLACEHOLDER_IMG;
    mainImg.src = resolvedPrimaryImg;
    mainImg.alt = product.name;
    mainImg.onerror = () => {
      mainImg.onerror = null;
      mainImg.src = PLACEHOLDER_IMG;
    };
    mainImgWrap.appendChild(mainImg);

    const badgesWrap = document.createElement("div");
    badgesWrap.className = "product-badges";

    if (product.featured) {
      const featBadge = document.createElement("span");
      featBadge.className = "badge-tag badge-tag-hot";
      featBadge.textContent = "Nổi bật";
      badgesWrap.appendChild(featBadge);
    }

    const discount = calculateDiscountPercent(
      product.price,
      product.original_price
    );
    if (discount !== null) {
      const discBadge = document.createElement("span");
      discBadge.className = "badge-tag badge-tag-sale";
      discBadge.textContent = `Giảm ${discount}%`;
      badgesWrap.appendChild(discBadge);
    }
    if (badgesWrap.childNodes.length > 0) {
      mainImgWrap.appendChild(badgesWrap);
    }
    galleryCol.appendChild(mainImgWrap);

    const allImages = [resolvedPrimaryImg];
    if (Array.isArray(product.images) && product.images.length > 0) {
      product.images.forEach((imgObj) => {
        const u = imgObj.image_url || imgObj.thumbnail_url;
        if (u && !u.includes("product-placeholder.svg") && !allImages.includes(u)) {
          allImages.push(u);
        }
      });
    }

    if (allImages.length > 1) {
      const thumbsWrap = document.createElement("div");
      thumbsWrap.className = "product-gallery-thumbs";

      allImages.forEach((imgSrc, idx) => {
        const thumbBtn = document.createElement("button");
        thumbBtn.type = "button";
        thumbBtn.className = `gallery-thumb-btn ${idx === 0 ? "active" : ""}`;
        thumbBtn.setAttribute("aria-label", `Xem ảnh số ${idx + 1}`);

        const thumbImg = document.createElement("img");
        thumbImg.src = imgSrc;
        thumbImg.alt = `${product.name} ảnh ${idx + 1}`;
        thumbImg.onerror = () => {
          thumbImg.onerror = null;
          thumbImg.src = PLACEHOLDER_IMG;
        };
        thumbBtn.appendChild(thumbImg);

        thumbBtn.addEventListener("click", () => {
          mainImg.src = imgSrc;
          thumbsWrap
            .querySelectorAll(".gallery-thumb-btn")
            .forEach((b) => b.classList.remove("active"));
          thumbBtn.classList.add("active");
        });

        thumbsWrap.appendChild(thumbBtn);
      });

      galleryCol.appendChild(thumbsWrap);
    }

    shell.appendChild(galleryCol);

    // RIGHT COLUMN: PRODUCT INFO & ACTIONS
    const infoCol = document.createElement("div");
    infoCol.className = "product-info-col";

    const metaRow = document.createElement("div");
    metaRow.className = "product-meta-row";

    if (product.category_name) {
      const catBadge = document.createElement("a");
      catBadge.className = "product-category-link";
      catBadge.href = `/products.html?category=${encodeURIComponent(
        product.category_slug || ""
      )}`;
      catBadge.textContent = product.category_name;
      metaRow.appendChild(catBadge);
    }

    if (product.sku) {
      const skuTag = document.createElement("span");
      skuTag.className = "product-sku-tag";
      skuTag.textContent = `SKU: ${product.sku}`;
      metaRow.appendChild(skuTag);
    }
    if (product.is_ff_vault) {
      const modeTag = document.createElement("span");
      modeTag.className = "product-mode-badge ff-vault-badge";
      modeTag.textContent = "🔥 TÚI MÙ ACC FREE FIRE";
      metaRow.appendChild(modeTag);
    } else if (product.product_type === "blind_box" || product.delivery_mode === "blindbox_pool") {
      const modeTag = document.createElement("span");
      modeTag.className = "product-mode-badge blindbox-badge";
      modeTag.textContent = "TÚI MÙ / BLIND BOX";
      metaRow.appendChild(modeTag);
    } else if (product.delivery_mode === "key_pool") {
      const modeTag = document.createElement("span");
      modeTag.className = "product-mode-badge key-pool-badge";
      modeTag.textContent = "KHO KEY TỰ ĐỘNG";
      metaRow.appendChild(modeTag);
    }
    infoCol.appendChild(metaRow);

    const title = document.createElement("h1");
    title.className = "product-detail-title";
    title.textContent = product.name;
    infoCol.appendChild(title);

    const priceBox = document.createElement("div");
    priceBox.className = "product-price-box";

    const currentPrice = document.createElement("span");
    currentPrice.className = "product-current-price";
    currentPrice.textContent = formatCurrency(product.price);
    priceBox.appendChild(currentPrice);

    if (product.original_price && product.original_price > product.price) {
      const oldPrice = document.createElement("span");
      oldPrice.className = "product-detail-original-price";
      oldPrice.textContent = formatCurrency(product.original_price);
      priceBox.appendChild(oldPrice);

      const saveAmount = document.createElement("span");
      saveAmount.className = "product-save-badge";
      saveAmount.textContent = `Tiết kiệm ${formatCurrency(
        product.original_price - product.price
      )}`;
      priceBox.appendChild(saveAmount);
    }

    const isUnlimited = Boolean(product.is_unlimited);
    const stockQty = Number(product.stock_quantity || 0);
    const stockStatus = document.createElement("div");
    stockStatus.className = "product-stock-status";
    if (isUnlimited) {
      stockStatus.classList.add("in-stock", "is-unlimited-stock");
      stockStatus.textContent = "Tình trạng kho: Vô hạn sản phẩm (Sẵn sàng cung cấp)";
    } else if (stockQty > 0) {
      stockStatus.classList.add("in-stock");
      stockStatus.textContent = `Tình trạng kho: Còn ${stockQty} sản phẩm sẵn sàng đặt mua`;
    } else {
      stockStatus.classList.add("out-of-stock");
      stockStatus.textContent = "Tình trạng kho: Tạm hết hàng";
    }
    priceBox.appendChild(stockStatus);
    infoCol.appendChild(priceBox);

    if (product.short_description) {
      const shortDesc = document.createElement("p");
      shortDesc.className = "product-short-description";
      shortDesc.textContent = product.short_description;
      infoCol.appendChild(shortDesc);
    }

    const trustBox = document.createElement("div");
    trustBox.className = "product-trust-specs";

    let deliveryDesc = getDeliveryExpectation(product.category_slug);
    if (product.is_ff_vault) {
      deliveryDesc = "Hệ thống tự động quay ngẫu nhiên bảo mật từ kho tài khoản Free Fire của Phước Nguyễn Store và bàn giao ngay khi thanh toán thành công.";
    }
    if (product.delivery_mode === "key_pool") {
      deliveryDesc = "Hệ thống tự động phát ngẫu nhiên License Key độc lập từ kho bảo mật AES-256 ngay khi thanh toán thành công.";
    } else if (product.delivery_mode === "blindbox_pool") {
      deliveryDesc = "Hệ thống tự động mở ngẫu nhiên 1 link tải file độc lập từ kho Túi Mù ngay khi thanh toán thành công.";
    }

    const specs = [
      {
        title: "Phương thức bàn giao: ",
        desc: deliveryDesc,
      },
      {
        title: "Thanh toán & đối soát: ",
        desc: "Chuyển khoản ngân hàng VietQR theo đúng mã đơn hàng; theo dõi tiến độ trực tiếp.",
      },
      {
        title: "Chính sách bảo vệ: ",
        desc: "Đổi mới hoặc hoàn tiền nếu sản phẩm giao không đúng mô tả theo Chính sách bảo hành.",
      },
    ];

    if (product.delivery_mode === "blindbox_pool") {
      specs.push({
        title: "Minh bạch Túi Mù: ",
        desc: "Xác suất nhận các link file trong kho là đồng đều (Uniform Random) hoặc theo cấu hình. Kết quả mở túi mù lưu vĩnh viễn trong đơn hàng.",
      });
    }

    specs.forEach((s) => {
      const itemEl = document.createElement("div");
      itemEl.className = "product-trust-spec-item";

      const bullet = document.createElement("span");
      bullet.className = "trust-spec-bullet";
      bullet.setAttribute("aria-hidden", "true");
      itemEl.appendChild(bullet);

      const textWrap = document.createElement("div");
      const sLabel = document.createElement("strong");
      sLabel.textContent = s.title;
      textWrap.appendChild(sLabel);
      textWrap.appendChild(document.createTextNode(s.desc));

      itemEl.appendChild(textWrap);
      trustBox.appendChild(itemEl);
    });

    infoCol.appendChild(trustBox);

    if (product.is_ff_vault && product.ff_vault) {
      const vaultCard = document.createElement("div");
      vaultCard.className = "product-reward-pool-card ff-vault-pool-card";

      const vaultHead = document.createElement("h3");
      vaultHead.className = "reward-pool-heading";
      vaultHead.textContent = "🔥 Tỷ Lệ Mở Túi Mù Acc Free Fire Minh Bạch";
      vaultCard.appendChild(vaultHead);

      if (product.is_unpurchasable || product.ff_vault.compliance_status !== "approved") {
        const warnBox = document.createElement("div");
        warnBox.className = "ff-compliance-unverified-warning";
        warnBox.innerHTML = `
          <strong>⚠️ TẠM DỪNG GIAO DỊCH / THẨM ĐỊNH TUÂN THỦ:</strong>
          <span>Sản phẩm này đang trong chế độ thẩm định tuân thủ chính sách của nhà phát hành. Tạm thời không mở bán công khai hoặc nhận đơn đặt mua.</span>
        `;
        vaultCard.appendChild(warnBox);
      } else {
        const vaultDesc = document.createElement("p");
        vaultDesc.className = "reward-pool-desc";
        vaultDesc.textContent = `Kho đang có ${product.ff_vault.available_count || 0} tài khoản sẵn sàng. Xác suất quay thưởng được tính tự động từ trọng số thực tế:`;
        vaultCard.appendChild(vaultDesc);

        if (Array.isArray(product.ff_vault.odds) && product.ff_vault.odds.length > 0) {
          const table = document.createElement("table");
          table.className = "reward-pool-table ff-odds-table";
          table.innerHTML = `
            <thead>
              <tr>
                <th>Phân cấp Rarity</th>
                <th>Số lượng kho</th>
                <th class="text-right">Tỷ lệ xuất hiện</th>
              </tr>
            </thead>
            <tbody>
              ${product.ff_vault.odds.map(o => {
                const rarityRaw = String(o.rarity || "common").trim().toLowerCase();
                const safeRarity = /^[a-z0-9_-]+$/.test(rarityRaw) ? rarityRaw : "common";
                return `
                <tr class="ff-row-${safeRarity}">
                  <td><span class="ff-tier-badge badge-${safeRarity}">${escapeHtml(String(o.rarity || "common").toUpperCase())}</span></td>
                  <td>${Number(o.count || 0)} acc</td>
                  <td class="text-right font-bold">${escapeHtml(String(o.probability_percent ?? 0))}%</td>
                </tr>
              `;
              }).join("")}
            </tbody>
          `;
          vaultCard.appendChild(table);
        }
      }

      infoCol.appendChild(vaultCard);
    }

    if (product.product_type === "blind_box" && product.reward_pool && Array.isArray(product.reward_pool.rewards)) {
      const poolCard = document.createElement("div");
      poolCard.className = "product-reward-pool-card";
      
      const poolHead = document.createElement("h3");
      poolHead.className = "reward-pool-heading";
      poolHead.textContent = "🎁 Danh Sách Phần Thưởng Minh Bạch & Tỷ Trọng";
      poolCard.appendChild(poolHead);

      const poolDesc = document.createElement("p");
      poolDesc.className = "reward-pool-desc";
      poolDesc.textContent = "Khi hoàn tất thanh toán, hệ thống sẽ tự động bốc thăm ngẫu nhiên bảo mật 1 phần thưởng từ danh sách dưới đây:";
      poolCard.appendChild(poolDesc);

      const table = document.createElement("table");
      table.className = "reward-pool-table";
      const thead = document.createElement("thead");
      thead.innerHTML = `
        <tr>
          <th>Phần thưởng</th>
          <th>Tỷ trọng</th>
          <th class="text-right">Trạng thái</th>
        </tr>
      `;
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const r of product.reward_pool.rewards) {
        const tr = document.createElement("tr");

        const tdTitle = document.createElement("td");
        const strong = document.createElement("strong");
        strong.textContent = r.title || "";
        tdTitle.appendChild(strong);
        tr.appendChild(tdTitle);

        const tdRate = document.createElement("td");
        tdRate.className = "reward-pool-rate";
        tdRate.textContent = `${r.weight_percentage}%`;
        tr.appendChild(tdRate);

        const tdStatus = document.createElement("td");
        tdStatus.className = "text-right";
        const statusSpan = document.createElement("span");
        statusSpan.className = "reward-pool-ready";
        statusSpan.textContent = "Sẵn sàng";
        tdStatus.appendChild(statusSpan);
        tr.appendChild(tdStatus);

        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      poolCard.appendChild(table);
      infoCol.appendChild(poolCard);
    }

    const isUnpurchasable = Boolean(product.is_unpurchasable || (product.is_ff_vault && product.ff_vault?.compliance_status !== "approved"));
    const isOutOfStock = isUnpurchasable || (!isUnlimited && stockQty <= 0);

    const purchaseControls = document.createElement("div");
    purchaseControls.className = "product-purchase-controls";

    const qtyWrap = document.createElement("div");
    qtyWrap.className = "quantity-selector-wrap";

    const qtyLabel = document.createElement("label");
    qtyLabel.className = "quantity-label";
    qtyLabel.setAttribute("for", "product-qty-input");
    qtyLabel.textContent = "Số lượng:";
    qtyWrap.appendChild(qtyLabel);

    const qtyBox = document.createElement("div");
    qtyBox.className = "quantity-selector";

    const minusBtn = document.createElement("button");
    minusBtn.type = "button";
    minusBtn.className = "qty-btn qty-minus";
    minusBtn.textContent = "−";
    minusBtn.setAttribute("aria-label", "Giảm số lượng");
    minusBtn.disabled = isOutOfStock;

    const qtyInput = document.createElement("input");
    qtyInput.type = "number";
    qtyInput.id = "product-qty-input";
    qtyInput.className = "qty-input";
    qtyInput.value = "1";
    qtyInput.min = "1";
    qtyInput.max = String(Math.max(1, stockQty));
    qtyInput.disabled = isOutOfStock;

    const plusBtn = document.createElement("button");
    plusBtn.type = "button";
    plusBtn.className = "qty-btn qty-plus";
    plusBtn.textContent = "+";
    plusBtn.setAttribute("aria-label", "Tăng số lượng");
    plusBtn.disabled = isOutOfStock;

    minusBtn.addEventListener("click", () => {
      const current = parseInt(qtyInput.value, 10) || 1;
      if (current > 1) qtyInput.value = String(current - 1);
    });

    plusBtn.addEventListener("click", () => {
      const current = parseInt(qtyInput.value, 10) || 1;
      const max = parseInt(qtyInput.max, 10) || 1;
      if (current < max) qtyInput.value = String(current + 1);
    });

    qtyInput.addEventListener("change", () => {
      let val = parseInt(qtyInput.value, 10);
      const max = parseInt(qtyInput.max, 10) || 1;
      if (isNaN(val) || val < 1) val = 1;
      if (val > max) val = max;
      qtyInput.value = String(val);
    });

    qtyBox.appendChild(minusBtn);
    qtyBox.appendChild(qtyInput);
    qtyBox.appendChild(plusBtn);
    qtyWrap.appendChild(qtyBox);
    purchaseControls.appendChild(qtyWrap);

    const actionRow = document.createElement("div");
    actionRow.className = "product-actions-row";

    const buyNowBtn = document.createElement("button");
    buyNowBtn.type = "button";
    buyNowBtn.className = "btn btn-primary btn-lg";
    let buyText = isOutOfStock ? "Tạm hết hàng" : "Mua ngay";
    if (!isOutOfStock) {
      if (product.delivery_mode === "blindbox_pool") buyText = "MUA TÚI MÙ (QUAY NGẪU NHIÊN)";
      else if (product.delivery_mode === "key_pool") buyText = "MUA KEY BẢN QUYỀN";
    }
    buyNowBtn.textContent = buyText;
    buyNowBtn.disabled = isOutOfStock;

    buyNowBtn.addEventListener("click", async () => {
      if (isOutOfStock) return;
      const quantity = parseInt(qtyInput.value, 10) || 1;
      buyNowBtn.disabled = true;
      buyNowBtn.textContent = "Đang chuyển đến thanh toán...";

      try {
        await window.ZevXAPI.addCartItem(product.id, quantity);
        window.dispatchEvent(new CustomEvent("zevx:cart-updated"));
        window.location.href = "/checkout.html";
      } catch (err) {
        buyNowBtn.disabled = false;
        buyNowBtn.textContent = "Mua ngay";
        window.ZevXNotification.error(
          err.message || "Không thể thêm sản phẩm vào đơn hàng."
        );
      }
    });
    actionRow.appendChild(buyNowBtn);

    const addCartBtn = document.createElement("button");
    addCartBtn.type = "button";
    addCartBtn.className = "btn btn-outline btn-lg";
    addCartBtn.textContent = isOutOfStock ? (isUnpurchasable ? "Tạm khóa mua" : "Hết hàng") : "Thêm vào giỏ hàng";
    addCartBtn.disabled = isOutOfStock;

    addCartBtn.addEventListener("click", async () => {
      if (isOutOfStock) return;
      const quantity = parseInt(qtyInput.value, 10) || 1;
      addCartBtn.disabled = true;
      addCartBtn.textContent = "Đang thêm...";

      try {
        await window.ZevXAPI.addCartItem(product.id, quantity);
        window.dispatchEvent(new CustomEvent("zevx:cart-updated"));
        window.ZevXNotification.success(
          `Đã thêm ${quantity} x "${product.name}" vào giỏ hàng.`
        );
      } catch (err) {
        window.ZevXNotification.error(
          err.message || "Không thể thêm sản phẩm vào giỏ hàng."
        );
      } finally {
        addCartBtn.disabled = false;
        addCartBtn.textContent = "Thêm vào giỏ hàng";
      }
    });
    actionRow.appendChild(addCartBtn);

    purchaseControls.appendChild(actionRow);
    infoCol.appendChild(purchaseControls);

    if (product.description) {
      const detailSection = document.createElement("div");
      detailSection.className = "product-detailed-content";

      const detailTitle = document.createElement("h2");
      detailTitle.className = "section-subtitle";
      detailTitle.textContent = "Mô Tả Chi Tiết & Hướng Dẫn Nhận Vật Phẩm";
      detailSection.appendChild(detailTitle);

      detailSection.appendChild(renderFormattedDescription(product.description));
      infoCol.appendChild(detailSection);
    }

    shell.appendChild(infoCol);
    container.appendChild(shell);

    if (product.category_slug) {
      loadRelatedProducts(product.category_slug, product.id);
    }
  }

  async function initProductDetailPage() {
    const slug = getSlugFromUrl();
    if (!slug) {
      renderNotFound("Đường dẫn chưa có mã định danh sản phẩm hợp lệ.");
      return;
    }

    renderLoading();

    try {
      const product = await window.ZevXAPI.getProductBySlug(slug);
      if (!product) {
        renderNotFound();
        return;
      }
      renderProductDetail(product);
    } catch (err) {
      if (err.status === 404 || err.code === "NOT_FOUND") {
        renderNotFound(
          "Sản phẩm bạn đang tìm không tồn tại hoặc đã ngừng kinh doanh."
        );
      } else {
        renderError(
          "Kết nối gián đoạn khi tải sản phẩm (" + (err.message || "Lỗi máy chủ") + "). Vui lòng thử lại.",
          initProductDetailPage
        );
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initProductDetailPage);
  } else {
    initProductDetailPage();
  }

  window.ZevXProductDetail = Object.freeze({
    init: initProductDetailPage,
  });
})();
