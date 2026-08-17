/* =========================================================
   script.js
   Application entry point. Wires together storage, api,
   charts and ui modules, and owns the in-memory state for
   the current search/filter view.
   ========================================================= */

const App = {
  state: {
    transactions: [],
    search: "",
    filterType: "All",
    pendingDeleteId: null,
  },

  init() {
    UI.init();
    this.loadTransactions();
    this.applySavedTheme();
    this.bindEvents();
    this.render();

    if (Api.isConfigured()) {
      this.syncFromCloud();
    }
  },

  /* ---------- Data loading ---------- */

  loadTransactions() {
    this.state.transactions = Storage.getAll();
  },

  async syncFromCloud() {
    const result = await Api.readTransactions();
    if (result.ok && Array.isArray(result.data)) {
      this.state.transactions = result.data;
      Storage.saveAll(result.data);
      Storage.setLastSync(new Date().toISOString());
      this.render();
      UI.showToast("ซิงค์กับ Google Sheets สำเร็จแล้ว", "success");
    }
  },

  /* ---------- Derived data / calculations ---------- */

  getFilteredTransactions() {
    const { search, filterType } = this.state;
    return this.state.transactions.filter((t) => {
      const matchesSearch = !search || t.title.toLowerCase().includes(search.toLowerCase());
      const matchesType = filterType === "All" || t.type === filterType;
      return matchesSearch && matchesType;
    });
  },

  computeSummary() {
    const all = this.state.transactions;
    const income = all.filter((t) => t.type === "Income");
    const expense = all.filter((t) => t.type === "Expense");

    const totalIncome = income.reduce((sum, t) => sum + Number(t.amount), 0);
    const totalExpense = expense.reduce((sum, t) => sum + Number(t.amount), 0);

    const categoryTotals = {};
    expense.forEach((t) => {
      categoryTotals[t.category] = (categoryTotals[t.category] || 0) + Number(t.amount);
    });
    let topCategory = null;
    Object.entries(categoryTotals).forEach(([name, amount]) => {
      if (!topCategory || amount > topCategory.amount) topCategory = { name, amount };
    });

    return {
      balance: totalIncome - totalExpense,
      totalIncome,
      totalExpense,
      incomeCount: income.length,
      expenseCount: expense.length,
      topCategory,
    };
  },

  computeMonthlyBreakdown() {
    const map = {}; // monthKey -> { income, expense }
    this.state.transactions.forEach((t) => {
      const key = Utils.monthKey(t.date);
      if (!map[key]) map[key] = { income: 0, expense: 0 };
      map[key][t.type === "Income" ? "income" : "expense"] += Number(t.amount);
    });

    const sortedKeys = Object.keys(map).sort().slice(-6); // last 6 months with data
    return {
      labels: sortedKeys.map((k) => Utils.monthLabel(k)),
      income: sortedKeys.map((k) => map[k].income),
      expense: sortedKeys.map((k) => map[k].expense),
    };
  },

  /* ---------- Render ---------- */

  render() {
    const summary = this.computeSummary();
    UI.renderSummary(summary);
    UI.renderTable(this.getFilteredTransactions());

    Charts.initPieChart(summary.totalIncome, summary.totalExpense);
    const monthly = this.computeMonthlyBreakdown();
    Charts.initBarChart(monthly.labels, monthly.income, monthly.expense);
  },

  /* ---------- Theme ---------- */

  applySavedTheme() {
    const saved = localStorage.getItem(CONFIG.THEME.storageKey) || CONFIG.THEME.default;
    UI.applyTheme(saved);
  },

  toggleTheme() {
    const current = document.body.classList.contains("dark") ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    UI.applyTheme(next);
    localStorage.setItem(CONFIG.THEME.storageKey, next);
    Charts.refreshTheme();
  },

  /* ---------- CRUD ---------- */

  handleFormSubmit(e) {
    e.preventDefault();
    const data = UI.getFormData();
    const { valid, errors } = Utils.validateTransaction(data);

    if (!valid) {
      UI.showFormErrors(errors);
      return;
    }

    const payload = {
      title: data.title,
      amount: Math.abs(parseFloat(data.amount)),
      type: data.type,
      category: data.category,
      date: data.date,
      notes: data.notes,
    };

    if (data.id) {
      this.state.transactions = Storage.update(data.id, payload);
      Api.updateTransaction({ id: data.id, ...payload });
      Discord.notifyUpdated({ id: data.id, ...payload });
      UI.showToast("อัปเดตรายการเรียบร้อยแล้ว", "success");
    } else {
      const transaction = { id: Utils.generateId(), ...payload, createdAt: new Date().toISOString() };
      this.state.transactions = Storage.add(transaction);
      Api.createTransaction(transaction);
      Discord.notifyCreated(transaction);
      UI.showToast("เพิ่มรายการเรียบร้อยแล้ว", "success");
    }

    UI.closeTxnModal();
    this.render();
  },

  /* ---------- Settings (Discord webhook) ---------- */

  /** Must be empty, or look like a genuine Discord webhook URL. */
  _validateWebhookUrl(url) {
    if (!url) return true;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.replace(/^www\./, "");
      const isDiscordHost = host === "discord.com" || host === "discordapp.com";
      const isWebhookPath = parsed.pathname.startsWith("/api/webhooks/");
      return isDiscordHost && isWebhookPath;
    } catch {
      return false;
    }
  },

  /** Must be empty, or a well-formed http(s) URL (used for the Google Apps Script URL). */
  _validateHttpUrl(url) {
    if (!url) return true;
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  },

  handleSaveSettings(e) {
    e.preventDefault();

    // --- Discord ---
    const discordUrl = UI.els.webhookUrlInput.value.trim();
    const discordEnabled = UI.els.syncEnabledToggle.checked;
    const discordErrEl = document.getElementById("err-webhookUrl");

    if (discordEnabled && !discordUrl) {
      discordErrEl.textContent = "กรุณากรอก Discord webhook URL หรือปิดการแจ้งเตือน";
      return;
    }
    if (!this._validateWebhookUrl(discordUrl)) {
      discordErrEl.textContent = "URL นี้ไม่ใช่ Discord webhook URL ที่ถูกต้อง";
      return;
    }
    discordErrEl.textContent = "";

    // --- Google Sheets ---
    const sheetsUrl = UI.els.googleScriptUrlInput.value.trim();
    const sheetsEnabled = UI.els.sheetsSyncToggle.checked;
    const sheetsErrEl = document.getElementById("err-googleScriptUrl");

    if (sheetsEnabled && !sheetsUrl) {
      sheetsErrEl.textContent = "กรุณากรอก Google Apps Script URL หรือปิดการซิงค์";
      return;
    }
    if (!this._validateHttpUrl(sheetsUrl)) {
      sheetsErrEl.textContent = "URL นี้ไม่ถูกต้อง";
      return;
    }
    sheetsErrEl.textContent = "";

    Storage.setDiscordWebhookUrl(discordUrl);
    Storage.setDiscordNotifyEnabled(discordEnabled);
    Storage.setGoogleScriptUrl(sheetsUrl);
    Storage.setSheetsSyncEnabled(sheetsEnabled);
    UI.refreshSyncStatusNote();
    UI.closeSettingsModal();

    if (Api.isConfigured()) {
      UI.showToast("บันทึกการตั้งค่าแล้ว — กำลังซิงค์กับ Sheets...", "success");
      this.syncFromCloud();
    } else {
      UI.showToast("บันทึกการตั้งค่าเรียบร้อยแล้ว", "success");
    }
  },

  async handleTestSheetsConnection() {
    const url = UI.els.googleScriptUrlInput.value.trim();
    const errEl = document.getElementById("err-googleScriptUrl");

    if (!url) {
      errEl.textContent = "กรุณากรอก Google Apps Script URL ก่อน";
      return;
    }
    if (!this._validateHttpUrl(url)) {
      errEl.textContent = "URL นี้ไม่ถูกต้อง";
      return;
    }
    errEl.textContent = "";

    const originalLabel = UI.els.testSheetsBtn.textContent;
    UI.els.testSheetsBtn.disabled = true;
    UI.els.testSheetsBtn.textContent = "กำลังทดสอบ...";

    try {
      const response = await fetch(`${url}?action=read`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await response.json();
      UI.showToast("เชื่อมต่อสำเร็จ", "success");
    } catch (err) {
      UI.showToast("ไม่สามารถเชื่อมต่อ URL นี้ได้", "error");
    } finally {
      UI.els.testSheetsBtn.disabled = false;
      UI.els.testSheetsBtn.textContent = originalLabel;
    }
  },

  async handleTestConnection() {
    const url = UI.els.webhookUrlInput.value.trim();
    const errEl = document.getElementById("err-webhookUrl");

    if (!url) {
      errEl.textContent = "กรุณากรอก Discord webhook URL ก่อน";
      return;
    }
    if (!this._validateWebhookUrl(url)) {
      errEl.textContent = "URL นี้ไม่ใช่ Discord webhook URL ที่ถูกต้อง";
      return;
    }
    errEl.textContent = "";

    const originalLabel = UI.els.testConnectionBtn.textContent;
    UI.els.testConnectionBtn.disabled = true;
    UI.els.testConnectionBtn.textContent = "กำลังส่ง...";

    const result = await Discord.sendTest(url);
    if (result.ok) {
      UI.showToast("ส่งข้อความทดสอบแล้ว — ตรวจสอบใน Discord", "success");
    } else {
      UI.showToast("ไม่สามารถเชื่อมต่อ webhook นี้ได้", "error");
    }

    UI.els.testConnectionBtn.disabled = false;
    UI.els.testConnectionBtn.textContent = originalLabel;
  },

  requestDelete(id) {
    this.state.pendingDeleteId = id;
    UI.openConfirmModal();
  },

  confirmDelete() {
    const id = this.state.pendingDeleteId;
    if (!id) return;
    const deleted = this.state.transactions.find((t) => t.id === id);
    this.state.transactions = Storage.remove(id);
    Api.deleteTransaction(id);
    if (deleted) Discord.notifyDeleted(deleted);
    UI.closeConfirmModal();
    UI.showToast("ลบรายการเรียบร้อยแล้ว", "success");
    this.state.pendingDeleteId = null;
    this.render();
  },

  /* ---------- CSV export ---------- */

  exportCsv() {
    const rows = this.getFilteredTransactions();
    if (rows.length === 0) {
      UI.showToast("ไม่มีรายการให้ส่งออก", "error");
      return;
    }

    const header = ["Title", "Type", "Category", "Amount", "Date", "Notes"];
    const csvLines = [header.join(",")];

    rows.forEach((t) => {
      const line = [
        `"${(t.title || "").replace(/"/g, '""')}"`,
        t.type,
        t.category,
        t.amount,
        t.date,
        `"${(t.notes || "").replace(/"/g, '""')}"`,
      ].join(",");
      csvLines.push(line);
    });

    const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `transactions-${Utils.todayISO()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    UI.showToast("ส่งออก CSV เรียบร้อยแล้ว", "success");
  },

  /* ---------- Events ---------- */

  bindEvents() {
    const { els } = UI;

    // Theme toggle
    els.themeToggle.addEventListener("click", () => this.toggleTheme());

    // Mobile sidebar
    els.mobileToggle.addEventListener("click", () => UI.toggleSidebar(true));
    els.sidebarOverlay.addEventListener("click", () => UI.toggleSidebar(false));
    document.querySelectorAll(".nav-link").forEach((link) => {
      link.addEventListener("click", (e) => {
        document.querySelectorAll(".nav-link").forEach((l) => l.classList.remove("active"));
        e.currentTarget.classList.add("active");
        const target = document.getElementById(e.currentTarget.dataset.target);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
        UI.toggleSidebar(false);
      });
    });

    // Add / edit modal
    els.openAddModal.addEventListener("click", () => UI.openTxnModal());
    els.closeModalBtn.addEventListener("click", () => UI.closeTxnModal());
    els.cancelModalBtn.addEventListener("click", () => UI.closeTxnModal());
    els.txnModalOverlay.addEventListener("click", (e) => {
      if (e.target === els.txnModalOverlay) UI.closeTxnModal();
    });

    els.txnType.addEventListener("change", (e) => UI.populateCategoryOptions(e.target.value));
    els.txnForm.addEventListener("submit", (e) => this.handleFormSubmit(e));

    // Table row actions (delegated)
    els.tableBody.addEventListener("click", (e) => {
      const editBtn = e.target.closest(".edit-btn");
      const deleteBtn = e.target.closest(".delete-btn");
      if (editBtn) {
        const txn = this.state.transactions.find((t) => t.id === editBtn.dataset.id);
        if (txn) UI.openTxnModal(txn);
      }
      if (deleteBtn) {
        this.requestDelete(deleteBtn.dataset.id);
      }
    });

    // Settings modal (Discord webhook / Google Sheets)
    els.settingsBtn.addEventListener("click", () => UI.openSettingsModal());
    els.closeSettingsModalBtn.addEventListener("click", () => UI.closeSettingsModal());
    els.cancelSettingsBtn.addEventListener("click", () => UI.closeSettingsModal());
    els.settingsModalOverlay.addEventListener("click", (e) => {
      if (e.target === els.settingsModalOverlay) UI.closeSettingsModal();
    });
    els.settingsForm.addEventListener("submit", (e) => this.handleSaveSettings(e));
    els.testConnectionBtn.addEventListener("click", () => this.handleTestConnection());
    els.testSheetsBtn.addEventListener("click", () => this.handleTestSheetsConnection());

    // Confirm delete modal
    els.confirmDeleteBtn.addEventListener("click", () => this.confirmDelete());
    els.cancelDeleteBtn.addEventListener("click", () => UI.closeConfirmModal());
    els.confirmModalOverlay.addEventListener("click", (e) => {
      if (e.target === els.confirmModalOverlay) UI.closeConfirmModal();
    });

    // Search & filter
    els.searchInput.addEventListener(
      "input",
      Utils.debounce((e) => {
        this.state.search = e.target.value;
        UI.renderTable(this.getFilteredTransactions());
      }, 200)
    );

    els.filterType.addEventListener("change", (e) => {
      this.state.filterType = e.target.value;
      UI.renderTable(this.getFilteredTransactions());
    });

    // Export
    els.exportCsvBtn.addEventListener("click", () => this.exportCsv());

    // Escape key closes any open modal
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        UI.closeTxnModal();
        UI.closeConfirmModal();
      }
    });
  },
};

document.addEventListener("DOMContentLoaded", () => App.init());
