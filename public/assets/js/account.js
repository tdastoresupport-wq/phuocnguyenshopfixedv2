/**
 * Phước Nguyễn Store — Shared Account Navigation & Sidebar Component (account.js)
 *
 * Renders the unified customer account navigation sidebar across
 * profile.html, orders.html, order-detail.html, and settings.html.
 */
(() => {
  "use strict";

  const DEFAULT_AVATAR = "/assets/images/mascot/phuoc-nguyen-companion.svg";

  function renderAccountSidebar(user, activePage = "profile") {
    const sidebar = document.createElement("aside");
    sidebar.className = "account-sidebar";

    const userSummary = document.createElement("div");
    userSummary.className = "account-user-card";

    const avatarWrap = document.createElement("div");
    avatarWrap.className = "account-avatar-wrap";

    const avatarImg = document.createElement("img");
    avatarImg.className = "account-avatar-img";
    avatarImg.src = user?.avatar_url || DEFAULT_AVATAR;
    avatarImg.alt = user?.full_name || "Thành viên Phước Nguyễn Store";
    avatarImg.onerror = () => {
      avatarImg.onerror = null;
      avatarImg.src = DEFAULT_AVATAR;
    };
    avatarWrap.appendChild(avatarImg);
    userSummary.appendChild(avatarWrap);

    const userName = document.createElement("h3");
    userName.className = "account-user-name";
    userName.textContent = user?.full_name || "Thành viên";
    userSummary.appendChild(userName);

    const userHandle = document.createElement("span");
    userHandle.className = "account-user-handle";
    userHandle.textContent = `@${user?.username || "member"}`;
    userSummary.appendChild(userHandle);

    const roleBadge = document.createElement("span");
    roleBadge.className = "account-role-badge";
    roleBadge.textContent =
      user?.role === "admin" || user?.role === "super_admin"
        ? "Quản trị viên"
        : "Khách hàng";
    userSummary.appendChild(roleBadge);

    sidebar.appendChild(userSummary);

    const nav = document.createElement("nav");
    nav.className = "account-nav-list";
    nav.setAttribute("aria-label", "Điều hướng tài khoản");

    const links = [
      { id: "profile", label: "Tổng quan & Hồ sơ", href: "/profile.html" },
      { id: "wallet", label: "Ví & Nạp tiền", href: "/wallet.html" },
      { id: "orders", label: "Lịch sử đơn hàng", href: "/orders.html" },
      { id: "settings", label: "Bảo mật & Phiên đăng nhập", href: "/settings.html" },
    ];

    links.forEach((link) => {
      const a = document.createElement("a");
      a.className = `account-nav-link ${activePage === link.id ? "active" : ""}`;
      a.href = link.href;
      a.textContent = link.label;
      if (activePage === link.id) {
        a.setAttribute("aria-current", "page");
      }
      nav.appendChild(a);
    });

    if (user?.role === "admin" || user?.role === "super_admin") {
      const adminLink = document.createElement("a");
      adminLink.className = "account-nav-link";
      adminLink.href = "/admin/index.html";
      adminLink.textContent = "Trang quản trị cửa hàng";
      nav.appendChild(adminLink);
    }

    const logoutBtn = document.createElement("button");
    logoutBtn.type = "button";
    logoutBtn.className = "account-nav-link text-danger btn-logout-link";
    logoutBtn.textContent = "Đăng xuất tài khoản";
    logoutBtn.addEventListener("click", () => {
      if (window.ZevXAuth) {
        window.ZevXAuth.logout("/");
      } else {
        window.location.href = "/";
      }
    });
    nav.appendChild(logoutBtn);

    sidebar.appendChild(nav);
    return sidebar;
  }

  window.ZevXAccount = Object.freeze({
    renderSidebar: renderAccountSidebar,
  });
})();
