/**
 * ZevX Store — Global Main Controller (main.js)
 * 
 * Khởi tạo toàn cục cho storefront:
 * - Kiểm tra kết nối nền tảng ngầm (không chặn UI).
 * - Cập nhật năm bản quyền động.
 * - Kiểm tra prefers-reduced-motion để tối ưu hoạt họa.
 */
(() => {
  "use strict";

  // Cập nhật năm bản quyền
  const yearElements = document.querySelectorAll("#current-year, #footer-year");
  const currentYear = String(new Date().getFullYear());
  yearElements.forEach((el) => {
    el.textContent = currentYear;
  });

  // Hỗ trợ prefers-reduced-motion
  const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (mediaQuery.matches) {
    document.documentElement.classList.add("reduced-motion");
  }
  mediaQuery.addEventListener("change", (e) => {
    if (e.matches) {
      document.documentElement.classList.add("reduced-motion");
    } else {
      document.documentElement.classList.remove("reduced-motion");
    }
  });

  initPageMotion();

  function initPageMotion() {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const saveData = Boolean(navigator.connection && navigator.connection.saveData);
    const targets = document.querySelectorAll([
      ".page-hero-bar",
      ".catalog-layout",
      ".product-detail-shell",
      ".cart-layout-grid",
      ".checkout-layout-grid",
      ".order-success-shell",
      ".account-layout-grid",
      ".account-card",
      ".auth-card-shell",
      ".policy-layout"
    ].join(", "));

    if (!targets.length || reducedMotion || saveData || !("IntersectionObserver" in window)) {
      return;
    }

    targets.forEach((target) => {
      target.classList.add("zevx-motion-reveal");
      if (target.getBoundingClientRect().top <= window.innerHeight * 0.92) {
        target.classList.add("is-motion-visible");
      }
    });

    document.documentElement.classList.add("zevx-motion-ready");

    const observer = new IntersectionObserver((entries, activeObserver) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-motion-visible");
        activeObserver.unobserve(entry.target);
      });
    }, {
      threshold: 0.08,
      rootMargin: "0px 0px -56px 0px"
    });

    targets.forEach((target) => {
      if (!target.classList.contains("is-motion-visible")) {
        observer.observe(target);
      }
    });
  }

  // Tương thích ngược với các trường Phase 01 nếu còn tồn tại trong DOM
  const databaseElement = document.getElementById("database-status");
  const statusElement = document.getElementById("system-status");

  if (databaseElement && window.ZevXAPI) {
    window.ZevXAPI.health()
      .then((health) => {
        const isConnected = health.database === "connected" && (health.success === true || health.ok === true);
        databaseElement.textContent = isConnected ? "Đã kết nối" : "Chưa kết nối";
        databaseElement.className = isConnected ? "state-ready" : "state-error";
        if (statusElement) {
          statusElement.textContent = isConnected ? "HỆ THỐNG SẴN SÀNG" : "CẦN KIỂM TRA";
          statusElement.className = isConnected ? "status-pill is-ready" : "status-pill is-error";
        }
      })
      .catch(() => {
        databaseElement.textContent = "Không khả dụng";
        databaseElement.className = "state-error";
        if (statusElement) {
          statusElement.textContent = "CẦN KIỂM TRA";
          statusElement.className = "status-pill is-error";
        }
      });
  }
  // Khởi tạo DevTools Deterrence & Bảo vệ giao diện
  if (!window.ZevXDeterrence && typeof document !== "undefined") {
    const existing = document.querySelector('script[src*="devtools-deterrence.js"]');
    if (!existing) {
      const script = document.createElement("script");
      script.src = "/assets/js/components/devtools-deterrence.js";
      script.defer = true;
      document.head.appendChild(script);
    }
  }
})();

/* === UIUX-MAIN-ENHANCEMENTS:START === */
(() => {
  "use strict";
  if (typeof document === "undefined" || typeof window === "undefined") return;

  // 1. Sticky Header scroll elevation + Back-to-Top button
  const header = document.querySelector(".site-header");
  let backToTopBtn = document.querySelector(".pn-back-to-top");

  if (!backToTopBtn && document.body && !/^\/(?:admin|seller)(?:\/|$)/i.test(window.location.pathname || "")) {
    backToTopBtn = document.createElement("button");
    backToTopBtn.type = "button";
    backToTopBtn.className = "pn-back-to-top";
    backToTopBtn.setAttribute("aria-label", "Cuộn lên đầu trang");
    backToTopBtn.setAttribute("title", "Lên đầu trang");

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.3");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    poly.setAttribute("points", "18 15 12 9 6 15");
    svg.appendChild(poly);
    backToTopBtn.appendChild(svg);

    backToTopBtn.addEventListener("click", () => {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
    });
    document.body.appendChild(backToTopBtn);
  }

  let ticking = false;
  function syncScrollUi() {
    ticking = false;
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    if (header) header.classList.toggle("is-scrolled", y > 12);
    if (backToTopBtn) backToTopBtn.classList.toggle("is-visible", y > 420);
  }

  window.addEventListener("scroll", () => {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(syncScrollUi);
    }
  }, { passive: true });
  syncScrollUi();

  // 2. Phím tắt '/' mở nhanh ô tìm kiếm toàn cục
  document.addEventListener("keydown", (event) => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    const active = document.activeElement;
    if (active && (/^(INPUT|TEXTAREA|SELECT)$/i.test(active.tagName) || active.isContentEditable)) return;
    const searchInput = document.getElementById("global-search-input") || document.getElementById("listing-search-input");
    if (searchInput && searchInput.offsetParent !== null) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });
})();
/* === UIUX-MAIN-ENHANCEMENTS:END === */

/* === CYBER-PARTICLES-ENGINE:START === */
(() => {
  "use strict";
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (/^\/(?:admin|seller)(?:\/|$)/i.test(window.location.pathname || "")) return;
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (navigator.connection && navigator.connection.saveData) return;
  if (document.querySelector(".pn-cyber-canvas")) return;

  const canvas = document.createElement("canvas");
  canvas.className = "pn-cyber-canvas";
  canvas.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  let width = 0;
  let height = 0;
  let rafId = 0;
  let particles = [];

  function initParticles() {
    width = window.innerWidth || 1280;
    height = window.innerHeight || 720;
    canvas.width = width;
    canvas.height = height;
    const count = width < 768 ? 18 : 36;
    particles = Array.from({ length: count }, (_, idx) => ({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.38,
      vy: (Math.random() - 0.5) * 0.38,
      r: 1.2 + Math.random() * 1.8,
      hue: idx % 3 === 0 ? "167, 139, 250" : "56, 189, 248",
    }));
  }

  function drawFrame() {
    if (document.hidden) {
      rafId = 0;
      return;
    }
    ctx.clearRect(0, 0, width, height);
    const maxDist = width < 768 ? 110 : 145;

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < 0) p.x = width;
      else if (p.x > width) p.x = 0;
      if (p.y < 0) p.y = height;
      else if (p.y > height) p.y = 0;

      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${p.hue}, 0.65)`;
      ctx.fill();

      for (let j = i + 1; j < particles.length; j++) {
        const q = particles[j];
        const dx = p.x - q.x;
        const dy = p.y - q.y;
        const dist = Math.hypot(dx, dy);
        if (dist < maxDist) {
          const alpha = (1 - dist / maxDist) * 0.16;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 0.8;
          ctx.stroke();
        }
      }
    }
    rafId = window.requestAnimationFrame(drawFrame);
  }

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(initParticles, 180);
  }, { passive: true });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !rafId) {
      rafId = window.requestAnimationFrame(drawFrame);
    }
  });

  initParticles();
  rafId = window.requestAnimationFrame(drawFrame);
})();
/* === CYBER-PARTICLES-ENGINE:END === */
