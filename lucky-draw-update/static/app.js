/* New Year Lucky Draw System - Frontend Logic */

let appState = {
  settings: {},
  participants: [],
  prizes: [],
  winners: [],
  importPreview: null,
  currentPrize: null,
  eligiblePool: [],
  isDrawing: false,
  drawInterval: null,
  drawAutoTimer: null,
  previewIdx: 0,
  fxRunning: false,
};

const DEFAULT_AVATAR = "/static/default-avatar.svg";
const DEFAULT_PRIZE_IMG = "data:image/svg+xml;utf8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240"><rect width="240" height="240" fill="#181826"/><circle cx="120" cy="120" r="110" fill="none" stroke="#d4af37" stroke-width="4" opacity="0.5"/><rect x="58" y="98" width="124" height="86" rx="10" fill="#d4af37"/><rect x="50" y="76" width="140" height="28" rx="8" fill="#ffd700"/><rect x="110" y="76" width="20" height="108" fill="#b21828"/><path d="M120 76 C95 45 70 55 82 76 Z" fill="#ffd700"/><path d="M120 76 C145 45 170 55 158 76 Z" fill="#ffd700"/></svg>'
    );

/* -------------------- REMEMBER CURRENT SCREEN (refresh keeps the same page) -------------------- */
const VIEW_KEY = "luckydraw_view_v1";
function saveView(patch) {
  try {
    const cur = JSON.parse(sessionStorage.getItem(VIEW_KEY) || "{}");
    sessionStorage.setItem(VIEW_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch (_) {}
}
function loadView() {
  try {
    return JSON.parse(sessionStorage.getItem(VIEW_KEY) || "null");
  } catch (_) {
    return null;
  }
}
function clearView() {
  try {
    sessionStorage.removeItem(VIEW_KEY);
  } catch (_) {}
}

async function restoreView() {
  const v = loadView();
  if (!v || !v.mode || v.mode === "welcome") return;
  if (v.mode === "admin") {
    switchMode("admin");
    if (v.tab) switchTab(v.tab);
    return;
  }
  if (v.mode === "presentation") {
    switchMode("presentation", { restore: true });
    const prizeId = Number(v.prizeId) || null;
    if (!prizeId || !appState.prizes.some((p) => p.id === prizeId)) {
      saveView({ prizeId: null });
      return;
    }
    let st = null;
    try {
      st = await fetch("/api/remote/state").then((r) => (r.ok ? r.json() : null));
    } catch (_) {}
    const midRound = st && (st.status === "spinning" || st.status === "announced") && st.prize_id === prizeId;
    await selectPrizeForDraw(prizeId, Boolean(midRound));
    if (midRound && st.status === "announced" && Array.isArray(st.winners) && st.winners.length) {
      showWinnerAnnouncement(st.winners, st.prize_status || { remaining_count: st.prize ? st.prize.remaining_count : 0 });
    }
  }
}

/* -------------------- UTILITIES & AUTO-SAVE STATUS -------------------- */
function setSaveStatus(state, text) {
  const badge = document.getElementById("saveStatusBadge");
  if (!badge) return;
  badge.className = "save-badge";
  if (state === "saving") {
    badge.classList.add("saving");
    badge.textContent = text || "กำลังบันทึก...";
  } else if (state === "error") {
    badge.classList.add("error");
    badge.textContent = text || "บันทึกไม่สำเร็จ ✕";
  } else {
    badge.textContent = text || "บันทึกสำเร็จ ✓";
  }
}

function showToast(msg, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.borderColor = isError ? "#f87171" : "var(--gold)";
  el.classList.remove("hidden");
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add("hidden"), 3800);
}

async function apiFetch(url, options = {}) {
  const isMutation = options.method && options.method !== "GET";
  if (isMutation) setSaveStatus("saving", "กำลังบันทึก...");
  try {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (isMutation) setSaveStatus("error", "บันทึกไม่สำเร็จ ✕");
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (isMutation) setSaveStatus("saved", "บันทึกสำเร็จ ✓");
    return data;
  } catch (err) {
    if (isMutation) setSaveStatus("error", "บันทึกไม่สำเร็จ ✕");
    throw err;
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeImgUrl(url) {
  const u = (url || "").trim();
  if (!u) return "";
  if (u.includes("drive.google.com")) {
    const m = u.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || u.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (m) return `https://drive.google.com/thumbnail?id=${m[1]}&sz=w1000`;
  }
  return u;
}

function avatarUrl(path) {
  if (!appState.settings.show_photos && appState.settings.show_photos !== undefined) {
    return DEFAULT_AVATAR;
  }
  const clean = normalizeImgUrl(path);
  return clean ? clean : DEFAULT_AVATAR;
}

/* -------------------- INITIALIZATION & MODE SWITCHING -------------------- */
async function initApp() {
  const urlParams = new URLSearchParams(window.location.search);
  const isRemote = urlParams.get("mode") === "remote" || window.location.pathname === "/remote";
  if (isRemote) {
    await initRemoteMode();
    return;
  }
  try {
    await Promise.all([loadSettings(), loadParticipants(), loadPrizes(), loadWinners(), loadGsSyncStatus()]);
    setSaveStatus("saved", "บันทึกอัตโนมัติพร้อมใช้งาน ✓");
    updateWelcomeSummary();
    try {
      await restoreView();
    } catch (restoreErr) {
      // Only when something really breaks do we fall back to the first page
      clearView();
      switchMode("welcome");
    }
  } catch (err) {
    clearView();
    switchMode("welcome");
    showToast("ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้: " + err.message, true);
  }
}

function enterSystemFromWelcome(targetMode) {
  switchMode(targetMode || "admin");
}

function updateWelcomeSummary() {
  const s = appState.settings || {};
  const evEl = document.getElementById("welcomeEventName");
  const orgEl = document.getElementById("welcomeOrgName");
  const logoEl = document.getElementById("welcomeLogo");
  if (evEl && s.event_name) evEl.textContent = s.event_name;
  if (orgEl && s.org_name) orgEl.textContent = s.org_name;
  if (logoEl) {
    if (s.org_logo) {
      logoEl.src = normalizeImgUrl(s.org_logo);
      logoEl.classList.remove("hidden");
    } else {
      logoEl.classList.add("hidden");
    }
  }
  const pEl = document.getElementById("welcomeStatPart");
  const prEl = document.getElementById("welcomeStatPrize");
  const wEl = document.getElementById("welcomeStatWon");
  if (pEl) pEl.textContent = String((appState.participants || []).length);
  if (prEl) prEl.textContent = String((appState.prizes || []).length);
  if (wEl) wEl.textContent = String((appState.winners || []).filter((w) => (w.status || "won") === "won").length);
}

function switchMode(mode, opts = {}) {
  if (!opts.restore) saveView({ mode, prizeId: null });
  const welcome = document.getElementById("welcomeMode");
  const admin = document.getElementById("adminMode");
  const pres = document.getElementById("presentationMode");
  if (mode === "welcome") {
    admin?.classList.add("hidden");
    pres?.classList.add("hidden");
    welcome?.classList.remove("hidden");
    presSparkleRunning = false;
    stopDrawTimers();
    stopRemoteSubscription();
    updateWelcomeSummary();
  } else if (mode === "presentation") {
    welcome?.classList.add("hidden");
    admin?.classList.add("hidden");
    pres?.classList.remove("hidden");
    renderPresentationPrizes();
    if (opts.restore) {
      document.getElementById("presDrawView")?.classList.add("hidden");
      document.getElementById("presPrizeSelectView")?.classList.remove("hidden");
    } else {
      backToPrizeSelect();
    }
    startPresSparkles();
    startRemoteSubscription(handlePresentationRemoteSnapshot);
  } else {
    welcome?.classList.add("hidden");
    pres?.classList.add("hidden");
    admin?.classList.remove("hidden");
    presSparkleRunning = false;
    stopDrawTimers();
    stopRemoteSubscription();
    loadPrizes();
    loadWinners();
  }
}

function switchTab(tabName) {
  saveView({ tab: tabName });
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll("main > section").forEach((sec) => {
    sec.classList.toggle("hidden", sec.id !== `tab-${tabName}`);
  });
}

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}
function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

/* -------------------- SETTINGS & BRANDING -------------------- */
async function loadSettings() {
  const data = await apiFetch("/api/settings");
  appState.settings = data.settings;
  applySettingsToUI();
  renderDisplayColumnsSelector();
}

function applySettingsToUI() {
  const s = appState.settings;
  document.body.className = `theme-${s.theme_color || "gold-black"}`;
  if (s.bg_image) {
    document.body.style.backgroundImage = `linear-gradient(rgba(8,8,14,0.72), rgba(8,8,14,0.84)), url('${s.bg_image}')`;
  } else {
    document.body.style.backgroundImage = "";
  }

  document.getElementById("adminEventName").textContent = s.event_name || "";
  document.getElementById("adminOrgName").textContent = s.org_name || "";
  document.getElementById("presEventName").textContent = s.event_name || "";
  document.getElementById("presOrgName").textContent = s.org_name || "";

  const adminLogo = document.getElementById("adminLogo");
  const presLogo = document.getElementById("presLogo");
  if (s.org_logo) {
    adminLogo.src = s.org_logo;
    presLogo.src = s.org_logo;
    adminLogo.classList.remove("hidden");
    presLogo.classList.remove("hidden");
  } else {
    adminLogo.classList.add("hidden");
    presLogo.classList.add("hidden");
  }

  // Settings Form
  document.getElementById("setEventName").value = s.event_name || "";
  document.getElementById("setOrgName").value = s.org_name || "";
  document.getElementById("setThemeColor").value = s.theme_color || "gold-black";
  document.getElementById("setAnimSpeed").value = s.animation_speed || "normal";
  document.getElementById("setOrgLogo").value = s.org_logo || "";
  document.getElementById("setBgImage").value = s.bg_image || "";
  document.getElementById("setSoundEnabled").checked = !!s.sound_enabled;
  document.getElementById("setFireworksEnabled").checked = !!s.fireworks_enabled;
  document.getElementById("setConfettiEnabled").checked = !!s.confetti_enabled;
  document.getElementById("setShowPhotos").checked = s.show_photos !== false;

  document.getElementById("presSoundBtn").textContent = s.sound_enabled ? "🔊 เสียง: เปิด" : "🔇 เสียง: ปิด";
}

async function saveSettings() {
  const payload = {
    event_name: document.getElementById("setEventName").value.trim(),
    org_name: document.getElementById("setOrgName").value.trim(),
    theme_color: document.getElementById("setThemeColor").value,
    animation_speed: document.getElementById("setAnimSpeed").value,
    org_logo: document.getElementById("setOrgLogo").value.trim(),
    bg_image: document.getElementById("setBgImage").value.trim(),
    sound_enabled: document.getElementById("setSoundEnabled").checked,
    fireworks_enabled: document.getElementById("setFireworksEnabled").checked,
    confetti_enabled: document.getElementById("setConfettiEnabled").checked,
    show_photos: document.getElementById("setShowPhotos").checked,
    display_columns: Array.from(document.querySelectorAll("#displayColumnsList input:checked")).map((el) => el.value),
  };
  try {
    const res = await apiFetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    appState.settings = res.settings;
    applySettingsToUI();
    showToast("บันทึกการตั้งค่าระบบสำเร็จ");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function toggleSoundQuick() {
  appState.settings.sound_enabled = !appState.settings.sound_enabled;
  try {
    await apiFetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sound_enabled: appState.settings.sound_enabled }),
    });
    applySettingsToUI();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function uploadImageFile(file, category) {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("category", category);
  const res = await apiFetch("/api/upload-image", { method: "POST", body: fd });
  return res.url;
}

async function uploadBrandingImage(event, targetInputId) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const url = await uploadImageFile(file, "branding");
    document.getElementById(targetInputId).value = url;
    showToast("อัปโหลดรูปภาพสำเร็จ กดบันทึกการตั้งค่าเพื่อใช้งาน");
  } catch (err) {
    showToast(err.message, true);
  }
}

/* -------------------- PARTICIPANTS CRUD & DYNAMIC COLUMNS -------------------- */
async function loadParticipants() {
  const q = encodeURIComponent(document.getElementById("participantSearch")?.value || "");
  const data = await apiFetch(`/api/participants?q=${q}`);
  appState.participants = data.participants;
  document.getElementById("tabParticipantCount").textContent = data.total;
  renderParticipantsTable();
  renderDisplayColumnsSelector();
}

function renderParticipantsTable() {
  const list = appState.participants;
  const tableWrap = document.getElementById("participantsTableWrap");
  const emptyState = document.getElementById("participantsEmptyState");
  const searchVal = (document.getElementById("participantSearch")?.value || "").trim();

  if (!list.length && !searchVal) {
    tableWrap.classList.add("hidden");
    emptyState.classList.remove("hidden");
    return;
  }
  tableWrap.classList.remove("hidden");
  emptyState.classList.add("hidden");

  const thead = document.getElementById("participantsThead");
  const tbody = document.getElementById("participantsTbody");

  const fileCols = [];
  const seenKeys = new Set();
  for (const p of list) {
    if (p.extra_data && typeof p.extra_data === "object") {
      for (const k of Object.keys(p.extra_data)) {
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          const isEmptyPhantom = /^Column_\d+$/.test(k) && list.every((row) => !String((row.extra_data || {})[k] ?? "").trim());
          if (!isEmptyPhantom) fileCols.push(k);
        }
      }
    }
  }

  if (fileCols.length > 0) {
    thead.innerHTML = `<tr><th>#</th><th>รูปภาพ</th>${fileCols.map((k) => `<th>${escapeHtml(k)}</th>`).join("")}<th>จัดการ</th></tr>`;
    tbody.innerHTML = list
      .map(
        (p, idx) => `
        <tr>
          <td>${idx + 1}</td>
          <td><img class="avatar-sm" src="${escapeHtml(avatarUrl(p.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" /></td>
          ${fileCols.map((k) => `<td>${escapeHtml((p.extra_data && p.extra_data[k] !== undefined) ? p.extra_data[k] : "")}</td>`).join("")}
          <td style="white-space:nowrap;">
            <button class="btn btn-outline btn-sm" onclick="openParticipantModal(${p.id})">แก้ไข</button>
            <button class="btn btn-red btn-sm" onclick="deleteParticipant(${p.id})">ลบ</button>
          </td>
        </tr>
      `
      )
      .join("");
  } else {
    thead.innerHTML = `<tr><th>#</th><th>รูปภาพ</th><th>รหัสพนักงาน</th><th>ชื่อ-นามสกุล</th><th>ตำแหน่ง</th><th>แผนก</th><th>จัดการ</th></tr>`;
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:30px;">ไม่พบรายชื่อที่ค้นหา</td></tr>`;
      return;
    }
    tbody.innerHTML = list
      .map(
        (p, idx) => `
        <tr>
          <td>${idx + 1}</td>
          <td><img class="avatar-sm" src="${escapeHtml(avatarUrl(p.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" /></td>
          <td>${escapeHtml(p.employee_id || "-")}</td>
          <td style="font-weight:600;">${escapeHtml(p.full_name)}</td>
          <td>${escapeHtml(p.position || "-")}</td>
          <td>${escapeHtml(p.department || "-")}</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-outline btn-sm" onclick="openParticipantModal(${p.id})">แก้ไข</button>
            <button class="btn btn-red btn-sm" onclick="deleteParticipant(${p.id})">ลบ</button>
          </td>
        </tr>
      `
      )
      .join("");
  }
}

function openClearParticipantsModal() {
  openModal("clearParticipantsModal");
}

async function confirmClearParticipants() {
  try {
    const res = await apiFetch("/api/participants/clear", { method: "POST" });
    closeModal("clearParticipantsModal");
    await Promise.all([loadParticipants(), loadPrizes(), loadWinners()]);
    showToast(`ลบรายชื่อผู้เข้าร่วมทั้งหมดแล้ว (${res.deleted_participants} รายการ)`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function openParticipantModal(id = null) {
  document.getElementById("editParticipantId").value = id || "";
  if (id) {
    const p = appState.participants.find((x) => x.id === id);
    if (!p) return;
    document.getElementById("participantModalTitle").textContent = "แก้ไขข้อมูลผู้เข้าร่วม";
    document.getElementById("pFullName").value = p.full_name;
    document.getElementById("pEmpId").value = p.employee_id;
    document.getElementById("pPosition").value = p.position;
    document.getElementById("pDepartment").value = p.department;
    document.getElementById("pPhotoPath").value = p.photo_path;
  } else {
    document.getElementById("participantModalTitle").textContent = "เพิ่มผู้เข้าร่วมใหม่";
    document.getElementById("pFullName").value = "";
    document.getElementById("pEmpId").value = "";
    document.getElementById("pPosition").value = "";
    document.getElementById("pDepartment").value = "";
    document.getElementById("pPhotoPath").value = "";
  }
  openModal("participantModal");
}

async function uploadParticipantPhoto(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const url = await uploadImageFile(file, "avatars");
    document.getElementById("pPhotoPath").value = url;
    showToast("อัปโหลดและปรับขนาดรูปภาพสำเร็จ");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function saveParticipant() {
  const id = document.getElementById("editParticipantId").value;
  const payload = {
    full_name: document.getElementById("pFullName").value.trim(),
    employee_id: document.getElementById("pEmpId").value.trim(),
    position: document.getElementById("pPosition").value.trim(),
    department: document.getElementById("pDepartment").value.trim(),
    photo_path: document.getElementById("pPhotoPath").value.trim(),
  };
  try {
    if (id) {
      await apiFetch(`/api/participants/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } else {
      await apiFetch("/api/participants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }
    closeModal("participantModal");
    await loadParticipants();
    showToast("บันทึกข้อมูลผู้เข้าร่วมสำเร็จ");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deleteParticipant(id) {
  if (!confirm("ต้องการลบรายชื่อผู้เข้าร่วมนี้หรือไม่?")) return;
  try {
    await apiFetch(`/api/participants/${id}`, { method: "DELETE" });
    await loadParticipants();
    showToast("ลบรายชื่อผู้เข้าร่วมแล้ว");
  } catch (err) {
    showToast(err.message, true);
  }
}

/* -------------------- IMPORT EXCEL / CSV / GOOGLE SHEETS -------------------- */
async function previewFileImport() {
  const file = document.getElementById("importFileInput").files?.[0];
  if (!file) return showToast("กรุณาเลือกไฟล์ .xlsx หรือ .csv", true);
  const fd = new FormData();
  fd.append("file", file);
  try {
    const data = await apiFetch("/api/import/preview", { method: "POST", body: fd });
    showImportPreview(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function previewSheetsImport() {
  const url = document.getElementById("googleSheetsUrl").value.trim();
  if (!url) return showToast("กรุณาวางลิงก์ Google Sheets", true);
  try {
    const data = await apiFetch("/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ google_sheets_url: url }),
    });
    showImportPreview(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

function showImportPreview(data) {
  appState.importPreview = data;
  document.getElementById("importMappingSection").classList.remove("hidden");
  document.getElementById("importTotalCount").textContent = data.total_rows;

  const opts = [`<option value="">-- ไม่ระบุ --</option>`]
    .concat(data.headers.map((h) => `<option value="${escapeHtml(h)}">${escapeHtml(h)}</option>`))
    .join("");

  const fields = [
    ["mapFullName", "full_name"],
    ["mapEmpId", "employee_id"],
    ["mapPosition", "position"],
    ["mapDepartment", "department"],
    ["mapPhotoUrl", "photo_url"],
  ];
  for (const [elId, key] of fields) {
    const sel = document.getElementById(elId);
    sel.innerHTML = opts;
    sel.value = data.suggested_mapping?.[key] || "";
  }

  document.getElementById("importPreviewThead").innerHTML = `<tr>${data.headers
    .map((h) => `<th>${escapeHtml(h)}</th>`)
    .join("")}</tr>`;
  document.getElementById("importPreviewTbody").innerHTML = data.preview_rows
    .map((r) => `<tr>${data.headers.map((h) => `<td>${escapeHtml(r[h] || "")}</td>`).join("")}</tr>`)
    .join("");
}

async function commitImport() {
  if (!appState.importPreview) return;
  const mapping = {
    full_name: document.getElementById("mapFullName").value,
    employee_id: document.getElementById("mapEmpId").value,
    position: document.getElementById("mapPosition").value,
    department: document.getElementById("mapDepartment").value,
    photo_url: document.getElementById("mapPhotoUrl").value,
  };
  if (!mapping.full_name) {
    return showToast("กรุณาเลือกคอลัมน์สำหรับ ชื่อ-นามสกุล", true);
  }
  try {
    const res = await apiFetch("/api/import/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        records: appState.importPreview.records,
        mapping,
        duplicate_mode: document.getElementById("duplicateMode").value,
        replace_all: !!document.getElementById("importReplaceAll")?.checked,
      }),
    });
    await loadParticipants();
    await loadPrizes();
    showToast(
      `นำเข้าสำเร็จ: เพิ่มใหม่ ${res.inserted} | อัปเดต ${res.updated} | ข้ามซ้ำ ${res.skipped_duplicates}`
    );
    switchTab("participants");
  } catch (err) {
    showToast(err.message, true);
  }
}

/* -------------------- PRIZE MANAGEMENT -------------------- */
async function loadPrizes() {
  const data = await apiFetch("/api/prizes");
  appState.prizes = data.prizes;
  document.getElementById("tabPrizeCount").textContent = data.prizes.length;
  renderAdminPrizes();
  if (!document.getElementById("presentationMode").classList.contains("hidden")) {
    renderPresentationPrizes();
  }
}

function renderAdminPrizes() {
  const grid = document.getElementById("adminPrizeGrid");
  if (!appState.prizes.length) {
    grid.innerHTML = `<p style="color:var(--text-muted);">ยังไม่มีรายการรางวัล กด "+ เพิ่มรายการรางวัล" เพื่อเริ่มต้น</p>`;
    return;
  }
  const sorted = [...appState.prizes].sort((a, b) => (a.prize_type === "grand" ? 0 : 1) - (b.prize_type === "grand" ? 0 : 1));
  grid.innerHTML = sorted
    .map((pr) => {
      const isGrand = pr.prize_type === "grand";
      return `
      <div class="prize-card ${isGrand ? "grand" : ""}">
        <img class="prize-img" src="${escapeHtml(pr.image_path || DEFAULT_PRIZE_IMG)}" onerror="this.src=\x27${DEFAULT_PRIZE_IMG}\x27" alt="${escapeHtml(pr.name)}" />
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span class="badge ${isGrand ? "badge-red" : "badge-gold"}">${isGrand ? "👑 GRAND PRIZE" : "🎁 รางวัลธรรมดา"}</span>
          <span class="badge ${pr.remaining_count > 0 ? "badge-green" : ""}">เหลือ ${pr.remaining_count} / ${pr.quantity}</span>
        </div>
        <h3 style="font-size:1.15rem;font-weight:700;">${escapeHtml(pr.name)}</h3>
        <div style="font-size:0.85rem;color:var(--text-muted);">ผู้มีสิทธิ์ลุ้นรางวัลนี้: ${pr.eligible_count} คน</div>
        <div style="display:flex;gap:8px;margin-top:auto;flex-wrap:wrap;">
          ${pr.remaining_count > 0
            ? `<button class="btn btn-gold btn-sm" onclick="goDrawPrize(${pr.id})">🎲 สุ่มรางวัลนี้</button>`
            : `<button class="btn btn-outline btn-sm" disabled title="สุ่มครบจำนวนแล้ว เพิ่มจำนวนได้ที่ปุ่มแก้ไข">✅ สุ่มครบแล้ว</button>`}
          <button class="btn btn-outline btn-sm" onclick="openPrizeModal(${pr.id})">แก้ไข</button>
          <button class="btn btn-red btn-sm" onclick="deletePrize(${pr.id})">ลบ</button>
        </div>
      </div>
    `;
    })
    .join("");
}

let editingPrizeBaseQty = 1;
let editingPrizeInitialQty = 1;
let editingPrizeWonCount = 0;

function onPrizeTypeChange() {
  const isEditing = !!document.getElementById("editPrizeId").value;
  const t = document.getElementById("prType").value;
  const qtyInput = document.getElementById("prQuantity");
  if (isEditing) {
    qtyInput.disabled = true;
    qtyInput.readOnly = true;
  } else {
    qtyInput.disabled = false;
    qtyInput.readOnly = false;
  }
}

function stepPrizeQtyDelta(step) {
  const deltaInp = document.getElementById("prQtyDelta");
  if (!deltaInp) return;
  const cur = parseInt(deltaInp.value, 10) || 0;
  deltaInp.value = String(cur + step);
  recalcPrizeQuantity();
}

function recalcPrizeQuantity() {
  const deltaInp = document.getElementById("prQtyDelta");
  const qtyInput = document.getElementById("prQuantity");
  const addedInp = document.getElementById("prAddedQty");
  const hint = document.getElementById("prQtyCalcHint");
  if (!deltaInp || !qtyInput) return;
  const delta = parseInt(deltaInp.value, 10) || 0;
  const minAllowed = Math.max(1, editingPrizeWonCount);
  const nextQty = Math.max(minAllowed, editingPrizeBaseQty + delta);
  qtyInput.value = String(nextQty);
  const addedFromOrig = nextQty - editingPrizeInitialQty;
  if (addedInp) {
    addedInp.value = addedFromOrig > 0
      ? `+${addedFromOrig} รางวัล (จากเดิม ${editingPrizeInitialQty})`
      : (addedFromOrig < 0 ? `${addedFromOrig} รางวัล (จากเดิม ${editingPrizeInitialQty})` : `0 (เท่าเดิม ${editingPrizeInitialQty})`);
  }
  if (hint) {
    const signStr = delta >= 0 ? `+${delta}` : `${delta}`;
    const wonNote = editingPrizeWonCount > 0 ? ` (แจกไปแล้ว ${editingPrizeWonCount})` : "";
    hint.textContent = `ปัจจุบัน ${editingPrizeBaseQty} ${signStr} = ${nextQty} รางวัล${wonNote}`;
  }
}

function openPrizeModal(id = null) {
  document.getElementById("editPrizeId").value = id || "";
  const adjGroup = document.getElementById("prQtyAdjustGroup");
  const addedGroup = document.getElementById("prAddedQtyGroup");
  const deltaInp = document.getElementById("prQtyDelta");
  if (id) {
    const pr = appState.prizes.find((x) => x.id === id);
    if (!pr) return;
    editingPrizeBaseQty = pr.quantity || 1;
    editingPrizeInitialQty = pr.initial_quantity || pr.quantity || 1;
    editingPrizeWonCount = pr.won_count || 0;
    document.getElementById("prizeModalTitle").textContent = "แก้ไขรายการรางวัล";
    document.getElementById("prName").value = pr.name;
    document.getElementById("prType").value = pr.prize_type;
    document.getElementById("prQuantity").value = String(editingPrizeBaseQty);
    document.getElementById("prImagePath").value = pr.image_path;
    if (adjGroup) adjGroup.classList.remove("hidden");
    if (addedGroup) addedGroup.classList.remove("hidden");
    if (deltaInp) deltaInp.value = "0";
    recalcPrizeQuantity();
  } else {
    editingPrizeBaseQty = 1;
    editingPrizeInitialQty = 1;
    editingPrizeWonCount = 0;
    document.getElementById("prizeModalTitle").textContent = "เพิ่มรายการรางวัลใหม่";
    document.getElementById("prName").value = "";
    document.getElementById("prType").value = "normal";
    document.getElementById("prQuantity").value = "1";
    document.getElementById("prImagePath").value = "";
    if (adjGroup) adjGroup.classList.add("hidden");
    if (addedGroup) addedGroup.classList.add("hidden");
  }
  onPrizeTypeChange();
  openModal("prizeModal");
}

async function uploadPrizePhoto(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const url = await uploadImageFile(file, "prizes");
    document.getElementById("prImagePath").value = url;
    showToast("อัปโหลดรูปภาพรางวัลสำเร็จ");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function savePrize() {
  const id = document.getElementById("editPrizeId").value;
  const payload = {
    name: document.getElementById("prName").value.trim(),
    prize_type: document.getElementById("prType").value,
    quantity: Number(document.getElementById("prQuantity").value) || 1,
    image_path: document.getElementById("prImagePath").value.trim(),
  };
  try {
    if (id) {
      await apiFetch(`/api/prizes/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } else {
      await apiFetch("/api/prizes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }
    closeModal("prizeModal");
    await loadPrizes();
    showToast("บันทึกรายการรางวัลสำเร็จ");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deletePrize(id) {
  if (!confirm("ต้องการลบรายการรางวัลนี้หรือไม่?")) return;
  try {
    await apiFetch(`/api/prizes/${id}`, { method: "DELETE" });
    await loadPrizes();
    showToast("ลบรายการรางวัลแล้ว");
  } catch (err) {
    showToast(err.message, true);
  }
}

/* -------------------- PRESENTATION & DYNAMIC LUCKY DRAW -------------------- */
function renderPresentationPrizes() {
  const grid = document.getElementById("presPrizeGrid");
  if (!appState.prizes.length) {
    grid.innerHTML = `<p style="text-align:center;color:var(--text-muted);grid-column:1/-1;">ยังไม่มีรายการรางวัล กรุณาเพิ่มรางวัลในโหมดผู้ดูแล</p>`;
    return;
  }
  const sorted = [...appState.prizes].sort((a, b) => (a.prize_type === "grand" ? 0 : 1) - (b.prize_type === "grand" ? 0 : 1));
  grid.innerHTML = sorted
    .map((pr) => {
      const isGrand = pr.prize_type === "grand";
      return `
      <div class="prize-card ${isGrand ? "grand" : ""}">
        <img class="prize-img" src="${escapeHtml(pr.image_path || DEFAULT_PRIZE_IMG)}" onerror="this.src=\x27${DEFAULT_PRIZE_IMG}\x27" alt="${escapeHtml(pr.name)}" />
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="badge ${isGrand ? "badge-red" : "badge-gold"}">${isGrand ? "👑 GRAND PRIZE" : "🎁 รางวัลธรรมดา"}</span>
          <span class="badge badge-green">เหลือ ${pr.remaining_count} / ${pr.quantity}</span>
        </div>
        <h3 style="font-size:1.3rem;font-weight:800;">${escapeHtml(pr.name)}</h3>
        <p style="font-size:0.9rem;color:var(--text-muted);">ผู้มีสิทธิ์: ${pr.eligible_count} คน</p>
        ${pr.remaining_count > 0
          ? `<button class="btn ${isGrand ? "btn-red" : "btn-gold"} btn-lg" onclick="selectPrizeForDraw(${pr.id})">🎯 เลือกรางวัลนี้เพื่อสุ่ม</button>`
          : `<button class="btn btn-outline btn-lg" disabled>✅ สุ่มครบจำนวนแล้ว</button>`}
      </div>
    `;
    })
    .join("");
}

function goDrawPrize(prizeId) {
  switchMode("presentation");
  selectPrizeForDraw(prizeId);
}

async function selectPrizeForDraw(prizeId, skipRemoteSync = false) {
  try {
    const data = await apiFetch(`/api/draw/eligible/${prizeId}`);
    appState.currentPrize = data.prize;
    saveView({ mode: "presentation", prizeId: prizeId });
    appState.drawBaseQty = data.prize.initial_quantity || data.prize.quantity;
    appState.eligiblePool = data.eligible.filter((e) => !sessionAbsentIds.includes(e.id));

    document.getElementById("presPrizeSelectView").classList.add("hidden");
    document.getElementById("presDrawView").classList.remove("hidden");

    const isGrand = data.prize.prize_type === "grand";
    document.getElementById("drawPrizeBanner").textContent = `${isGrand ? "👑 GRAND PRIZE: " : "🎁 "}${data.prize.name} (เหลือ ${data.prize.remaining_count} รางวัล)`;
    document.getElementById("drawPhaseLabel").textContent = `ผู้มีสิทธิ์ลุ้นรางวัลนี้ทั้งหมด ${data.eligible_count} คน — กด START เพื่อเริ่มสุ่ม`;
    document.getElementById("drawAvatar").src = (data.prize && data.prize.image_path) ? data.prize.image_path : DEFAULT_PRIZE_IMG;
    document.getElementById("drawMetaChips").innerHTML = "";
    document.getElementById("btnStartDraw").classList.remove("hidden");
    const noQuota = data.prize.remaining_count <= 0;
    applyDrawRemoteReadyUI(noQuota, data.eligible_count);
    const warnEl = document.getElementById("drawNoQuotaWarning");
    if (warnEl) warnEl.classList.toggle("hidden", !noQuota);
    const batchWrap = document.getElementById("drawBatchWrap");
    const batchInp = document.getElementById("drawBatchInput");
    const rem = data.prize.remaining_count;
    batchWrap.classList.toggle("hidden", rem <= 0);
    if (batchInp) {
      const maxN = Math.max(1, Math.min(rem, appState.eligiblePool.length));
      batchInp.value = String(maxN);
      batchInp.oninput = updateDrawBatchHint;
      updateDrawBatchHint();
    }
    document.getElementById("btnStopAndPick").classList.add("hidden");
    document.getElementById("btnBackToPrizes").disabled = false;
    if (!skipRemoteSync) {
      syncRemoteSelectPrize(prizeId, rem > 0 ? Math.max(1, Math.min(rem, appState.eligiblePool.length)) : 1);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

/* The draw page can NEVER add prizes. The cap is the prize quantity set in the back office. */
function getDrawMaxN() {
  const pr = appState.currentPrize;
  if (!pr) return 1;
  const rem = Math.max(0, (pr.quantity || 0) - (pr.won_count || 0));
  return Math.max(0, Math.min(rem, appState.eligiblePool.length));
}

function updateDrawBatchHint() {
  const inp = document.getElementById("drawBatchInput");
  const hint = document.getElementById("drawBatchMaxHint");
  const note = document.getElementById("drawBatchAutoExpandNote");
  if (!inp || !appState.currentPrize) return;
  const won = appState.currentPrize.won_count || 0;
  const qty = appState.currentPrize.quantity || 1;
  const rem = Math.max(0, qty - won);
  const elig = appState.eligiblePool.length;
  const maxN = Math.max(1, Math.min(rem, elig));
  inp.max = String(maxN);
  let n = Math.max(1, parseInt(inp.value, 10) || 1);
  let clamped = false;
  if (n > maxN) {
    n = maxN;
    inp.value = String(n);
    clamped = true;
  }
  if (hint) hint.textContent = `(สุ่มได้สูงสุด ${maxN} • คงเหลือ ${rem} / ทั้งหมด ${qty} รางวัล • ผู้มีสิทธิ์ ${elig} คน)`;
  if (note) {
    if (clamped) {
      note.textContent = rem < elig
        ? `🔒 สุ่มได้ไม่เกินจำนวนรางวัลคงเหลือ (${rem}) — ต้องการเพิ่มรางวัลให้ไปเพิ่มที่หลังบ้านเท่านั้น`
        : `⚠️ ผู้มีสิทธิ์เหลือ ${elig} คน — สุ่มได้สูงสุด ${elig} คน`;
      note.classList.remove("hidden");
    } else {
      note.classList.add("hidden");
    }
  }
}

function backToPrizeSelect(skipRemoteSync = false) {
  saveView({ prizeId: null });
  stopDrawTimers();
  document.getElementById("presDrawView").classList.add("hidden");
  document.getElementById("presPrizeSelectView").classList.remove("hidden");
  loadPrizes();
  if (!skipRemoteSync) {
    syncRemoteSelectPrize(null, 1);
  }
}

function stopDrawTimers() {
  clearInterval(appState.drawInterval);
  clearTimeout(appState.drawAutoTimer);
  appState.drawInterval = null;
  appState.drawAutoTimer = null;
  appState.isDrawing = false;
}

function renderPreviewPerson(person) {
  const wrap = document.getElementById("drawPersonWrap");
  wrap.classList.add("fade-swap");
  setTimeout(() => {
    document.getElementById("drawAvatar").src = avatarUrl(person.photo_path);
    const fnEl = document.getElementById("drawFullName");
    fnEl.classList.remove("waiting-remote", "ready-remote");
    fnEl.textContent = person.full_name;
    document.getElementById("drawRole").textContent = formatPersonSubtitle(person);

    const chips = [];
    if (person.employee_id) chips.push(`<span class="meta-chip">รหัส: ${escapeHtml(person.employee_id)}</span>`);
    if (person.extra_data) {
      let extraShown = 0;
      for (const [k, v] of Object.entries(person.extra_data)) {
        if (v && extraShown < 3 && ![person.full_name, person.position, person.department, person.employee_id].includes(v)) {
          chips.push(`<span class="meta-chip">${escapeHtml(k)}: ${escapeHtml(v)}</span>`);
          extraShown++;
        }
      }
    }
    document.getElementById("drawMetaChips").innerHTML = chips.join("");
    wrap.classList.remove("fade-swap");
  }, 220);
}

/*
 * PART 1: Animation Preview (does NOT determine winner, does NOT mutate DB)
 * Each eligible participant is displayed for the configured duration (2/4/6/8s, default 4s).
 */
function cancelLuckyDrawMidway() {
  if (!appState.isDrawing) return;
  appState.pendingWinner = null;
  stopDrawTimers();
  document.getElementById("btnStopAndPick").classList.add("hidden");
  document.getElementById("btnStartDraw").classList.remove("hidden");
  document.getElementById("drawBatchWrap")?.classList.remove("hidden");
  document.getElementById("btnBackToPrizes").disabled = false;
  document.getElementById("drawPhaseLabel").textContent = "ยกเลิกการสุ่มกลางคันแล้ว (ไม่มีการบันทึกผล)";
  document.getElementById("drawAvatar").src = (appState.currentPrize && appState.currentPrize.image_path) ? appState.currentPrize.image_path : DEFAULT_PRIZE_IMG;
  document.getElementById("drawFullName").textContent = "พร้อมสำหรับการสุ่ม";
  document.getElementById("drawRole").textContent = "กด START เพื่อเริ่มสุ่มใหม่อีกครั้ง";
  document.getElementById("drawMetaChips").innerHTML = "";
  showToast("ยกเลิกการสุ่มกลางคัน — ระบบไม่ได้บันทึกผลรางวัล");
}

async function startLuckyDraw() {
  if (appState.isDrawing || !appState.currentPrize) return;
  if (!appState.eligiblePool.length) {
    return showToast("ไม่มีผู้มีสิทธิ์ลุ้นรางวัลนี้", true);
  }
  const maxN = getDrawMaxN();
  if (maxN <= 0) {
    return showToast("รางวัลนี้สุ่มครบจำนวนสูงสุดแล้ว — เพิ่มจำนวนรางวัลได้ที่หลังบ้านเท่านั้น", true);
  }
  const batchSize = Math.min(maxN, Math.max(1, parseInt(document.getElementById("drawBatchInput")?.value, 10) || 1));
  const btnStart = document.getElementById("btnStartDraw");
  if (btnStart) btnStart.disabled = true;
  try {
    const snap = await apiFetch("/api/remote/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prize_id: appState.currentPrize.id,
        batch_size: batchSize,
        absent_ids: sessionAbsentIds,
      }),
    });
    handlePresentationRemoteSnapshot(snap);
  } catch (err) {
    if (btnStart) btnStart.disabled = false;
    showToast(err.message, true);
  }
}

/*
 * PART 2: Final Winner Selection (Server-side SQLite Transaction + Lock)
 * Strictly independent of the last person shown in Animation!
 */
async function finalizeLuckyDrawNow() {
  if (!appState.currentPrize) return;
  clearInterval(appState.drawInterval);
  clearTimeout(appState.drawAutoTimer);
  document.getElementById("btnStopAndPick").disabled = true;
  document.getElementById("drawPhaseLabel").textContent = "⏳ กำลังตรวจสอบสิทธิ์และคัดเลือกผู้โชคดีจากฐานข้อมูล...";

  try {
    const isBatch = appState.currentPrize.prize_type === "normal";
    const firstId = appState.landedPerson ? appState.landedPerson.id : null;
    appState.landedPerson = null;
    const res = await apiFetch(`/api/draw/execute/${appState.currentPrize.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batch: true, batch_size: Math.max(1, parseInt(document.getElementById("drawBatchInput")?.value, 10) || 1), first_winner_id: firstId, absent_ids: sessionAbsentIds }),
    });
    appState.isDrawing = false;
    document.getElementById("btnStopAndPick").disabled = false;
    showWinnerAnnouncement(res.winners || [res.winner], res.prize_status);
    await Promise.all([loadPrizes(), loadWinners()]);
  } catch (err) {
    appState.isDrawing = false;
    document.getElementById("btnStopAndPick").disabled = false;
    document.getElementById("btnStopAndPick").classList.add("hidden");
    document.getElementById("btnStartDraw").classList.remove("hidden");
    document.getElementById("btnBackToPrizes").disabled = false;
    showToast(err.message, true);
  }
}

/* -------------------- WINNER ANNOUNCEMENT & FX -------------------- */
function showWinnerAnnouncement(winnersList, prizeStatus) {
  currentRoundWinners = [...winnersList];
  const displayList = currentRoundWinners;
  pendingRedrawSlots = [];

  const first = displayList[0];
  const isGrand = first.prize_type === "grand";
  document.getElementById("winPrizeName").textContent = `${isGrand ? "👑 GRAND PRIZE: " : "🎁 "}${first.prize_name} (${displayList.length} รางวัล)`;

  const overlay = document.getElementById("winnerOverlay");
  overlay.classList.add("grand-mode");
  document.getElementById("grandRays").classList.remove("hidden");

  const singleWrap = document.getElementById("winSingleWrap");
  const multiRow = document.getElementById("winMultiRow");
  const singleRedrawBtn = document.getElementById("btnSingleRedraw");

  if (displayList.length === 1) {
    singleWrap.classList.remove("hidden");
    multiRow.classList.add("hidden");
    singleRedrawBtn.classList.remove("hidden");
    singleRedrawBtn.dataset.winnerId = String(first.winner_id || "");
    document.getElementById("winAvatar").src = avatarUrl(first.photo_path);
    document.getElementById("winFullName").textContent = first.full_name;
    document.getElementById("winRole").textContent = formatPersonSubtitle(first);
    document.getElementById("winMetaChips").innerHTML = first.employee_id
      ? `<span class="meta-chip">รหัสพนักงาน: ${escapeHtml(first.employee_id)}</span>`
      : "";
  } else {
    singleWrap.classList.add("hidden");
    singleRedrawBtn.classList.remove("hidden");
    multiRow.classList.remove("hidden");
    multiRow.innerHTML = "";
    displayList.forEach((w, idx) => {
      setTimeout(() => {
        const card = document.createElement("div");
        card.className = "winner-mini-card";
        card.id = `win-card-${w.winner_id}`;
        card.innerHTML = buildMiniCardHtml(w, idx + 1);
        multiRow.appendChild(card);
        playTickSound();
      }, idx * 280);
    });
  }

  const btnNext = document.getElementById("btnNextDraw");
  btnNext.disabled = false;
  if (prizeStatus.remaining_count > 0) {
    btnNext.textContent = `🎲 สุ่มรางวัลถัดไป (เหลือ ${prizeStatus.remaining_count})`;
  } else {
    btnNext.textContent = "✅ สุ่มครบจำนวนแล้ว";
    btnNext.disabled = true;
  }

  overlay.classList.remove("hidden");
  playFanfareSound();
  startCelebrationFX();
}

function stopCelebrationFX() {
  appState.fxRunning = false;
}

function nextDrawFromWinner() {
  currentRoundWinners = [];
  pendingRedrawSlots = [];
  stopCelebrationFX();
  document.getElementById("winnerOverlay").classList.add("hidden");
  syncRemoteCloseWinner("ready");
  if (appState.currentPrize) {
    selectPrizeForDraw(appState.currentPrize.id);
  }
}

function closeWinnerToPrizes() {
  currentRoundWinners = [];
  pendingRedrawSlots = [];
  stopCelebrationFX();
  document.getElementById("winnerOverlay").classList.add("hidden");
  syncRemoteCloseWinner("idle");
  backToPrizeSelect();
}

function closeWinnerToHistory() {
  currentRoundWinners = [];
  pendingRedrawSlots = [];
  stopCelebrationFX();
  document.getElementById("winnerOverlay").classList.add("hidden");
  syncRemoteCloseWinner("idle");
  switchMode("admin");
  switchTab("history");
}

function closeWinnerToWelcome() {
  currentRoundWinners = [];
  pendingRedrawSlots = [];
  stopCelebrationFX();
  document.getElementById("winnerOverlay").classList.add("hidden");
  syncRemoteCloseWinner("idle");
  switchMode("welcome");
}

/* -------------------- CANVAS FIREWORKS & CONFETTI -------------------- */
function startCelebrationFX() {
  const canvas = document.getElementById("fxCanvas");
  const ctx = canvas.getContext("2d");
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  appState.fxRunning = true;

  const useConfetti = appState.settings.confetti_enabled !== false;
  const useFireworks = appState.settings.fireworks_enabled !== false;
  if (!useConfetti && !useFireworks) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }

  const colors = ["#FFD700", "#FFF3B0", "#FF2A4B", "#FFA500", "#FFFFFF"];
  const confetti = useConfetti
    ? Array.from({ length: 180 }, () => ({
        x: Math.random() * canvas.width,
        y: Math.random() * -canvas.height,
        w: 7 + Math.random() * 6,
        h: 10 + Math.random() * 8,
        vy: 2.5 + Math.random() * 3.5,
        vx: (Math.random() - 0.5) * 2,
        rot: Math.random() * Math.PI * 2,
        color: colors[Math.floor(Math.random() * colors.length)],
      }))
    : [];

  const sparks = [];
  function spawnFirework() {
    if (!useFireworks) return;
    const cx = canvas.width * (0.15 + Math.random() * 0.7);
    const cy = canvas.height * (0.15 + Math.random() * 0.45);
    const col = colors[Math.floor(Math.random() * colors.length)];
    for (let i = 0; i < 42; i++) {
      const ang = (Math.PI * 2 * i) / 42;
      const spd = 2 + Math.random() * 5;
      sparks.push({ x: cx, y: cy, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 1, color: col });
    }
  }

  let frame = 0;
  function loop() {
    if (!appState.fxRunning) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (useFireworks && frame % 16 === 0) { spawnFirework(); spawnFirework(); }
    frame++;

    for (const c of confetti) {
      c.x += c.vx;
      c.y += c.vy;
      c.rot += 0.06;
      if (c.y > canvas.height) {
        c.y = -20;
        c.x = Math.random() * canvas.width;
      }
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(c.rot);
      ctx.fillStyle = c.color;
      ctx.fillRect(-c.w / 2, -c.h / 2, c.w, c.h);
      ctx.restore();
    }

    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.x += s.vx;
      s.y += s.vy;
      s.vy += 0.06;
      s.life -= 0.018;
      if (s.life <= 0) {
        sparks.splice(i, 1);
        continue;
      }
      ctx.globalAlpha = s.life;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    requestAnimationFrame(loop);
  }
  loop();
}

/* -------------------- WEB AUDIO API SOUND EFFECTS -------------------- */
function playTickSound() {
  if (!appState.settings.sound_enabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.13);
  } catch {}
}

function playFanfareSound() {
  if (!appState.settings.sound_enabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5, 1318.5, 1567.98];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.12);
      gain.gain.setValueAtTime(0.14, ctx.currentTime + i * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.12 + 0.5);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.12);
      osc.stop(ctx.currentTime + i * 0.12 + 0.52);
    });
  } catch {}
}

/* -------------------- WINNER HISTORY & CLEAR HISTORY -------------------- */
async function loadWinners() {
  // Always load the full list: the projector side lists must not depend on the history search filters
  const data = await apiFetch("/api/winners");
  appState.winners = data.winners;
  document.getElementById("tabWinnerCount").textContent = data.total;
  renderWinnersTable();
  renderPresentationWinners();
}

function getFilteredHistoryWinners() {
  const q = (document.getElementById("historySearch")?.value || "").trim().toLowerCase();
  const t = document.getElementById("historyFilterType")?.value || "";
  return (appState.winners || []).filter((w) => {
    const isAbsent = w.status === "absent";
    const claim = w.claim_status || "pending";
    if (t === "absent") {
      if (!isAbsent) return false;
    } else if (t === "received" || t === "not_received" || t === "pending") {
      if (isAbsent || claim !== t) return false;
    } else if (t && w.prize_type !== t) {
      return false;
    }
    if (q) {
      const hay = `${w.prize_name} ${w.employee_id} ${w.full_name} ${w.position} ${w.department}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}


function renderPresentationWinners() {
  const grandEl = document.getElementById("presGrandWinnersList");
  const normalEl = document.getElementById("presNormalWinnersList");
  const grandCnt = document.getElementById("presGrandWinCount");
  const normalCnt = document.getElementById("presNormalWinCount");
  if (!grandEl || !normalEl) return;

  // Winners who already collected their prize ("received") or were deleted disappear from both side lists immediately
  const active = (appState.winners || []).filter((w) => w.status !== "absent" && (w.claim_status || "pending") !== "received");
  const grands = active.filter((w) => w.prize_type === "grand");
  const normals = active.filter((w) => w.prize_type !== "grand");

  if (grandCnt) grandCnt.textContent = String(grands.length);
  if (normalCnt) normalCnt.textContent = String(normals.length);

  const renderItems = (list, emptyText) => {
    if (!list.length) {
      return `<div style="text-align:center;color:var(--text-muted);font-size:0.85rem;padding:18px 8px;">${emptyText}</div>`;
    }
    return list
      .map((w) => {
        const sub = formatPersonSubtitle(w);
        return `
        <div class="pres-side-item">
          <img src="${escapeHtml(avatarUrl(w.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" />
          <div style="min-width:0;flex:1;">
            <div class="pres-side-name">${escapeHtml(w.full_name)}</div>
            <div class="pres-side-prize">${escapeHtml(w.prize_name)}</div>
            ${sub ? `<div class="pres-side-sub">${escapeHtml(sub)}</div>` : ""}
          </div>
        </div>`;
      })
      .join("");
  };

  grandEl.innerHTML = renderItems(grands, "ยังไม่มีผู้โชคดีรางวัลใหญ่");
  normalEl.innerHTML = renderItems(normals, "ยังไม่มีรายชื่อผู้โชคดี");
}

function renderWinnersTable() {
  const tbody = document.getElementById("historyTbody");
  renderPresentationWinners();
  const list = getFilteredHistoryWinners();
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;color:var(--text-muted);padding:30px;">${
      appState.winners.length ? "ไม่พบรายการที่ตรงกับตัวกรอง" : "ยังไม่มีประวัติผู้ได้รับรางวัล"
    }</td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map((w, idx) => {
      const isAbsent = w.status === "absent";
      const claim = w.claim_status || "pending";
      let statusBadge;
      if (isAbsent) statusBadge = `<span class="badge badge-red">ไม่อยู่ / สละสิทธิ์</span>`;
      else if (claim === "received") statusBadge = `<span class="badge badge-green">✅ รับแล้ว</span>`;
      else if (claim === "not_received") statusBadge = `<span class="badge badge-red">❌ ยังไม่ได้รับ</span>`;
      else statusBadge = `<span class="badge badge-gold">🎉 ถูกรางวัล (รอรับ)</span>`;

      const rowBg = isAbsent
        ? "opacity:0.78;background:rgba(220,38,38,0.06);"
        : claim === "received"
        ? "background:rgba(34,197,94,0.07);"
        : claim === "not_received"
        ? "background:rgba(220,38,38,0.06);"
        : "";

      const actions = isAbsent
        ? `<button class="btn btn-sm btn-gold" onclick="deleteWinnerRecord(${w.id})" title="ลบออกเพื่อคืนสิทธิ์เข้ากองสุ่มใหม่">↩️ คืนสิทธิ์สุ่มใหม่</button>`
        : `<div class="claim-actions">
            <button class="btn btn-sm btn-claim ok ${claim === "received" ? "active" : ""}" onclick="setClaimStatus(${w.id}, 'received')" title="กดอีกครั้งเพื่อยกเลิกสถานะ">✅ รับแล้ว</button>
            <button class="btn btn-sm btn-claim no ${claim === "not_received" ? "active" : ""}" onclick="setClaimStatus(${w.id}, 'not_received')" title="กดอีกครั้งเพื่อยกเลิกสถานะ">❌ ยังไม่ได้รับ</button>
            <button class="btn btn-sm btn-outline" onclick="deleteWinnerRecord(${w.id})" title="ลบออกเพื่อคืนสิทธิ์เข้ากองสุ่มใหม่">🗑️ ลบ</button>
          </div>`;
      return `
      <tr style="${rowBg}">
        <td>${idx + 1}</td>
        <td><img class="avatar-sm" src="${escapeHtml(avatarUrl(w.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" /></td>
        <td style="font-weight:700;color:var(--gold-bright);">${escapeHtml(w.prize_name)}</td>
        <td><span class="badge ${w.prize_type === "grand" ? "badge-red" : "badge-gold"}">${w.prize_type === "grand" ? "รางวัลใหญ่" : "รางวัลธรรมดา"}</span></td>
        <td>${statusBadge}</td>
        <td>${escapeHtml(w.employee_id || "-")}</td>
        <td style="font-weight:600;">${escapeHtml(w.full_name)}</td>
        <td>${escapeHtml(w.position || "-")}</td>
        <td>${escapeHtml(w.department || "-")}</td>
        <td>${escapeHtml(w.won_at)}</td>
        <td>${actions}</td>
      </tr>
    `;
    })
    .join("");
}

async function setClaimStatus(winnerId, status) {
  const w = (appState.winners || []).find((x) => x.id === winnerId);
  const next = w && (w.claim_status || "pending") === status ? "pending" : status;
  try {
    await apiFetch(`/api/winners/${winnerId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claim_status: next }),
    });
    await loadWinners();
    const name = w ? w.full_name : "ผู้ได้รับรางวัล";
    if (next === "received") showToast(`✅ ${name} รับของรางวัลแล้ว (นำรายชื่อออกจากจอโปรเจกเตอร์แล้ว)`);
    else if (next === "not_received") showToast(`❌ ${name} ยังไม่ได้รับของรางวัล`);
    else showToast(`ยกเลิกสถานะการรับของรางวัลของ ${name} แล้ว`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deleteWinnerRecord(winnerId) {
  try {
    const res = await apiFetch(`/api/winners/${winnerId}`, { method: "DELETE" });
    if (res.participant_id) {
      const at = sessionAbsentIds.indexOf(res.participant_id);
      if (at >= 0) sessionAbsentIds.splice(at, 1);
    }
    await Promise.all([loadWinners(), loadPrizes()]);
    showToast(`ลบรายการของ ${res.full_name || "ผู้เข้าร่วม"} และคืนสิทธิ์เข้ากองสุ่มเรียบร้อยแล้ว`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function openClearHistoryModal() {
  openModal("clearHistoryModal");
}

async function confirmClearHistory() {
  const scope = document.getElementById("clearScopeSelect").value;
  try {
    const res = await apiFetch("/api/history/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope }),
    });
    closeModal("clearHistoryModal");
    await Promise.all([loadWinners(), loadPrizes()]);
    showToast(`ล้างประวัติสำเร็จ (${res.deleted_winners} รายการ) และคืนสิทธิ์การสุ่มเรียบร้อยแล้ว`);
  } catch (err) {
    showToast(err.message, true);
  }
}

/* -------------------- BACKUP & RESTORE -------------------- */
function downloadBackup() {
  window.location.href = "/api/backup/export";
}

async function restoreBackup(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  if (!confirm("ต้องการกู้คืนข้อมูลจากไฟล์สำรองนี้หรือไม่? ข้อมูลปัจจุบันจะถูกแทนที่ด้วยไฟล์สำรอง")) return;
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    await apiFetch("/api/backup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(json),
    });
    await initApp();
    showToast("กู้คืนข้อมูลจากไฟล์สำรองสำเร็จ");
  } catch (err) {
    showToast("กู้คืนข้อมูลไม่สำเร็จ: " + err.message, true);
  }
}

document.addEventListener("DOMContentLoaded", initApp);

function openClearPrizesModal() {
  openModal("clearPrizesModal");
}

async function confirmClearPrizes() {
  try {
    const res = await apiFetch("/api/prizes/clear", { method: "POST" });
    closeModal("clearPrizesModal");
    await Promise.all([loadPrizes(), loadWinners()]);
    showToast(`ล้างรายการรางวัลทั้งหมดแล้ว (${res.deleted_prizes} รายการ)`);
  } catch (err) {
    showToast(err.message, true);
  }
}

let presSparkleRunning = false;
function startPresSparkles() {
  if (presSparkleRunning) return;
  const c = document.getElementById("presSparkleCanvas");
  if (!c) return;
  const ctx = c.getContext("2d");
  c.width = window.innerWidth;
  c.height = window.innerHeight;
  presSparkleRunning = true;
  const stars = Array.from({ length: 55 }, () => ({
    x: Math.random() * c.width,
    y: Math.random() * c.height,
    r: 1.5 + Math.random() * 3.5,
    phase: Math.random() * Math.PI * 2,
    speed: 0.02 + Math.random() * 0.04,
    vy: -0.25 - Math.random() * 0.4,
    col: Math.random() > 0.35 ? "#FFD700" : "#FFF3B0",
  }));
  function loop() {
    if (!presSparkleRunning) {
      ctx.clearRect(0, 0, c.width, c.height);
      return;
    }
    if (c.width !== window.innerWidth || c.height !== window.innerHeight) {
      c.width = window.innerWidth;
      c.height = window.innerHeight;
    }
    ctx.clearRect(0, 0, c.width, c.height);
    for (const s of stars) {
      s.phase += s.speed;
      s.y += s.vy;
      if (s.y < -10) {
        s.y = c.height + 10;
        s.x = Math.random() * c.width;
      }
      const alpha = 0.25 + 0.75 * Math.abs(Math.sin(s.phase));
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = s.col;
      ctx.shadowColor = "#FFD700";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(s.x - s.r * 2.2, s.y);
      ctx.lineTo(s.x + s.r * 2.2, s.y);
      ctx.moveTo(s.x, s.y - s.r * 2.2);
      ctx.lineTo(s.x, s.y + s.r * 2.2);
      ctx.stroke();
      ctx.restore();
    }
    requestAnimationFrame(loop);
  }
  loop();
}

const sessionAbsentIds = [];  // mutated in place only (splice/push)
let currentRoundWinners = [];
let pendingRedrawSlots = [];

function buildMiniCardHtml(w, num) {
  return `
    <img src="${escapeHtml(avatarUrl(w.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" />
    <div class="badge badge-gold" style="margin-bottom:6px;">#${num}</div>
    <div class="winner-mini-name">${escapeHtml(w.full_name)}</div>
    <div class="winner-mini-role">${escapeHtml(formatPersonSubtitle(w))}</div>
    ${w.employee_id ? `<div style="font-size:0.75rem;color:var(--gold-bright);margin-top:4px;">${escapeHtml(w.employee_id)}</div>` : ""}
  `;
}

function openAbsentSelector() {
  if (!currentRoundWinners.length) return;
  if (currentRoundWinners.length === 1) {
    return executeBatchRedraw([currentRoundWinners[0].winner_id]);
  }
  const listEl = document.getElementById("absentSelectList");
  listEl.innerHTML = currentRoundWinners
    .map(
      (w, idx) => `
      <label style="display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:12px;border:1px solid var(--border);background:rgba(255,255,255,0.03);cursor:pointer;">
        <input type="checkbox" class="absent-chk" value="${w.winner_id}" style="width:19px;height:19px;accent-color:#ef4444;" />
        <img class="avatar-sm" src="${escapeHtml(avatarUrl(w.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" alt="" />
        <div style="flex:1;text-align:left;">
          <div style="font-weight:700;">#${idx + 1} ${escapeHtml(w.full_name)}</div>
          <div style="font-size:0.82rem;color:var(--text-muted);">${escapeHtml([w.position, w.department, w.employee_id].filter(Boolean).join(" • ") || "-")}</div>
        </div>
      </label>
    `
    )
    .join("");
  const btn = document.getElementById("btnConfirmAbsentRedraw");
  btn.disabled = true;
  btn.textContent = "🎲 ยืนยันจับใหม่ (0 คน)";
  openModal("absentSelectModal");
}

function updateAbsentConfirmBtn() {
  const cnt = document.querySelectorAll("#absentSelectList .absent-chk:checked").length;
  const btn = document.getElementById("btnConfirmAbsentRedraw");
  btn.disabled = cnt === 0;
  btn.textContent = `🎲 ยืนยันจับใหม่ (${cnt} คน)`;
}

function confirmBatchAbsentRedraw() {
  const ids = Array.from(document.querySelectorAll("#absentSelectList .absent-chk:checked")).map((el) => Number(el.value));
  if (ids.length) executeBatchRedraw(ids);
}

async function executeBatchRedraw(winnerIds) {
  if (!winnerIds.length) return;
  try {
    let targetPrizeId = null;
    const absentNames = [];
    const slots = [];

    for (const wid of winnerIds) {
      const res = await apiFetch(`/api/draw/forfeit/${wid}`, { method: "POST" });
      if (res.absent_participant_id) sessionAbsentIds.push(res.absent_participant_id);
      if (res.absent_name) absentNames.push(res.absent_name);
      targetPrizeId = res.prize_id;
      const sIdx = currentRoundWinners.findIndex((w) => String(w.winner_id) === String(wid));
      if (sIdx >= 0) slots.push(sIdx);
    }

    slots.sort((a, b) => a - b);
    pendingRedrawSlots = slots;
    for (let i = slots.length - 1; i >= 0; i--) {
      currentRoundWinners.splice(slots[i], 1);
    }

    closeModal("absentSelectModal");
    stopCelebrationFX();
    document.getElementById("winnerOverlay").classList.add("hidden");
    await Promise.all([loadPrizes(), loadWinners()]);
    await selectPrizeForDraw(targetPrizeId);

    const redrawCount = Math.min(winnerIds.length, appState.eligiblePool.length);
    if (redrawCount <= 0) {
      currentRoundWinners = [];
      pendingRedrawSlots = [];
      backToPrizeSelect();
      return showToast("ไม่มีรายชื่อผู้มีสิทธิ์เหลือสำหรับจับใหม่แล้ว", true);
    }

    const batchInp = document.getElementById("drawBatchInput");
    if (batchInp) {
      batchInp.value = String(redrawCount);
      updateDrawBatchHint();
    }
    showToast(`ตัดสิทธิ์ ${absentNames.length} คนแล้ว — กำลังหมุนสุ่มจับใหม่ ${redrawCount} คน!`);
    setTimeout(() => startLuckyDraw(), 250);
  } catch (err) {
    showToast(err.message, true);
  }
}


/* -------------------- GOOGLE SHEETS REAL-TIME AUTO-SYNC -------------------- */
let gsSyncPollTimer = null;

async function loadGsSyncStatus() {
  try {
    const st = await apiFetch("/api/import/google-sheets/sync-status");
    const urlEl = document.getElementById("googleSheetsUrl");
    const chkEl = document.getElementById("gsAutoSyncToggle");
    const intEl = document.getElementById("gsSyncInterval");
    if (urlEl && st.url && !urlEl.value) urlEl.value = st.url;
    if (chkEl) chkEl.checked = !!st.enabled;
    if (intEl && st.interval_sec) intEl.value = String(st.interval_sec);
    updateGsStatusUi(st);
    ensureGsUiPolling(!!st.enabled);
  } catch {}
}

function updateGsStatusUi(st) {
  const txtEl = document.getElementById("gsSyncStatusText");
  if (!txtEl) return;
  if (st.last_error) {
    txtEl.innerHTML = `<span style="color:#f87171;">⚠️ ${escapeHtml(st.last_error)}</span>`;
    return;
  }
  if (st.enabled) {
    const timeStr = st.last_at ? new Date(st.last_at).toLocaleTimeString("th-TH") : "-";
    txtEl.innerHTML = `<span style="color:#4ade80;">🟢 กำลังซิงก์อัตโนมัติทุก ${st.interval_sec || 15} วินาที</span> • อัปเดตล่าสุด ${timeStr} (เพิ่มใหม่ล่าสุด ${st.last_inserted || 0} คน)`;
  } else {
    txtEl.textContent = "ปิดอยู่ — เปิดเพื่อดึงรายชื่อใหม่จาก Google Sheets เข้ากองสุ่มอัตโนมัติ";
  }
}

function ensureGsUiPolling(enabled) {
  clearInterval(gsSyncPollTimer);
  gsSyncPollTimer = null;
  if (enabled) {
    gsSyncPollTimer = setInterval(async () => {
      await Promise.all([loadParticipants(), loadGsSyncStatus()]);
    }, 8000);
  }
}

async function toggleGsAutoSync() {
  const enabled = document.getElementById("gsAutoSyncToggle").checked;
  const url = document.getElementById("googleSheetsUrl").value.trim();
  const interval_sec = Number(document.getElementById("gsSyncInterval").value) || 15;
  if (enabled && !url) {
    document.getElementById("gsAutoSyncToggle").checked = false;
    return showToast("กรุณาวางลิงก์ Google Sheets ก่อนเปิด Auto-Sync", true);
  }
  try {
    const res = await apiFetch("/api/import/google-sheets/sync-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled, url, interval_sec }),
    });
    if (enabled) {
      await loadParticipants();
      showToast(`เปิด Auto-Sync แล้ว! (เพิ่มข้อมูลใหม่ ${res.inserted || 0} คน)`);
    } else {
      showToast("ปิดการซิงก์อัตโนมัติแล้ว");
    }
    await loadGsSyncStatus();
  } catch (err) {
    document.getElementById("gsAutoSyncToggle").checked = false;
    showToast(err.message, true);
  }
}

async function syncSheetsNow() {
  const url = document.getElementById("googleSheetsUrl").value.trim();
  if (!url) return showToast("กรุณาวางลิงก์ Google Sheets ก่อนซิงก์", true);
  try {
    const res = await apiFetch("/api/import/google-sheets/sync-now", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    await Promise.all([loadParticipants(), loadGsSyncStatus()]);
    showToast(`ซิงก์ข้อมูลสำเร็จ! เพิ่มรายชื่อใหม่ ${res.inserted || 0} คน`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deduplicateParticipants() {
  try {
    const res = await apiFetch("/api/participants/deduplicate", { method: "POST" });
    await loadParticipants();
    showToast(
      res.deleted_duplicates > 0
        ? `ลบรายชื่อซ้ำออกแล้ว ${res.deleted_duplicates} รายการ`
        : "ไม่มีรายชื่อซ้ำในระบบ"
    );
  } catch (err) {
    showToast(err.message, true);
  }
}

function formatPersonSubtitle(p) {
  const customCols = Array.isArray(appState.settings.display_columns) ? appState.settings.display_columns : [];
  if (customCols.length > 0) {
    return customCols
      .map((col) => {
        if (col === "ตำแหน่ง") return p.position || (p.extra_data && p.extra_data[col]) || "";
        if (col === "แผนก") return p.department || (p.extra_data && p.extra_data[col]) || "";
        if (col === "รหัสพนักงาน") return p.employee_id || (p.extra_data && p.extra_data[col]) || "";
        return p.extra_data && p.extra_data[col] ? String(p.extra_data[col]) : "";
      })
      .filter((v) => String(v).trim() !== "")
      .join(" • ");
  }
  return [p.position, p.department].filter(Boolean).join(" • ");
}

function renderDisplayColumnsSelector() {
  const box = document.getElementById("displayColumnsList");
  if (!box) return;
  const cols = new Set();
  appState.participants.forEach((p) => {
    if (p.position) cols.add("ตำแหน่ง");
    if (p.department) cols.add("แผนก");
    if (p.employee_id) cols.add("รหัสพนักงาน");
    if (p.extra_data && typeof p.extra_data === "object") {
      Object.keys(p.extra_data).forEach((k) => {
        if (k && !/^Column_\d+$/.test(k)) cols.add(k);
      });
    }
  });
  const selected = new Set(Array.isArray(appState.settings.display_columns) ? appState.settings.display_columns : []);
  if (!cols.size) {
    box.innerHTML = '<span style="color:var(--text-muted);font-size:0.84rem;">นำเข้ารายชื่อผู้เข้าร่วมก่อน เพื่อเลือกคอลัมน์ที่ต้องการแสดง</span>';
    return;
  }
  box.innerHTML = Array.from(cols)
    .map(
      (c) => `
      <label style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:8px;border:1px solid var(--border);cursor:pointer;font-size:0.86rem;">
        <input type="checkbox" value="${escapeHtml(c)}" ${selected.has(c) ? "checked" : ""} onchange="saveSettings()" />
        <span>${escapeHtml(c)}</span>
      </label>
    `
    )
    .join("");
}


/* ==================== REAL-TIME REMOTE SYNC & MOBILE CONTROLLER ==================== */
const remoteSync = {
  isRemote: false,
  eventSource: null,
  pollTimer: null,
  heartbeatTimer: null,
  lastSpinId: 0,
  lastVersion: 0,
  lastDataRev: null,
  remoteSpinTimer: null,
  remoteSpinActive: false,
  lastSnapshot: null,
};

function openRemoteQrModal() {
  const remoteUrl = `${window.location.origin}/?mode=remote`;
  const urlInp = document.getElementById("remoteShareUrl");
  const qrImg = document.getElementById("remoteQrImage");
  if (urlInp) urlInp.value = remoteUrl;
  if (qrImg) {
    qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(remoteUrl)}`;
  }
  openModal("remoteQrModal");
}

function copyRemoteUrl() {
  const urlInp = document.getElementById("remoteShareUrl");
  if (!urlInp) return;
  navigator.clipboard?.writeText(urlInp.value).then(
    () => showToast("คัดลอกลิงก์รีโมทมือถือแล้ว"),
    () => {
      urlInp.select();
      document.execCommand("copy");
      showToast("คัดลอกลิงก์รีโมทมือถือแล้ว");
    }
  );
}

async function syncRemoteSelectPrize(prizeId, drawCount) {
  try {
    await fetch("/api/remote/select-prize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prize_id: prizeId, draw_count: drawCount || 1 }),
    });
  } catch (_) {}
}

async function syncRemoteCloseWinner(status) {
  try {
    await fetch("/api/remote/close-winner", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: status || "ready" }),
    });
  } catch (_) {}
}

function startRemoteSubscription(onSnapshot) {
  stopRemoteSubscription();
  if (typeof EventSource !== "undefined") {
    try {
      const es = new EventSource("/api/remote/stream");
      es.onmessage = (ev) => {
        try {
          const snap = JSON.parse(ev.data);
          onSnapshot(snap);
        } catch (_) {}
      };
      remoteSync.eventSource = es;
    } catch (_) {}
  }
  fetch("/api/remote/state")
    .then((r) => (r.ok ? r.json() : null))
    .then((snap) => {
      if (snap) onSnapshot(snap);
    })
    .catch(() => {});
  remoteSync.pollTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/remote/state");
      if (res.ok) {
        const snap = await res.json();
        onSnapshot(snap);
      }
    } catch (_) {}
  }, 1500);
}

function stopRemoteSubscription() {
  if (remoteSync.eventSource) {
    try {
      remoteSync.eventSource.close();
    } catch (_) {}
    remoteSync.eventSource = null;
  }
  if (remoteSync.pollTimer) {
    clearInterval(remoteSync.pollTimer);
    remoteSync.pollTimer = null;
  }
}

function applyDrawRemoteReadyUI(noQuotaOverride = null, eligOverride = null) {
  const fnEl = document.getElementById("drawFullName");
  const roleEl = document.getElementById("drawRole");
  const btn = document.getElementById("btnStartDraw");
  const pr = appState.currentPrize;
  const noQuota = noQuotaOverride !== null ? noQuotaOverride : (pr ? pr.remaining_count <= 0 : false);
  const eligCnt = eligOverride !== null ? eligOverride : appState.eligiblePool.length;
  const connected = Boolean(remoteSync.isConnected);

  if (!appState.isDrawing && fnEl) {
    if (connected) {
      fnEl.classList.remove("waiting-remote");
      fnEl.classList.add("ready-remote");
      fnEl.textContent = "พร้อมสำหรับการสุ่ม";
      if (roleEl) roleEl.textContent = "✅ มือถือเชื่อมต่อแล้ว — กด START เพื่อเริ่มสุ่ม";
    } else {
      fnEl.classList.remove("ready-remote");
      fnEl.classList.add("waiting-remote");
      fnEl.textContent = "⏳ กำลังรอผู้สุ่ม...";
      if (roleEl) roleEl.textContent = "กรุณาเชื่อมต่อมือถือเพื่อเริ่มสุ่ม (ปุ่มถูกล็อคไว้ชั่วคราว)";
    }
  }
  if (btn) {
    btn.disabled = !connected || noQuota || eligCnt <= 0;
  }
}

function updateRemoteStatusBadge(isConnected) {
  remoteSync.isConnected = Boolean(isConnected);
  const drawView = document.getElementById("presDrawView");
  if (drawView && !drawView.classList.contains("hidden") && !appState.isDrawing) {
    applyDrawRemoteReadyUI();
  }
}

async function refreshAfterBackOfficeChange() {
  try {
    await Promise.all([loadWinners(), loadPrizes()]);
  } catch (_) {
    return;
  }
  // forget "absent" marks whose history row was deleted (rights were returned)
  const absentNow = new Set((appState.winners || []).filter((w) => w.status === "absent").map((w) => w.participant_id));
  for (let i = sessionAbsentIds.length - 1; i >= 0; i--) {
    if (!absentNow.has(sessionAbsentIds[i])) sessionAbsentIds.splice(i, 1);
  }
  const drawView = document.getElementById("presDrawView");
  const overlay = document.getElementById("winnerOverlay");
  const inDraw = drawView && !drawView.classList.contains("hidden");
  const overlayOpen = overlay && !overlay.classList.contains("hidden");
  if (inDraw && !appState.isDrawing && !overlayOpen && appState.currentPrize) {
    if (!appState.prizes.some((p) => p.id === appState.currentPrize.id)) {
      backToPrizeSelect(true);
    } else {
      selectPrizeForDraw(appState.currentPrize.id, true);
    }
  }
}

function handlePresentationRemoteSnapshot(snap) {
  if (!snap) return;
  updateRemoteStatusBadge(Boolean(snap.remote_connected));

  if (typeof snap.data_rev === "number" && snap.data_rev !== remoteSync.lastDataRev) {
    const isFirst = remoteSync.lastDataRev === null;
    remoteSync.lastDataRev = snap.data_rev;
    if (!isFirst) refreshAfterBackOfficeChange();
  }

  if (snap.status === "spinning" && snap.spin_id && snap.spin_id !== remoteSync.lastSpinId) {
    remoteSync.lastSpinId = snap.spin_id;
    remoteSync.lastVersion = snap.version;
    remoteSync.lastSnapshot = snap;
    runSyncedPresentationSpin(snap);
    return;
  }

  if (!appState.isDrawing && snap.version !== remoteSync.lastVersion) {
    const overlay = document.getElementById("winnerOverlay");
    const overlayOpen = overlay && !overlay.classList.contains("hidden");
    if (overlayOpen && (snap.status === "ready" || snap.status === "idle")) {
      currentRoundWinners = [];
      pendingRedrawSlots = [];
      stopCelebrationFX();
      overlay.classList.add("hidden");
      if (snap.status === "idle") {
        backToPrizeSelect(true);
      } else if (snap.prize_id) {
        selectPrizeForDraw(snap.prize_id, true);
      }
    } else if (snap.status === "ready" && snap.prize && appState.currentPrize && snap.prize.id === appState.currentPrize.id) {
      appState.currentPrize = snap.prize;
      const inp = document.getElementById("drawBatchInput");
      if (inp && document.activeElement !== inp && snap.draw_count) {
        inp.value = String(snap.draw_count);
      }
      updateDrawBatchHint();
      const isGrand = snap.prize.prize_type === "grand";
      document.getElementById("drawPrizeBanner").textContent = `${isGrand ? "👑 GRAND PRIZE: " : "🎁 "}${snap.prize.name} (เหลือ ${snap.prize.remaining_count} รางวัล)`;
      const noQuota = snap.prize.remaining_count <= 0;
      applyDrawRemoteReadyUI(noQuota, snap.prize.eligible_count);
      const warnEl = document.getElementById("drawNoQuotaWarning");
      if (warnEl) warnEl.classList.toggle("hidden", !noQuota);
      document.getElementById("drawBatchWrap")?.classList.toggle("hidden", noQuota);
    }
  }

  remoteSync.lastVersion = snap.version;
  remoteSync.lastSnapshot = snap;
}

function runSyncedPresentationSpin(snap) {
  const candidates = Array.isArray(snap.spin_candidates) && snap.spin_candidates.length ? snap.spin_candidates : [];
  const winners = Array.isArray(snap.winners) ? snap.winners : [];
  if (!winners.length) return;

  if (snap.prize) {
    appState.currentPrize = snap.prize;
  }
  const selectView = document.getElementById("presPrizeSelectView");
  const drawView = document.getElementById("presDrawView");
  if (selectView) selectView.classList.add("hidden");
  if (drawView) drawView.classList.remove("hidden");

  const overlay = document.getElementById("winnerOverlay");
  if (overlay && !overlay.classList.contains("hidden")) {
    stopCelebrationFX();
    overlay.classList.add("hidden");
  }

  if (snap.prize) {
    const isGrand = snap.prize.prize_type === "grand";
    document.getElementById("drawPrizeBanner").textContent = `${isGrand ? "👑 GRAND PRIZE: " : "🎁 "}${snap.prize.name} (เหลือ ${snap.prize.remaining_count} รางวัล)`;
  }

  stopDrawTimers();
  appState.isDrawing = true;
  document.getElementById("btnStartDraw")?.classList.add("hidden");
  document.getElementById("drawBatchWrap")?.classList.add("hidden");
  document.getElementById("btnStopAndPick")?.classList.add("hidden");
  const backBtn = document.getElementById("btnBackToPrizes");
  if (backBtn) backBtn.disabled = true;

  const warmUp = [340, 280, 220, 180];
  const turboFast = Array.from({ length: 50 }, () => 78);
  const slowDown = [120, 150, 190, 240, 310, 400, 520, 680, 880, 1150];
  const delays = [...warmUp, ...turboFast, ...slowDown];
  let step = 0;

  document.getElementById("drawPhaseLabel").textContent = "✨ กำลังสุ่มรายชื่อ (ลุ้นระทึก 10 วินาที)...";

  const runStep = () => {
    if (!appState.isDrawing) return;
    const isLast = step === delays.length - 1;
    const p = isLast
      ? winners[0]
      : candidates[step % Math.max(1, candidates.length - 1)] || winners[0];
    const delay = delays[step];
    renderPreviewPerson(p);
    playTickSound();
    step++;
    if (step < delays.length) {
      appState.drawAutoTimer = setTimeout(runStep, delay);
    } else {
      document.getElementById("drawPhaseLabel").textContent = `🎯 หยุดที่: ${winners[0].full_name} — กำลังประกาศผล!`;
      appState.drawAutoTimer = setTimeout(async () => {
        appState.isDrawing = false;
        syncRemoteCloseWinner("announced");
        showWinnerAnnouncement(winners, snap.prize_status || { remaining_count: snap.prize ? snap.prize.remaining_count : 0 });
        await Promise.all([loadPrizes(), loadWinners()]);
      }, 1100);
    }
  };

  runStep();
}

/* -------------------- MOBILE REMOTE CONTROLLER FUNCTIONS -------------------- */
async function initRemoteMode() {
  remoteSync.isRemote = true;
  document.getElementById("welcomeMode")?.classList.add("hidden");
  document.getElementById("adminMode")?.classList.add("hidden");
  document.getElementById("presentationMode")?.classList.add("hidden");
  document.getElementById("remoteControlMode")?.classList.remove("hidden");

  try {
    const res = await apiFetch("/api/settings");
    const s = (res && res.settings) ? res.settings : (res || {});
    appState.settings = s;
    const evEl = document.getElementById("remoteEventName");
    const orgEl = document.getElementById("remoteOrgName");
    if (evEl && s.event_name) evEl.textContent = `📱 ${s.event_name}`;
    if (orgEl && s.org_name) orgEl.textContent = s.org_name;
  } catch (_) {}

  const sendHeartbeat = async () => {
    try {
      const res = await fetch("/api/remote/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const pill = document.getElementById("remoteConnPill");
      if (pill) pill.textContent = res.ok ? "🟢 เชื่อมต่อจอหลักแล้ว" : "🔴 ขาดการเชื่อมต่อ";
    } catch (_) {
      const pill = document.getElementById("remoteConnPill");
      if (pill) pill.textContent = "🔴 กำลังเชื่อมต่อใหม่...";
    }
  };
  await sendHeartbeat();
  remoteSync.heartbeatTimer = setInterval(sendHeartbeat, 2500);
  startRemoteSubscription(handleMobileRemoteSnapshot);
}

function handleMobileRemoteSnapshot(snap) {
  if (!snap) return;
  remoteSync.lastSnapshot = snap;

  if (snap.status === "spinning" && snap.spin_id && snap.spin_id !== remoteSync.lastSpinId) {
    remoteSync.lastSpinId = snap.spin_id;
    runSyncedMobileSpin(snap);
    return;
  }

  if (remoteSync.remoteSpinActive) return;

  const idleWrap = document.getElementById("remoteIdleWrap");
  const readyWrap = document.getElementById("remoteReadyWrap");
  const spinWrap = document.getElementById("remoteSpinWrap");
  const winWrap = document.getElementById("remoteWinnerWrap");

  if (snap.status === "idle" || !snap.prize) {
    idleWrap?.classList.remove("hidden");
    readyWrap?.classList.add("hidden");
    spinWrap?.classList.add("hidden");
    winWrap?.classList.add("hidden");
    return;
  }

  if ((snap.status === "announced" || (snap.status === "spinning" && snap.spin_id === remoteSync.lastSpinId)) && Array.isArray(snap.winners) && snap.winners.length) {
    renderMobileWinners(snap);
    return;
  }

  idleWrap?.classList.add("hidden");
  spinWrap?.classList.add("hidden");
  winWrap?.classList.add("hidden");
  readyWrap?.classList.remove("hidden");

  const pr = snap.prize;
  const isGrand = pr.prize_type === "grand";
  document.getElementById("remotePrizePill").textContent = `${isGrand ? "👑 GRAND PRIZE: " : "🎁 "}${pr.name}`;
  document.getElementById("remotePrizeQuota").textContent = `คงเหลือ ${pr.remaining_count} / ${pr.quantity} รางวัล • ผู้มีสิทธิ์ ${pr.eligible_count} คน`;

  const cntInp = document.getElementById("remoteDrawCount");
  const maxN = Math.max(1, Math.min(pr.remaining_count || 0, pr.eligible_count || 0));
  if (cntInp) {
    cntInp.max = String(maxN);
    if (document.activeElement !== cntInp) {
      cntInp.value = String(Math.min(snap.draw_count || 1, maxN));
    } else if ((parseInt(cntInp.value, 10) || 1) > maxN) {
      cntInp.value = String(maxN);
    }
  }

  const startBtn = document.getElementById("remoteStartBtn");
  const noQuota = pr.remaining_count <= 0 || pr.eligible_count <= 0;
  if (startBtn) startBtn.disabled = noQuota;
  document.getElementById("remoteNoQuotaMsg")?.classList.toggle("hidden", !noQuota);
  document.querySelector("#remoteReadyWrap .remote-qty-row")?.classList.toggle("hidden", noQuota);
}

function runSyncedMobileSpin(snap) {
  clearTimeout(remoteSync.remoteSpinTimer);
  remoteSync.remoteSpinActive = true;

  document.getElementById("remoteIdleWrap")?.classList.add("hidden");
  document.getElementById("remoteReadyWrap")?.classList.add("hidden");
  document.getElementById("remoteWinnerWrap")?.classList.add("hidden");
  document.getElementById("remoteSpinWrap")?.classList.remove("hidden");

  const pr = snap.prize || {};
  const isGrand = pr.prize_type === "grand";
  document.getElementById("remoteSpinPrize").textContent = `${isGrand ? "👑 " : "🎁 "}${pr.name || "กำลังสุ่มรางวัล"}`;
  document.getElementById("remoteSpinPhase").textContent = "✨ กำลังหมุนสุ่มพร้อมหน้าจอหลัก...";

  const candidates = Array.isArray(snap.spin_candidates) && snap.spin_candidates.length ? snap.spin_candidates : [];
  const winners = Array.isArray(snap.winners) ? snap.winners : [];
  if (!winners.length) {
    remoteSync.remoteSpinActive = false;
    return;
  }

  const warmUp = [340, 280, 220, 180];
  const turboFast = Array.from({ length: 50 }, () => 78);
  const slowDown = [120, 150, 190, 240, 310, 400, 520, 680, 880, 1150];
  const delays = [...warmUp, ...turboFast, ...slowDown];
  let step = 0;

  const runStep = () => {
    const isLast = step === delays.length - 1;
    const p = isLast
      ? winners[0]
      : candidates[step % Math.max(1, candidates.length - 1)] || winners[0];
    document.getElementById("remoteSpinAvatar").src = avatarUrl(p.photo_path);
    document.getElementById("remoteSpinName").textContent = p.full_name || "-";
    document.getElementById("remoteSpinRole").textContent = formatPersonSubtitle(p) || "";
    const delay = delays[step];
    step++;
    if (step < delays.length) {
      remoteSync.remoteSpinTimer = setTimeout(runStep, delay);
    } else {
      document.getElementById("remoteSpinPhase").textContent = `🎯 หยุดที่: ${winners[0].full_name}!`;
      remoteSync.remoteSpinTimer = setTimeout(() => {
        remoteSync.remoteSpinActive = false;
        renderMobileWinners(snap);
      }, 1100);
    }
  };
  runStep();
}

function renderMobileWinners(snap) {
  document.getElementById("remoteIdleWrap")?.classList.add("hidden");
  document.getElementById("remoteReadyWrap")?.classList.add("hidden");
  document.getElementById("remoteSpinWrap")?.classList.add("hidden");
  document.getElementById("remoteWinnerWrap")?.classList.remove("hidden");

  const winners = snap.winners || [];
  const pr = snap.prize || {};
  document.getElementById("remoteWinnerPrize").textContent = `${pr.prize_type === "grand" ? "👑 " : "🎁 "}${pr.name || ""} (${winners.length} รางวัล)`;
  const hintEl = document.getElementById("remoteWinnerHint");
  if (hintEl) hintEl.classList.toggle("hidden", winners.length <= 1);

  if (remoteSync.renderedWinSpinId === snap.spin_id) return;
  remoteSync.renderedWinSpinId = snap.spin_id;

  const listEl = document.getElementById("remoteWinnerList");
  if (listEl) {
    const showChk = winners.length > 1;
    listEl.innerHTML = winners
      .map(
        (w, i) => `
      <label style="display:flex;align-items:center;gap:10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,215,0,0.35);border-radius:12px;padding:10px 12px;text-align:left;cursor:${showChk ? "pointer" : "default"};">
        ${showChk ? `<input type="checkbox" class="remote-absent-chk" value="${w.winner_id}" data-pid="${w.participant_id}" style="width:20px;height:20px;accent-color:#ef4444;flex-shrink:0;" />` : ""}
        <img src="${escapeHtml(avatarUrl(w.photo_path))}" onerror="this.src='${DEFAULT_AVATAR}'" style="width:44px;height:44px;border-radius:50%;object-fit:cover;border:2px solid #ffd700;flex-shrink:0;" />
        <div style="min-width:0;">
          <div style="font-weight:800;color:#ffffff;font-size:0.98rem;">${i + 1}. ${escapeHtml(w.full_name)}</div>
          <div style="font-size:0.8rem;color:#cbd5e1;">${escapeHtml(formatPersonSubtitle(w))}</div>
        </div>
      </label>`
      )
      .join("");
  }
}

async function remoteAbsentRedraw() {
  const snap = remoteSync.lastSnapshot;
  const winners = (snap && snap.winners) || [];
  if (!winners.length) return;

  let targetIds = [];
  let absentPids = [];
  if (winners.length === 1) {
    targetIds = [winners[0].winner_id];
    absentPids = [winners[0].participant_id];
  } else {
    const chks = Array.from(document.querySelectorAll("#remoteWinnerList .remote-absent-chk:checked"));
    if (!chks.length) {
      return showToast("กรุณาแตะเลือกชื่อผู้ที่ไม่อยู่ในงานก่อนกดจับใหม่", true);
    }
    targetIds = chks.map((c) => Number(c.value));
    absentPids = chks.map((c) => Number(c.dataset.pid)).filter(Boolean);
  }

  const btn = document.getElementById("remoteRedrawBtn");
  if (btn) btn.disabled = true;
  try {
    let prizeId = snap.prize_id;
    for (const wid of targetIds) {
      const res = await apiFetch(`/api/draw/forfeit/${wid}`, { method: "POST" });
      if (res.prize_id) prizeId = res.prize_id;
      if (res.absent_participant_id && !sessionAbsentIds.includes(res.absent_participant_id)) {
        sessionAbsentIds.push(res.absent_participant_id);
      }
    }
    for (const pid of absentPids) {
      if (pid && !sessionAbsentIds.includes(pid)) sessionAbsentIds.push(pid);
    }
    const started = await apiFetch("/api/remote/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prize_id: prizeId,
        batch_size: targetIds.length,
        absent_ids: sessionAbsentIds,
      }),
    });
    if (btn) btn.disabled = false;
    handleMobileRemoteSnapshot(started);
  } catch (err) {
    if (btn) btn.disabled = false;
    showToast(err.message, true);
  }
}

async function confirmRemoteDrawCount() {
  // The phone can only choose HOW MANY to draw this round (never more than what is left).
  const snap = remoteSync.lastSnapshot;
  const pr = snap && snap.prize;
  if (!pr) return;
  const maxN = Math.max(1, Math.min(pr.remaining_count || 0, pr.eligible_count || 0));
  const typed = Math.max(1, parseInt(document.getElementById("remoteDrawCount")?.value, 10) || 1);
  const n = Math.min(typed, maxN);
  const cntInp = document.getElementById("remoteDrawCount");
  if (cntInp) cntInp.value = String(n);
  try {
    const updated = await apiFetch("/api/remote/select-prize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prize_id: pr.id, draw_count: n }),
    });
    handleMobileRemoteSnapshot(updated);
    showToast(typed > n
      ? `สุ่มได้สูงสุด ${n} รางวัลตามจำนวนคงเหลือ (เพิ่มรางวัลได้ที่หลังบ้านเท่านั้น)`
      : `ยืนยันจำนวนสุ่มรอบนี้ ${n} รางวัลแล้ว`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function startRemoteDraw() {
  const snap = remoteSync.lastSnapshot;
  if (!snap || !snap.prize_id) return showToast("ยังไม่ได้เลือกรางวัลบนจอหลัก", true);
  const btn = document.getElementById("remoteStartBtn");
  if (btn) btn.disabled = true;
  const prNow = snap.prize || {};
  const maxN = Math.max(0, Math.min(prNow.remaining_count || 0, prNow.eligible_count || 0));
  if (maxN <= 0) {
    if (btn) btn.disabled = false;
    return showToast("รางวัลนี้สุ่มครบจำนวนสูงสุดแล้ว — เพิ่มได้ที่หลังบ้านเท่านั้น", true);
  }
  const batchSize = Math.min(maxN, Math.max(1, parseInt(document.getElementById("remoteDrawCount")?.value, 10) || 1));
  try {
    const res = await apiFetch("/api/remote/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prize_id: snap.prize_id,
        batch_size: batchSize,
      }),
    });
    handleMobileRemoteSnapshot(res);
  } catch (err) {
    if (btn) btn.disabled = false;
    showToast(err.message, true);
  }
}

async function closeRemoteWinner() {
  try {
    const res = await apiFetch("/api/remote/close-winner", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "ready" }),
    });
    handleMobileRemoteSnapshot(res);
  } catch (err) {
    showToast(err.message, true);
  }
}


/* ==================== IN-APP CAMERA QR SCANNER (LENS-STYLE) ==================== */
const qrScannerState = {
  stream: null,
  rafId: null,
  active: false,
  canvas: null,
  ctx: null,
  detector: null,
};

async function openQrScannerModal() {
  openModal("qrScannerModal");
  const statusEl = document.getElementById("qrScanStatus");
  const videoEl = document.getElementById("qrVideo");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (statusEl) statusEl.textContent = "⚠️ เบราว์เซอร์นี้ไม่รองรับการเปิดกล้อง (ต้องเปิดผ่าน HTTPS)";
    return;
  }
  if (statusEl) statusEl.textContent = "⏳ กำลังเปิดกล้อง...";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    qrScannerState.stream = stream;
    qrScannerState.active = true;
    videoEl.srcObject = stream;
    await videoEl.play();
    if ("BarcodeDetector" in window) {
      try {
        qrScannerState.detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      } catch (_) {
        qrScannerState.detector = null;
      }
    }
    if (statusEl) statusEl.textContent = "📷 ส่องไปที่ QR Code เพื่อสแกนอัตโนมัติ...";
    scanQrFrameLoop();
  } catch (err) {
    if (statusEl) statusEl.textContent = "❌ ไม่สามารถเข้าถึงกล้องได้: " + (err.message || "กรุณาอนุญาตสิทธิ์กล้อง");
  }
}

function closeQrScannerModal() {
  qrScannerState.active = false;
  if (qrScannerState.rafId) {
    cancelAnimationFrame(qrScannerState.rafId);
    qrScannerState.rafId = null;
  }
  if (qrScannerState.stream) {
    qrScannerState.stream.getTracks().forEach((t) => t.stop());
    qrScannerState.stream = null;
  }
  const videoEl = document.getElementById("qrVideo");
  if (videoEl) videoEl.srcObject = null;
  closeModal("qrScannerModal");
}

async function scanQrFrameLoop() {
  if (!qrScannerState.active) return;
  const videoEl = document.getElementById("qrVideo");
  const statusEl = document.getElementById("qrScanStatus");
  if (videoEl && videoEl.readyState >= 2) {
    let rawValue = null;
    if (qrScannerState.detector) {
      try {
        const codes = await qrScannerState.detector.detect(videoEl);
        if (codes && codes.length && codes[0].rawValue) {
          rawValue = codes[0].rawValue;
        }
      } catch (_) {}
    }
    if (!rawValue && typeof window.jsQR === "function") {
      const w = videoEl.videoWidth;
      const h = videoEl.videoHeight;
      if (w > 0 && h > 0) {
        if (!qrScannerState.canvas) {
          qrScannerState.canvas = document.createElement("canvas");
          qrScannerState.ctx = qrScannerState.canvas.getContext("2d", { willReadFrequently: true });
        }
        qrScannerState.canvas.width = w;
        qrScannerState.canvas.height = h;
        qrScannerState.ctx.drawImage(videoEl, 0, 0, w, h);
        const imgData = qrScannerState.ctx.getImageData(0, 0, w, h);
        const code = window.jsQR(imgData.data, w, h, { inversionAttempts: "dontInvert" });
        if (code && code.data) {
          rawValue = code.data;
        }
      }
    }
    if (rawValue) {
      if (statusEl) statusEl.textContent = "✅ สแกนสำเร็จ! กำลังเปิดหน้าควบคุม...";
      closeQrScannerModal();
      if (/^https?:\/\//i.test(rawValue)) {
        window.location.href = rawValue;
      } else {
        showToast("พบ QR: " + rawValue);
      }
      return;
    }
  }
  qrScannerState.rafId = requestAnimationFrame(scanQrFrameLoop);
}
