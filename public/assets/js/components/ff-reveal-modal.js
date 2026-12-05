/**
 * ZevX Store — Free Fire Mystery Vault Reveal Modal Component
 * (ff-reveal-modal.js)
 *
 * Implements:
 * - Digital Mystery Chest unboxing animation
 * - Tier-based card flip & glow (Mythic, Legendary, Epic, Rare, Common)
 * - Safe credential reveal with 1-click copy
 * - Security warnings for account takeover prevention
 * - Audio chime synthesis (Web Audio API, optional/silent fallback)
 * - Full prefers-reduced-motion support
 * - Zero storage of credentials in localStorage / sessionStorage
 */
(() => {
  "use strict";

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function playRevealChime(rarity) {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      if (ctx.state === "suspended") {
        ctx.resume();
      }
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      const baseFreq = rarity === "mythic" ? 880 : rarity === "legendary" ? 659 : rarity === "epic" ? 523 : 440;
      osc.type = "sine";
      osc.frequency.setValueAtTime(baseFreq, now);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.5, now + 0.3);

      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.5);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.55);
    } catch {
      // Audio autoplay restrictions or unsupported
    }
  }

  const ZevXFFRevealModal = {
    open: async (options = {}) => {
      let deliveries = options.deliveries;
      const orderCode = options.orderCode;

      // If deliveries not provided but orderCode given, fetch via API
      if (!deliveries && orderCode && window.ZevXAPI?.getFFReveal) {
        try {
          const res = await window.ZevXAPI.getFFReveal(orderCode);
          deliveries = res?.deliveries || [];
        } catch (err) {
          if (window.ZevXNotification) {
            window.ZevXNotification.error("Không thể tải kết quả Túi Mù: " + (err.message || "Lỗi hệ thống"));
          }
          return;
        }
      }

      if (!Array.isArray(deliveries) || deliveries.length === 0) {
        if (window.ZevXNotification) {
          window.ZevXNotification.warning("Chưa có vật phẩm Túi Mù nào sẵn sàng mở.");
        }
        return;
      }

      // Remove existing modal if any
      const existing = document.getElementById("ff-reveal-modal-overlay");
      if (existing) existing.remove();

      // Create modal DOM
      const overlay = document.createElement("div");
      overlay.id = "ff-reveal-modal-overlay";
      overlay.className = "ff-reveal-overlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-label", "ZevX FF Mystery Vault — Mở Túi Mù");

      const modalBox = document.createElement("div");
      modalBox.className = "ff-reveal-dialog";

      // Header
      const header = document.createElement("div");
      header.className = "ff-reveal-header";

      const titleWrap = document.createElement("div");
      const title = document.createElement("h2");
      title.className = "ff-reveal-title";
      title.textContent = "🔥 ZEVX FF MYSTERY VAULT";
      const sub = document.createElement("p");
      sub.className = "ff-reveal-subtitle";
      sub.textContent = `Bạn có ${deliveries.length} Túi Mù Acc Free Fire sẵn sàng mở!`;
      titleWrap.appendChild(title);
      titleWrap.appendChild(sub);

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ff-reveal-close-btn";
      closeBtn.setAttribute("aria-label", "Đóng cửa sổ");
      closeBtn.innerHTML = "&times;";
      closeBtn.addEventListener("click", () => overlay.remove());

      header.appendChild(titleWrap);
      header.appendChild(closeBtn);
      modalBox.appendChild(header);

      // Stage
      const stage = document.createElement("div");
      stage.className = "ff-reveal-stage";

      // Chest presentation for initial unboxing
      let isUnboxed = false;
      const chestWrap = document.createElement("div");
      chestWrap.className = "ff-chest-stage-wrap";

      const chestIcon = document.createElement("div");
      chestIcon.className = "ff-chest-box ff-chest-pulse";
      chestIcon.innerHTML = `<span class="ff-chest-symbol" aria-hidden="true">💎</span>`;

      const unboxActionWrap = document.createElement("div");
      unboxActionWrap.className = "ff-chest-actions";

      const openAllBtn = document.createElement("button");
      openAllBtn.type = "button";
      openAllBtn.className = "btn btn-primary btn-lg ff-btn-unbox";
      openAllBtn.textContent = deliveries.length > 1 ? `MỞ TẤT CẢ (${deliveries.length} TÚI MÙ)` : "MỞ TÚI MÙ NGAY";

      unboxActionWrap.appendChild(openAllBtn);
      chestWrap.appendChild(chestIcon);
      chestWrap.appendChild(unboxActionWrap);
      stage.appendChild(chestWrap);

      // Cards Grid (initially hidden)
      const cardsGrid = document.createElement("div");
      cardsGrid.className = "ff-cards-grid is-hidden";
      stage.appendChild(cardsGrid);

      function renderCards() {
        cardsGrid.replaceChildren();

        deliveries.forEach((d, idx) => {
          const card = document.createElement("div");
          const tier = String(d.rarity_tier || "common").toLowerCase();
          card.className = `ff-reveal-card ff-rarity-${tier} ff-card-flip`;

          // Header with Tier & Unit index
          const cardHead = document.createElement("div");
          cardHead.className = "ff-card-header";

          const tierBadge = document.createElement("span");
          tierBadge.className = `ff-tier-badge badge-${tier}`;
          tierBadge.textContent = tier.toUpperCase();

          const unitTag = document.createElement("span");
          unitTag.className = "ff-unit-tag";
          unitTag.textContent = `#${d.unit_index || idx + 1}`;

          cardHead.appendChild(tierBadge);
          cardHead.appendChild(unitTag);
          card.appendChild(cardHead);

          // Metadata attributes if any
          const meta = d.public_metadata || {};
          const metaList = document.createElement("div");
          metaList.className = "ff-card-meta-list";

          if (meta.level) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Level: ${meta.level}`;
            metaList.appendChild(m);
          }
          if (meta.rank) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Rank: ${meta.rank}`;
            metaList.appendChild(m);
          }
          if (meta.skins) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Trang phục: ${meta.skins}`;
            metaList.appendChild(m);
          }
          if (meta.evo_weapons) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Vũ khí EVO: ${meta.evo_weapons}`;
            metaList.appendChild(m);
          }
          if (meta.login_type) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Kênh: ${meta.login_type}`;
            metaList.appendChild(m);
          }
          if (meta.pet_count) {
            const m = document.createElement("span");
            m.className = "ff-meta-pill";
            m.textContent = `Trợ thủ: ${meta.pet_count}`;
            metaList.appendChild(m);
          }

          card.appendChild(metaList);

          // Credentials Box
          const credBox = document.createElement("div");
          credBox.className = "ff-account-credential-box";

          const credCode = document.createElement("code");
          credCode.className = "ff-cred-content";
          credCode.textContent = d.payload || "[Chưa thể giải mã]";
          credBox.appendChild(credCode);

          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "btn btn-sm btn-outline ff-btn-copy";
          copyBtn.textContent = "Sao chép thông tin";
          copyBtn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(d.payload || "");
              copyBtn.textContent = "Đã sao chép!";
              copyBtn.classList.add("btn-success");
              setTimeout(() => {
                copyBtn.textContent = "Sao chép thông tin";
                copyBtn.classList.remove("btn-success");
              }, 2000);
            } catch {
              window.prompt("Sao chép thông tin đăng nhập:", d.payload || "");
            }
          });
          credBox.appendChild(copyBtn);

          card.appendChild(credBox);
          cardsGrid.appendChild(card);

          // Sound effect per card
          setTimeout(() => playRevealChime(tier), idx * 150);
        });
      }

      openAllBtn.addEventListener("click", () => {
        if (isUnboxed) return;
        isUnboxed = true;
        chestWrap.classList.add("is-unboxing");

        setTimeout(() => {
          chestWrap.classList.add("is-hidden");
          cardsGrid.classList.remove("is-hidden");
          renderCards();
        }, 500);
      });

      modalBox.appendChild(stage);

      // Footer with Security Notice
      const foot = document.createElement("div");
      foot.className = "ff-reveal-footer";

      const warnNotice = document.createElement("div");
      warnNotice.className = "ff-security-notice";
      warnNotice.innerHTML = `
        <strong>⚠️ LƯU Ý BẢO MẬT QUAN TRỌNG:</strong>
        <span>Đăng nhập, kiểm tra tài khoản và đổi thông tin mật khẩu/liên kết bảo mật ngay lập tức. Để bảo vệ quyền riêng tư, hệ thống không lưu trữ thông tin đăng nhập sau giao dịch.</span>
      `;
      foot.appendChild(warnNotice);

      const footActions = document.createElement("div");
      footActions.className = "ff-reveal-foot-actions";

      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "btn btn-outline btn-sm";
      doneBtn.textContent = "Hoàn tất & Đóng";
      doneBtn.addEventListener("click", () => overlay.remove());
      footActions.appendChild(doneBtn);

      foot.appendChild(footActions);
      modalBox.appendChild(foot);

      overlay.appendChild(modalBox);

      // ESC key listener
      const escHandler = (e) => {
        if (e.key === "Escape") {
          overlay.remove();
          document.removeEventListener("keydown", escHandler);
        }
      };
      document.addEventListener("keydown", escHandler);

      document.body.appendChild(overlay);
    },
  };

  window.ZevXFFRevealModal = ZevXFFRevealModal;
})();
