/**
 * Phước Nguyễn Store — Unified Shared Header & Navigation Component (header.js)
 *
 * Guarantees identical global navigation, search, cart badge, mobile drawer,
 * focus trap, keyboard Escape handling, and XSS-safe user greeting across all pages.
 */
(() => {
  "use strict";

  const LOGO_LIGHT = "/assets/images/brand/phuoc-nguyen-store-logo.svg";
  const PRIMARY_NAV = Object.freeze([
    { href: "/", label: "Trang chủ", match: (path) => path === "/" || path === "/index.html" },
    { href: "/products.html", label: "Sản phẩm", match: (path) => ["/products.html", "/product-detail.html"].includes(path) },
    { href: "/order-lookup.html", label: "Tra cứu đơn", match: (path) => ["/order-lookup.html", "/orders.html", "/order-detail.html", "/order-success.html"].includes(path) },
    { href: "/guide.html", label: "Hướng dẫn", match: (path) => path === "/guide.html" },
  ]);

  function buildNavLink(item, className) {
    const link = document.createElement("a");
    link.href = item.href;
    link.className = className;
    link.textContent = item.label;
    if (item.match(window.location.pathname || "/")) {
      link.classList.add("active");
      link.setAttribute("aria-current", "page");
    }
    return link;
  }

  function normalizePrimaryNavigation(header) {
    const desktopNav = header.querySelector(".header-nav");
    if (desktopNav) {
      desktopNav.replaceChildren(...PRIMARY_NAV.map((item) => buildNavLink(item, "site-nav-link")));
      desktopNav.setAttribute("aria-label", "Điều hướng chính");
    }

    const mobileNav = document.querySelector("#mobile-nav-drawer .drawer-nav");
    if (mobileNav) {
      const links = PRIMARY_NAV.map((item) => buildNavLink(item, "drawer-link"));
      const cartItem = { href: "/cart.html", label: "Giỏ hàng", match: (currentPath) => currentPath === "/cart.html" };
      links.push(buildNavLink(cartItem, "drawer-link"));
      mobileNav.replaceChildren(...links);
    }

    document.querySelectorAll("#global-search-input, #mobile-search-input").forEach((input) => {
      input.placeholder = "Tìm sản phẩm...";
    });
  }

  function ensureUnifiedHeaderDom() {
    const header = document.querySelector(".site-header");
    if (!header) return;

    // Ensure logo uses light-theme brand SVG
    const brandImgs = header.querySelectorAll(".brand-logo-img, img[src*='logo-']");
    brandImgs.forEach((img) => {
      img.src = LOGO_LIGHT;
      img.alt = "Phước Nguyễn Store — Trang chủ";
      img.classList.add("brand-logo-img");
    });

    // Ensure mobile navigation drawer exists on every page
    let drawer = document.getElementById("mobile-nav-drawer");
    if (!drawer) {
      drawer = document.createElement("div");
      drawer.id = "mobile-nav-drawer";
      drawer.className = "mobile-nav-drawer";
      drawer.setAttribute("aria-hidden", "true");
      drawer.innerHTML = `
        <div class="drawer-panel" role="dialog" aria-modal="true" aria-label="Menu điều hướng di động">
          <div class="drawer-header">
            <a href="/" class="header-brand">
              <img src="${LOGO_LIGHT}" alt="Phước Nguyễn Store" class="brand-logo-img">
            </a>
            <button type="button" class="drawer-close-btn" id="mobile-nav-close" aria-label="Đóng menu">×</button>
          </div>
          <div class="drawer-search-box">
            <form class="search-form" id="mobile-search-form" role="search">
              <label for="mobile-search-input" class="sr-only">Tìm kiếm sản phẩm</label>
              <input type="search" id="mobile-search-input" class="search-input" placeholder="Tìm tài khoản, iOS, APK, PC..." autocomplete="off">
              <button type="submit" class="search-submit-btn">Tìm</button>
            </form>
          </div>
          <nav class="drawer-nav" aria-label="Liên kết di động">
            <a class="drawer-link" href="/">Trang Chủ</a>
            <a class="drawer-link" href="/products.html">Danh Mục Sản Phẩm</a>
            <a class="drawer-link" href="/order-lookup.html">Tra Cứu Đơn Hàng</a>
            <a class="drawer-link" href="/guide.html">Hướng Dẫn Mua Hàng</a>
            <a class="drawer-link" href="/cart.html">Giỏ Hàng Của Tôi</a>
          </nav>
        </div>
      `;
      document.body.appendChild(drawer);
    } else {
      const drawerImgs = drawer.querySelectorAll("img[src*='logo-']");
      drawerImgs.forEach((img) => {
        img.src = LOGO_LIGHT;
      });
    }

    normalizePrimaryNavigation(header);
  }

  async function syncCartCount() {
    if (!window.ZevXAPI || typeof window.ZevXAPI.getCart !== "function") return;
    try {
      const cart = await window.ZevXAPI.getCart();
      const count = Number(cart?.total_items || 0);
      const badges = document.querySelectorAll("#header-cart-count, .cart-badge-count");
      badges.forEach((b) => {
        b.textContent = count > 99 ? "99+" : String(count);
        b.classList.toggle("is-empty", count === 0);
      });
    } catch {
      // Silent fail on transient network issues
    }
  }

  async function syncAuthHeader() {
    if (!window.ZevXAPI || typeof window.ZevXAPI.getMe !== "function") return;
    try {
      const user = await window.ZevXAPI.getMe();
      const actionsWrap = document.querySelector(".header-actions-wrap");
      const drawerNav = document.querySelector(".drawer-nav");

      const existingUserBtn = document.getElementById("header-user-link");
      const existingLoginBtn = document.getElementById("header-login-link");

      if (user) {
        if (existingLoginBtn) existingLoginBtn.remove();

        if (!existingUserBtn && actionsWrap) {
          const userLink = document.createElement("a");
          userLink.id = "header-user-link";
          userLink.className = "header-user-btn";
          userLink.href = "/profile.html";
          userLink.setAttribute("aria-label", "Tài khoản của tôi");

          const prefix = document.createElement("span");
          prefix.className = "user-greeting-prefix";
          prefix.textContent = "Tài khoản:";

          const strong = document.createElement("strong");
          strong.textContent = user.username || "Thành viên";

          userLink.appendChild(prefix);
          userLink.appendChild(strong);
          actionsWrap.insertBefore(userLink, actionsWrap.firstChild);
        } else if (existingUserBtn) {
          const strong = existingUserBtn.querySelector("strong");
          if (strong) {
            strong.textContent = user.username || "Thành viên";
          }
        }

        const isSeller = user.role === "seller";
        let existingSellerBtn = document.getElementById("header-seller-link");

        if (isSeller) {
          if (!existingSellerBtn && actionsWrap) {
            existingSellerBtn = document.createElement("a");
            existingSellerBtn.id = "header-seller-link";
            existingSellerBtn.href = "/seller/";
            existingSellerBtn.textContent = "Kênh Bán Sỉ";
            // Styling lives in .header-seller-btn (storefront.css / main.css) — CSP-safe
            existingSellerBtn.classList.add("header-seller-btn");
            actionsWrap.insertBefore(existingSellerBtn, actionsWrap.firstChild);
          }
        } else if (existingSellerBtn) {
          existingSellerBtn.remove();
        }
      } else {
        const existingSellerBtn = document.getElementById("header-seller-link");
        if (existingSellerBtn) existingSellerBtn.remove();
        if (existingUserBtn) existingUserBtn.remove();

        if (!existingLoginBtn && actionsWrap) {
          const loginLink = document.createElement("a");
          loginLink.id = "header-login-link";
          loginLink.className = "btn btn-sm btn-outline";
          loginLink.href = "/login.html";
          loginLink.textContent = "Đăng nhập";
          actionsWrap.insertBefore(loginLink, actionsWrap.firstChild);
        }
      }

      if (drawerNav) {
        let authGroup = document.getElementById("drawer-auth-group");
        if (!authGroup) {
          authGroup = document.createElement("div");
          authGroup.id = "drawer-auth-group";
          authGroup.className = "drawer-auth-group";
          drawerNav.appendChild(authGroup);
        }
        authGroup.replaceChildren();

        const divider = document.createElement("div");
        divider.className = "drawer-divider";
        authGroup.appendChild(divider);

        if (user) {
          const isSeller = user.role === "seller";
          if (isSeller) {
            const sellerLink = document.createElement("a");
            // .drawer-link-seller carries the purple accent styling (storefront.css / main.css)
            sellerLink.classList.add("drawer-link", "drawer-link-seller");
            sellerLink.href = "/seller/";
            sellerLink.textContent = "Kênh Bán Sỉ (Seller Portal)";
            authGroup.appendChild(sellerLink);
          }

          const profileLink = document.createElement("a");
          profileLink.className = "drawer-link";
          profileLink.href = "/profile.html";
          profileLink.textContent = `Tài khoản (@${user.username || "member"})`;
          authGroup.appendChild(profileLink);

          const ordersLink = document.createElement("a");
          ordersLink.className = "drawer-link";
          ordersLink.href = "/orders.html";
          ordersLink.textContent = "Lịch sử đơn hàng";
          authGroup.appendChild(ordersLink);

          const settingsLink = document.createElement("a");
          settingsLink.className = "drawer-link";
          settingsLink.href = "/settings.html";
          settingsLink.textContent = "Bảo mật & phiên đăng nhập";
          authGroup.appendChild(settingsLink);

          const logoutBtn = document.createElement("button");
          logoutBtn.type = "button";
          logoutBtn.id = "drawer-logout-btn";
          logoutBtn.className = "drawer-link btn-drawer-logout";
          logoutBtn.textContent = "Đăng xuất";
          logoutBtn.addEventListener("click", () => {
            if (window.ZevXAuth) window.ZevXAuth.logout("/");
            else window.location.href = "/";
          });
          authGroup.appendChild(logoutBtn);
        } else {
          const loginLink = document.createElement("a");
          loginLink.className = "drawer-link";
          loginLink.href = "/login.html";
          loginLink.textContent = "Đăng nhập";
          authGroup.appendChild(loginLink);

          const registerLink = document.createElement("a");
          registerLink.className = "drawer-link";
          registerLink.href = "/register.html";
          registerLink.textContent = "Đăng ký tài khoản";
          authGroup.appendChild(registerLink);
        }
      }
    } catch {
      // Silent fail
    }
  }

  function initHeader() {
    ensureUnifiedHeaderDom();

    const mobileToggle = document.getElementById("mobile-menu-toggle");
    const mobileDrawer = document.getElementById("mobile-nav-drawer");
    const closeDrawerBtn = document.getElementById("mobile-nav-close");
    const searchForm = document.getElementById("global-search-form");
    const searchInput = document.getElementById("global-search-input");
    const mobileSearchForm = document.getElementById("mobile-search-form");
    const mobileSearchInput = document.getElementById("mobile-search-input");

    // Pre-fill header search input if on products search
    const urlSearch = new URLSearchParams(window.location.search).get("search");
    if (urlSearch) {
      if (searchInput && !searchInput.value) searchInput.value = urlSearch;
      if (mobileSearchInput && !mobileSearchInput.value) mobileSearchInput.value = urlSearch;
    }

    let previouslyFocusedElement = null;

    function toggleDrawer(open) {
      if (!mobileDrawer) return;
      const isOpen =
        open !== undefined ? open : !mobileDrawer.classList.contains("is-open");
      if (isOpen) {
        previouslyFocusedElement = document.activeElement;
        mobileDrawer.classList.add("is-open");
        mobileDrawer.setAttribute("aria-hidden", "false");
        document.body.classList.add("menu-open");
        if (mobileToggle) mobileToggle.setAttribute("aria-expanded", "true");
        const firstFocusable = mobileDrawer.querySelector("button, input, a");
        if (firstFocusable) firstFocusable.focus();
      } else {
        mobileDrawer.classList.remove("is-open");
        mobileDrawer.setAttribute("aria-hidden", "true");
        document.body.classList.remove("menu-open");
        if (mobileToggle) mobileToggle.setAttribute("aria-expanded", "false");
        if (
          previouslyFocusedElement &&
          typeof previouslyFocusedElement.focus === "function"
        ) {
          previouslyFocusedElement.focus();
        }
      }
    }

    if (mobileToggle) {
      mobileToggle.addEventListener("click", () => toggleDrawer());
    }

    if (closeDrawerBtn) {
      closeDrawerBtn.addEventListener("click", () => toggleDrawer(false));
    }

    if (mobileDrawer) {
      mobileDrawer.addEventListener("click", (e) => {
        if (e.target === mobileDrawer || e.target.closest("a.drawer-link, button.btn-drawer-logout")) {
          toggleDrawer(false);
        }
      });

      // Focus trap inside open mobile drawer
      mobileDrawer.addEventListener("keydown", (e) => {
        if (e.key !== "Tab" || !mobileDrawer.classList.contains("is-open")) return;
        const focusables = Array.from(
          mobileDrawer.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), a[href]'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      });
    }

    document.addEventListener("keydown", (e) => {
      if (
        e.key === "Escape" &&
        mobileDrawer &&
        mobileDrawer.classList.contains("is-open")
      ) {
        toggleDrawer(false);
      }
    });

    function handleSearch(keyword) {
      const cleanKeyword = String(keyword || "").trim();
      if (!cleanKeyword) {
        window.location.href = "/products.html";
        return;
      }
      window.location.href = `/products.html?search=${encodeURIComponent(
        cleanKeyword
      )}`;
    }

    if (searchForm && searchInput) {
      searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        handleSearch(searchInput.value);
      });
    }

    if (mobileSearchForm && mobileSearchInput) {
      mobileSearchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        handleSearch(mobileSearchInput.value);
      });
    }

    // Highlight active nav links (desktop + mobile)
    const currentPath = window.location.pathname;
    document.querySelectorAll(".site-nav-link, .drawer-link").forEach((link) => {
      const href = link.getAttribute("href");
      if (!href) return;
      const isHome =
        href === "/" && (currentPath === "/" || currentPath === "/index.html");
      const isProductSection =
        href === "/products.html" &&
        (currentPath.includes("/products") ||
          currentPath.includes("/product-detail"));
      const isExact = href !== "/" && currentPath === href;

      if (isHome || isProductSection || isExact) {
        link.classList.add("active");
        link.setAttribute("aria-current", "page");
      } else {
        link.classList.remove("active");
        link.removeAttribute("aria-current");
      }
    });

    syncCartCount();
    syncAuthHeader();

    window.addEventListener("zevx:cart-updated", syncCartCount);
    window.addEventListener("zevx:auth-updated", syncAuthHeader);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHeader);
  } else {
    initHeader();
  }

  window.ZevXHeader = Object.freeze({
    init: initHeader,
    syncCartCount,
    syncAuthHeader,
  });
})();
