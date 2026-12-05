import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

// 1. cart.js
{
  const p = path.join(publicDir, "assets", "js", "cart.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'const SPINNER_CYBER = "/assets/animations/loading/spinner-cyber.svg";',
    'const BRANDED_LOADER = "/assets/images/zevx-store-loading.gif";'
  );
  code = code.replace(
    'spinner.className = "state-spinner-img";\n    spinner.src = SPINNER_CYBER;',
    'spinner.className = "zevx-inline-loader-gif";\n    spinner.src = BRANDED_LOADER;'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 2. checkout.js
{
  const p = path.join(publicDir, "assets", "js", "checkout.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'const SPINNER_CYBER = "/assets/animations/loading/spinner-cyber.svg";',
    'const BRANDED_LOADER = "/assets/images/zevx-store-loading.gif";'
  );
  code = code.replace(
    'spinner.className = "state-spinner-img";\n    spinner.src = SPINNER_CYBER;',
    'spinner.className = "zevx-inline-loader-gif";\n    spinner.src = BRANDED_LOADER;'
  );
  // Wrap order creation with global loader
  code = code.replace(
    'const result = await window.ZevXAPI.createOrder(payload, idempotencyKey);',
    'if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.showPageLoader();\n      const result = await window.ZevXAPI.createOrder(payload, idempotencyKey);'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 3. order-lookup.js
{
  const p = path.join(publicDir, "assets", "js", "order-lookup.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'const SPINNER_CYBER = "/assets/animations/loading/spinner-cyber.svg";',
    'const BRANDED_LOADER = "/assets/images/zevx-store-loading.gif";'
  );
  code = code.replace(
    'img.className = "state-spinner-img";\n    img.src = SPINNER_CYBER;',
    'img.className = "zevx-inline-loader-gif";\n    img.src = BRANDED_LOADER;'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 4. order-success.js
{
  const p = path.join(publicDir, "assets", "js", "order-success.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'const SPINNER_CYBER = "/assets/animations/loading/spinner-cyber.svg";',
    'const BRANDED_LOADER = "/assets/images/zevx-store-loading.gif";'
  );
  code = code.replace(
    'img.className = "state-spinner-img";\n    img.src = SPINNER_CYBER;',
    'img.className = "zevx-inline-loader-gif";\n    img.src = BRANDED_LOADER;'
  );
  code = code.replace(
    '<img src="${SPINNER_CYBER}" class="mini-spinner" alt="">',
    '<img src="${BRANDED_LOADER}" class="mini-spinner" alt="">'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 5. product-detail.js
{
  const p = path.join(publicDir, "assets", "js", "product-detail.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'const SPINNER_CYBER = "/assets/animations/loading/spinner-cyber.svg";',
    'const BRANDED_LOADER = "/assets/images/zevx-store-loading.gif";'
  );
  code = code.replace(
    'spinner.className = "state-spinner-img";\n    spinner.src = SPINNER_CYBER;',
    'spinner.className = "zevx-inline-loader-gif";\n    spinner.src = BRANDED_LOADER;'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 6. products.js
{
  const p = path.join(publicDir, "assets", "js", "products.js");
  let code = fs.readFileSync(p, "utf8");
  const oldSkeleton = `  function createSkeletonGrid() {
    const grid = document.createElement("div");
    grid.className = "product-grid tab-panel-transition";
    grid.setAttribute("aria-busy", "true");
    for (let i = 0; i < 6; i++) {
      const card = document.createElement("div");
      card.className = "skeleton-card";
      card.innerHTML = \`
        <div class="skeleton skeleton-media"></div>
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text"></div>
        <div class="skeleton skeleton-price"></div>
      \`;
      grid.appendChild(card);
    }
    return grid;
  }`;

  const newLoader = `  function createSkeletonGrid() {
    if (window.ZevXGlobalLoader) {
      return window.ZevXGlobalLoader.renderInlineLoader("Đang tải danh sách sản phẩm...");
    }
    const box = document.createElement("div");
    box.className = "store-state-box is-loading";
    const img = document.createElement("img");
    img.className = "zevx-inline-loader-gif";
    img.src = "/assets/images/zevx-store-loading.gif";
    img.alt = "Đang tải danh sách sản phẩm";
    box.appendChild(img);
    return box;
  }`;

  if (code.includes('function createSkeletonGrid()')) {
    code = code.replace(oldSkeleton, newLoader);
    fs.writeFileSync(p, code, "utf8");
  }
}

// 7. home.js
{
  const p = path.join(publicDir, "assets", "js", "home.js");
  let code = fs.readFileSync(p, "utf8");
  const oldSkeletonRegex = /function createSkeletonGrid\(count = 4, type = "product"\) \{[\s\S]*?return grid;\s*\}/;
  const newHomeLoader = `function createSkeletonGrid(count = 4, type = "product") {
    if (window.ZevXGlobalLoader) {
      return window.ZevXGlobalLoader.renderInlineLoader(type === "category" ? "Đang tải danh mục..." : "Đang tải sản phẩm nổi bật...");
    }
    const box = document.createElement("div");
    box.className = "store-state-box is-loading";
    const img = document.createElement("img");
    img.className = "zevx-inline-loader-gif";
    img.src = "/assets/images/zevx-store-loading.gif";
    img.alt = "Đang tải";
    box.appendChild(img);
    return box;
  }`;
  if (oldSkeletonRegex.test(code)) {
    code = code.replace(oldSkeletonRegex, newHomeLoader);
    fs.writeFileSync(p, code, "utf8");
  }
}

// 8. orders.js
{
  const p = path.join(publicDir, "assets", "js", "orders.js");
  let code = fs.readFileSync(p, "utf8");
  const oldLoadingBox = `    if (container) {
      container.innerHTML = \`
        <div class="loading-state-box">
          <p class="state-desc">Đang tải lịch sử đơn hàng...</p>
        </div>
      \`;
    }`;
  const newLoadingBox = `    if (container) {
      if (window.ZevXGlobalLoader) {
        container.replaceChildren(window.ZevXGlobalLoader.renderInlineLoader("Đang tải lịch sử đơn hàng..."));
      } else {
        container.innerHTML = \`
          <div class="loading-state-box">
            <img src="/assets/images/zevx-store-loading.gif" class="zevx-inline-loader-gif" alt="Đang tải">
            <p class="state-desc">Đang tải lịch sử đơn hàng...</p>
          </div>
        \`;
      }
    }`;
  if (code.includes('Đang tải lịch sử đơn hàng...')) {
    code = code.replace(oldLoadingBox, newLoadingBox);
    fs.writeFileSync(p, code, "utf8");
  }
}

// 9. profile.js
{
  const p = path.join(publicDir, "assets", "js", "profile.js");
  let code = fs.readFileSync(p, "utf8");
  code = code.replace(
    'try {\n      const dashboard = await window.ZevXAPI.getAccountDashboard();',
    'try {\n      if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.showPageLoader();\n      const dashboard = await window.ZevXAPI.getAccountDashboard();'
  );
  code = code.replace(
    'setupProfileForm(user);\n    } catch (err) {',
    'setupProfileForm(user);\n    } catch (err) {\n      if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(true);'
  );
  fs.writeFileSync(p, code, "utf8");
}

// 10. admin.js
{
  const p = path.join(publicDir, "admin", "assets", "js", "admin.js");
  let code = fs.readFileSync(p, "utf8");

  // Show page loader during admin auth init
  code = code.replace(
    'export async function initAdminApp() {\n  try {',
    'export async function initAdminApp() {\n  if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.showPageLoader();\n  try {'
  );

  code = code.replace(
    'currentAdminUser = user;',
    'currentAdminUser = user;\n    if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader();'
  );

  code = code.replace(
    'renderAdminConnectionError("Lỗi kết nối mạng tới máy chủ quản trị. Vui lòng kiểm tra đường truyền và thử lại.");\n    return false;\n  }',
    'if (window.ZevXGlobalLoader) window.ZevXGlobalLoader.hidePageLoader(true);\n    renderAdminConnectionError("Lỗi kết nối mạng tới máy chủ quản trị. Vui lòng kiểm tra đường truyền và thử lại.");\n    return false;\n  }'
  );

  // Intercept admin navigation clicks
  if (!code.includes('admin-nav-item zevx navigation')) {
    const navClickHook = `  // Admin navigation loader hook
  document.querySelectorAll(".admin-nav-item").forEach((item) => {
    item.addEventListener("click", () => {
      if (item.href && item.href !== window.location.href && window.ZevXGlobalLoader) {
        window.ZevXGlobalLoader.showPageLoader({ isNavigation: true });
      }
    });
  });\n`;
    code = code.replace('document.querySelectorAll(".admin-nav-item").forEach((item) => {', navClickHook + '  document.querySelectorAll(".admin-nav-item").forEach((item) => {');
  }

  // Export admin loader helpers
  if (!code.includes('showAdminLoader')) {
    code += `\nexport function showAdminLoader(options) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.showPageLoader(options);
}

export function hideAdminLoader(force = false) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.hidePageLoader(force);
}

export function withAdminLoader(task, options) {
  if (window.ZevXGlobalLoader) return window.ZevXGlobalLoader.withPageLoader(task, options);
  return typeof task === "function" ? task() : task;
}\n`;
  }

  fs.writeFileSync(p, code, "utf8");
}

console.log("Successfully updated loading implementations across JavaScript controllers.");
