/**
 * Phước Nguyễn Store — Wallet Controller (wallet.js)
 *
 * Hiển thị số dư ví, nạp tiền VietQR tự động và sổ cái biến động số dư.
 * Tiêu chuẩn kiến trúc:
 * - Single source of truth: selectedAmount = null khi mở trang / reload.
 * - Đồng bộ 100% giữa Preset Buttons, Manual Input, Real-time Summary và Payload.
 * - Không fake số dư, không dùng localStorage/sessionStorage để lưu nháp số tiền.
 * - Tách biệt rõ ràng giữa "Số tiền nháp chưa gửi" và "Phiên nạp pending trên server".
 * - Cung cấp cơ chế hủy phiên nạp pending để khách hàng có thể chọn số tiền khác bất kỳ lúc nào.
 * - Tuân thủ CSP style-src 'self' (zero inline styles, zero .style.* mutations).
 */
(() => {
  "use strict";

  const MIN_TOPUP_AMOUNT = 10000;
  const MAX_TOPUP_AMOUNT = 50000000;

  // App State
  let selectedAmount = null; // null | number
  let activeTopup = null;    // null | object from server
  let pendingTopupCode = null;
  let pendingTopupAmount = 0;
  let pendingTopupExpiryTimer = null;
  let pendingCountdownInterval = null;
  let activePollInterval = null;
  let currentBalance = null;
  let isSubmitting = false;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatVnd(amount) {
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount || 0);
  }

  function formatDateTime(isoString) {
    if (!isoString) return "--";
    try {
      const d = new Date(isoString);
      return d.toLocaleString("vi-VN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(isoString);
    }
  }

  function parseVndDigits(rawVal) {
    if (typeof rawVal === "number" && Number.isSafeInteger(rawVal)) {
      return rawVal;
    }
    if (typeof rawVal !== "string") return null;
    const digits = rawVal.replace(/\D/g, "");
    if (!digits) return null;
    const parsed = parseInt(digits, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }

  function renderLedgerTable(items) {
    const container = document.getElementById("wallet-ledger-container");
    if (!container) return;

    if (!Array.isArray(items) || items.length === 0) {
      container.innerHTML = `
        <div class="store-state-box ledger-empty-box">
          <div class="store-state-visual" data-state="empty" aria-hidden="true"></div>
          <h3 class="state-title">Chưa có biến động số dư</h3>
          <p class="state-desc">Khi bạn nạp tiền hoặc thanh toán đơn hàng bằng ví, lịch sử chi tiết sẽ hiển thị tại đây.</p>
        </div>
      `;
      return;
    }

    const tableHtml = `
      <div class="ledger-table-wrap">
        <table class="account-orders-table">
          <thead>
            <tr>
              <th>Thời gian</th>
              <th>Loại giao dịch</th>
              <th>Số tiền</th>
              <th>Số dư sau GD</th>
              <th>Lý do / Mã tham chiếu</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map((it) => {
                const isCredit = it.amount > 0;
                const sign = isCredit ? "+" : "";
                const deltaClass = isCredit ? "ledger-credit" : "ledger-debit";
                const typeLabels = {
                  topup: "Nạp tiền tự động",
                  order_payment: "Thanh toán đơn hàng",
                  manual_credit: "Cộng tiền thủ công",
                  manual_debit: "Trừ tiền thủ công",
                  reversal: "Đảo giao dịch",
                  refund_to_wallet: "Hoàn tiền đơn hàng",
                  goodwill_credit: "Đền bù / Tặng số dư",
                };
                const label = typeLabels[it.entry_type] || it.entry_type;

                return `
                  <tr>
                    <td class="ledger-time-cell">${formatDateTime(it.created_at)}</td>
                    <td><span class="ledger-badge">${escapeHtml(label)}</span></td>
                    <td class="${deltaClass}">${sign}${formatVnd(it.amount)}</td>
                    <td>${formatVnd(it.balance_after)}</td>
                    <td>
                      <div>${escapeHtml(it.reason || "--")}</div>
                      ${it.reference_id ? `<code class="ledger-ref-code">${escapeHtml(it.reference_id)}</code>` : ""}
                    </td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;

    container.innerHTML = tableHtml;
  }

  /**
   * Cập nhật trạng thái số tiền nạp: Điều phối Input, Preset Pills, Real-time Summary và Submit Button
   *
   * @param {number|null} amount Số tiền nguyên VND hoặc null nếu rỗng
   * @param {"preset"|"input"|"reset"} source Nguồn kích hoạt
   */
  function syncAmountState(amount, source = "preset") {
    selectedAmount = amount;

    const amountInput = document.getElementById("topup-amount-input");
    const pills = document.querySelectorAll(".amount-pill");
    const submitBtn = document.getElementById("btn-create-topup");
    const hintEl = document.getElementById("topup-amount-hint");
    const summaryAmount = document.getElementById("summary-amount-display");
    const summaryCredit = document.getElementById("summary-credit-display");

    // 1. Đồng bộ Input nếu kích hoạt từ Preset hoặc Reset
    if (amountInput && source !== "input") {
      if (amount === null) {
        amountInput.value = "";
      } else {
        amountInput.value = amount.toLocaleString("vi-VN");
      }
    }

    // 2. Đồng bộ các nút Preset Pills (chỉ sáng nút có data-amount khớp đúng)
    pills.forEach((btn) => {
      const pillVal = parseInt(btn.dataset.amount, 10);
      if (amount !== null && pillVal === amount) {
        btn.classList.add("is-selected");
        btn.setAttribute("aria-pressed", "true");
      } else {
        btn.classList.remove("is-selected");
        btn.setAttribute("aria-pressed", "false");
      }
    });

    // 3. Đồng bộ Real-time Summary Card
    if (summaryAmount && summaryCredit) {
      if (amount === null || !Number.isSafeInteger(amount)) {
        summaryAmount.textContent = "-- VND";
        summaryCredit.textContent = "-- VND";
      } else {
        summaryAmount.textContent = formatVnd(amount);
        summaryCredit.textContent = formatVnd(amount);
      }
    }

    // 4. Nếu đang có phiên nạp pending trên server: Form nạp bị khóa nút submit
    if (activeTopup) {
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Đang Có Phiên Nạp Chờ Thanh Toán";
      }
      if (hintEl) {
        hintEl.textContent = "Bạn đang có một phiên nạp tiền chờ thanh toán. Vui lòng hoàn tất hoặc hủy phiên đó để tạo phiên mới.";
        hintEl.classList.remove("is-valid", "is-error");
      }
      return;
    }

    // 5. Kiểm tra tính hợp lệ của số tiền nạp
    if (amount === null) {
      if (hintEl) {
        hintEl.textContent = "Tối thiểu 10.000đ · Tối đa 50.000.000đ";
        hintEl.classList.remove("is-valid", "is-error");
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Vui lòng chọn hoặc nhập số tiền nạp";
      }
      return;
    }

    if (amount < MIN_TOPUP_AMOUNT) {
      if (hintEl) {
        hintEl.textContent = `Số tiền nạp tối thiểu là ${MIN_TOPUP_AMOUNT.toLocaleString("vi-VN")} VND.`;
        hintEl.classList.add("is-error");
        hintEl.classList.remove("is-valid");
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = `Số tiền tối thiểu ${MIN_TOPUP_AMOUNT.toLocaleString("vi-VN")}đ`;
      }
      return;
    }

    if (amount > MAX_TOPUP_AMOUNT) {
      if (hintEl) {
        hintEl.textContent = `Số tiền nạp tối đa mỗi lần là ${MAX_TOPUP_AMOUNT.toLocaleString("vi-VN")} VND.`;
        hintEl.classList.add("is-error");
        hintEl.classList.remove("is-valid");
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = `Số tiền tối đa ${MAX_TOPUP_AMOUNT.toLocaleString("vi-VN")}đ`;
      }
      return;
    }

    // Số tiền hợp lệ!
    if (hintEl) {
      hintEl.textContent = `Số tiền hợp lệ: ${formatVnd(amount)} · Sẵn sàng tạo mã QR`;
      hintEl.classList.add("is-valid");
      hintEl.classList.remove("is-error");
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = `Tạo Mã QR Nạp ${formatVnd(amount)}`;
    }
  }

  /**
   * Hiển thị phiên nạp tiền (mới tạo hoặc khôi phục từ server)
   */
  function displayTopupSession(topup, isPendingRecovery = false) {
    if (!topup) return;

    activeTopup = topup;
    pendingTopupCode = topup.topupCode;
    pendingTopupAmount = topup.amount;

    const qrBox = document.getElementById("topup-qr-box");
    const alertBox = document.getElementById("topup-alert-container");
    const submitBtn = document.getElementById("btn-create-topup");
    const qrImg = document.getElementById("topup-qr-img");
    const statusBadge = document.getElementById("topup-qr-status-badge");
    const countdownEl = document.getElementById("pending-countdown-display");

    if (qrBox && qrImg && topup.bankAccount) {
      qrImg.src = topup.qrCodeUrl;
      qrImg.alt = `Mã VietQR nạp tiền ${formatVnd(topup.amount)}`;
      const setEl = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val || "";
      };
      setEl("topup-code-display", topup.topupCode);
      setEl("topup-bank-name", topup.bankAccount.bankName);
      setEl("topup-bank-account", topup.bankAccount.accountNumber);
      setEl("topup-account-name", topup.bankAccount.accountName);
      setEl("topup-amount-val", formatVnd(topup.amount));
      setEl("topup-memo", topup.bankAccount.memo);
      setEl("topup-instructions-text", topup.instructions);

      if (statusBadge) {
        statusBadge.innerHTML = `
          <span class="status-pulse-dot" aria-hidden="true"></span>
          ${isPendingRecovery ? "Giao Dịch Đang Chờ Thanh Toán" : "Mã VietQR Đã Sẵn Sàng"}
        `;
      }

      qrBox.removeAttribute("hidden");

      if (alertBox) {
        alertBox.innerHTML = `
          <div class="alert-box-info">
            Bạn đang có phiên nạp tiền <strong>${escapeHtml(topup.topupCode)}</strong> với số tiền <strong>${formatVnd(topup.amount)}</strong> đang chờ thanh toán. Quét mã QR hoặc chuyển khoản theo thông tin bên dưới.
          </div>
        `;
      }

      // Khóa nút tạo QR mới khi phiên hiện tại còn hiệu lực
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Đang Có Phiên Nạp Chờ Thanh Toán";
      }

      // Thiết lập đếm ngược thời gian thực (Countdown Timer)
      if (pendingCountdownInterval) clearInterval(pendingCountdownInterval);
      if (pendingTopupExpiryTimer) clearTimeout(pendingTopupExpiryTimer);

      const expiryAt = Date.parse(topup.expiresAt || "");
      const updateCountdown = () => {
        if (!Number.isFinite(expiryAt)) {
          if (countdownEl) countdownEl.textContent = "Hạn: 30 phút";
          return;
        }
        const diffMs = expiryAt - Date.now();
        if (diffMs <= 0) {
          if (pendingCountdownInterval) clearInterval(pendingCountdownInterval);
          if (countdownEl) countdownEl.textContent = "Hết hạn";
          handleTopupExpired(topup.topupCode);
          return;
        }
        const totalSec = Math.floor(diffMs / 1000);
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        if (countdownEl) {
          countdownEl.textContent = `Hết hạn sau: ${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
        }
      };
      updateCountdown();
      pendingCountdownInterval = setInterval(updateCountdown, 1000);

      if (Number.isFinite(expiryAt) && expiryAt > Date.now()) {
        pendingTopupExpiryTimer = setTimeout(() => {
          handleTopupExpired(topup.topupCode);
        }, expiryAt - Date.now());
      }

      // Polling kiểm tra trạng thái thanh toán từ D1
      if (!activePollInterval) {
        let pollCount = 0;
        activePollInterval = setInterval(async () => {
          pollCount++;
          if (pollCount > 120) {
            clearInterval(activePollInterval);
            activePollInterval = null;
            return;
          }
          await loadWalletData();
        }, 5000);
      }
    }
  }

  /**
   * Xử lý khi phiên nạp tiền hết hạn
   */
  function handleTopupExpired(code) {
    if (pendingTopupCode && pendingTopupCode !== code) return;

    activeTopup = null;
    pendingTopupCode = null;
    pendingTopupAmount = 0;
    if (pendingCountdownInterval) {
      clearInterval(pendingCountdownInterval);
      pendingCountdownInterval = null;
    }
    if (pendingTopupExpiryTimer) {
      clearTimeout(pendingTopupExpiryTimer);
      pendingTopupExpiryTimer = null;
    }

    const qrBox = document.getElementById("topup-qr-box");
    if (qrBox) {
      qrBox.setAttribute("hidden", "");
    }

    const alertBox = document.getElementById("topup-alert-container");
    if (alertBox) {
      alertBox.innerHTML = '<div class="alert-box-danger">Mã QR nạp tiền đã hết hạn. Bạn có thể chọn số tiền và tạo phiên nạp mới.</div>';
    }

    syncAmountState(selectedAmount, "reset");
  }

  /**
   * Hủy phiên nạp tiền đang chờ theo yêu cầu chủ động của khách hàng
   */
  async function cancelActivePendingTopup() {
    if (!pendingTopupCode) return;

    const codeToCancel = pendingTopupCode;
    const cancelBtn = document.getElementById("btn-cancel-pending-topup");
    const alertBox = document.getElementById("topup-alert-container");

    try {
      if (cancelBtn) {
        cancelBtn.disabled = true;
        cancelBtn.textContent = "Đang hủy...";
      }

      await window.ZevXAPI.cancelTopup(codeToCancel);

      activeTopup = null;
      pendingTopupCode = null;
      pendingTopupAmount = 0;

      if (pendingCountdownInterval) {
        clearInterval(pendingCountdownInterval);
        pendingCountdownInterval = null;
      }
      if (pendingTopupExpiryTimer) {
        clearTimeout(pendingTopupExpiryTimer);
        pendingTopupExpiryTimer = null;
      }
      if (activePollInterval) {
        clearInterval(activePollInterval);
        activePollInterval = null;
      }

      const qrBox = document.getElementById("topup-qr-box");
      if (qrBox) {
        qrBox.setAttribute("hidden", "");
      }

      if (alertBox) {
        alertBox.innerHTML = `
          <div class="alert-box-success">
            Đã hủy phiên nạp tiền <strong>${escapeHtml(codeToCancel)}</strong>. Bạn có thể chọn số tiền mới bên dưới.
          </div>
        `;
      }

      if (window.ZevXNotification && typeof window.ZevXNotification.info === "function") {
        window.ZevXNotification.info("Đã hủy phiên nạp tiền. Bạn có thể chọn số tiền mới.");
      }

      // Mở khóa form và đồng bộ lại trạng thái hiện tại
      syncAmountState(selectedAmount, "reset");
    } catch (err) {
      if (alertBox) {
        alertBox.innerHTML = `
          <div class="alert-box-danger">
            Không thể hủy phiên nạp tiền: ${escapeHtml(err.message || "Lỗi kết nối")}
          </div>
        `;
      }
    } finally {
      if (cancelBtn) {
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Hủy Phiên Nạp Này";
      }
    }
  }

  async function loadWalletData() {
    try {
      const data = await window.ZevXAPI.getWallet();
      if (!data) return;

      const newBalance = Number(data.wallet?.balance || 0);
      const balanceDisplay = document.getElementById("wallet-balance-display");
      if (balanceDisplay) {
        balanceDisplay.textContent = formatVnd(newBalance);
      }

      renderLedgerTable(data.ledger?.items || []);

      // 1. Phục hồi phiên nạp tiền đang chờ nếu có từ server
      if (data.activeTopup && !pendingTopupCode) {
        displayTopupSession(data.activeTopup, true);
      }

      // 2. Kiểm tra nếu phiên nạp tiền đang chờ đã hoàn tất
      if (pendingTopupCode) {
        const topupDoneInLedger = (data.ledger?.items || []).some(
          (it) => it.reference_id === pendingTopupCode
        );
        const balanceIncreased =
          currentBalance !== null && newBalance > currentBalance;

        if (topupDoneInLedger || balanceIncreased) {
          if (activePollInterval) {
            clearInterval(activePollInterval);
            activePollInterval = null;
          }

          const completedCode = pendingTopupCode;
          const gainedAmount =
            currentBalance !== null && newBalance > currentBalance
              ? newBalance - currentBalance
              : pendingTopupAmount;

          activeTopup = null;
          pendingTopupCode = null;
          pendingTopupAmount = 0;

          if (pendingCountdownInterval) {
            clearInterval(pendingCountdownInterval);
            pendingCountdownInterval = null;
          }
          if (pendingTopupExpiryTimer) {
            clearTimeout(pendingTopupExpiryTimer);
            pendingTopupExpiryTimer = null;
          }

          const qrBox = document.getElementById("topup-qr-box");
          if (qrBox) {
            qrBox.setAttribute("hidden", "");
          }

          const alertBox = document.getElementById("topup-alert-container");
          if (alertBox) {
            alertBox.innerHTML = `
              <div class="alert-box-success">
                <strong>Nạp tiền thành công!</strong> Hệ thống đã cộng <strong>+${formatVnd(
                  gainedAmount
                )}</strong> vào ví của bạn (Mã GD: <code>${escapeHtml(completedCode)}</code>).
              </div>
            `;
          }

          if (
            window.ZevXNotification &&
            typeof window.ZevXNotification.success === "function"
          ) {
            window.ZevXNotification.success(
              `Nạp tiền thành công! Số dư đã được cộng +${formatVnd(gainedAmount)}.`
            );
          }

          // Reset lại form về trạng thái tinh khôi
          syncAmountState(null, "reset");
        }
      }

      currentBalance = newBalance;
    } catch (err) {
      const container = document.getElementById("wallet-ledger-container");
      if (container) {
        container.innerHTML = `
          <div class="store-state-box ledger-empty-box">
            <p class="ledger-debit">Không thể tải dữ liệu ví: ${escapeHtml(
              err.message || "Lỗi kết nối"
            )}</p>
          </div>
        `;
      }
    }
  }

  function setupTopupForm() {
    const form = document.getElementById("topup-form");
    const amountInput = document.getElementById("topup-amount-input");
    const pills = document.querySelectorAll(".amount-pill");
    const submitBtn = document.getElementById("btn-create-topup");
    const alertBox = document.getElementById("topup-alert-container");
    const cancelBtn = document.getElementById("btn-cancel-pending-topup");

    if (!form || !amountInput || !submitBtn) return;

    // Khởi tạo trạng thái ban đầu: selectedAmount = null, input rỗng, submit disabled
    syncAmountState(null, "reset");

    // Lắng nghe sự kiện click các nút Preset
    pills.forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = parseInt(btn.dataset.amount, 10);
        if (Number.isSafeInteger(val)) {
          syncAmountState(val, "preset");
          amountInput.focus();
        }
      });
    });

    // Lắng nghe sự kiện nhập thủ công (input)
    amountInput.addEventListener("input", () => {
      const parsed = parseVndDigits(amountInput.value);
      syncAmountState(parsed, "input");
    });

    // Format đẹp khi người dùng blur khỏi ô input
    amountInput.addEventListener("blur", () => {
      if (selectedAmount !== null && Number.isSafeInteger(selectedAmount)) {
        amountInput.value = selectedAmount.toLocaleString("vi-VN");
      }
    });

    // Nút hủy phiên nạp pending
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        cancelActivePendingTopup();
      });
    }

    // Nút sao chép (STK và Nội dung chuyển khoản)
    const copyBtns = document.querySelectorAll(".wallet-copy-btn");
    copyBtns.forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetId = btn.dataset.copyTarget;
        const targetEl = document.getElementById(targetId);
        if (!targetEl) return;
        const textToCopy = targetEl.textContent.trim();
        try {
          await navigator.clipboard.writeText(textToCopy);
          const origText = btn.textContent;
          btn.textContent = "Đã chép!";
          btn.classList.add("is-copied");
          setTimeout(() => {
            btn.textContent = origText;
            btn.classList.remove("is-copied");
          }, 2000);
        } catch {
          // Fallback nếu browser chặn clipboard
          const ta = document.createElement("textarea");
          ta.value = textToCopy;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          btn.textContent = "Đã chép!";
          btn.classList.add("is-copied");
          setTimeout(() => {
            btn.textContent = "Sao chép";
            btn.classList.remove("is-copied");
          }, 2000);
        }
      });
    });

    // Xử lý gửi form nạp tiền
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (isSubmitting) return;

      if (alertBox) alertBox.innerHTML = "";

      // Kiểm tra tính hợp lệ của state
      const amountToSend = selectedAmount;
      if (
        !Number.isSafeInteger(amountToSend) ||
        amountToSend < MIN_TOPUP_AMOUNT ||
        amountToSend > MAX_TOPUP_AMOUNT
      ) {
        if (alertBox) {
          alertBox.innerHTML = `
            <div class="alert-box-danger">
              Số tiền nạp tối thiểu là ${MIN_TOPUP_AMOUNT.toLocaleString("vi-VN")} VND và tối đa là ${MAX_TOPUP_AMOUNT.toLocaleString("vi-VN")} VND.
            </div>
          `;
        }
        return;
      }

      isSubmitting = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "Đang Tạo Mã VietQR...";

      try {
        const res = await window.ZevXAPI.createTopup(amountToSend);
        const topup = res?.data || res;

        if (!topup || !topup.topupCode || !topup.qrCodeUrl) {
          throw new Error("Không nhận được dữ liệu QR nạp tiền hợp lệ từ máy chủ.");
        }

        displayTopupSession(topup, false);

        const qrBox = document.getElementById("topup-qr-box");
        if (qrBox) {
          qrBox.scrollIntoView({ behavior: "smooth" });
        }
      } catch (err) {
        // Nếu lỗi do đang có phiên nạp pending, tải lại dữ liệu ví để khôi phục phiên đó
        if (err.message && err.message.includes("chờ thanh toán")) {
          await loadWalletData();
        } else if (alertBox) {
          alertBox.innerHTML = `
            <div class="alert-box-danger">
              ${escapeHtml(err.message || "Không thể tạo phiên nạp tiền lúc này.")}
            </div>
          `;
        }
      } finally {
        isSubmitting = false;
        syncAmountState(selectedAmount, "reset");
      }
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    // 1. Kiểm tra xác thực
    const user = await window.ZevXAuth.requireAuth("/wallet.html");
    if (!user) return;

    // 2. Render sidebar
    const sidebarContainer = document.getElementById("account-sidebar-container");
    if (sidebarContainer && window.ZevXAccount) {
      sidebarContainer.replaceChildren(
        window.ZevXAccount.renderSidebar(user, "wallet")
      );
    }

    // 3. Khởi tạo form nạp tiền với single source of truth
    setupTopupForm();

    // 4. Load wallet data
    await loadWalletData();
  });
})();
