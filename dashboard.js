const $ = (id) => document.getElementById(id);

const accountSelect = $("account-select");
const dateRangeSelect = $("date-range-select");
const customDateFields = $("custom-date-fields");
const dateStartInput = $("date-start");
const dateEndInput = $("date-end");
const searchInput = $("search-input");
const minCountSelect = $("min-count-select");
const table = $("peers-table");
const tbody = $("peers-tbody");
const sortStatus = $("sort-status");
const emptyState = $("empty-state");
const syncNowTop = $("sync-now-top");
const syncNowPanel = $("sync-now-panel");
const partnerConnected = $("partner-connected");
const manualPartnerDetails = $("manual-partner-details");
const partnerForm = $("partner-form");
const partnerIdInput = $("partner-id-input");
const syncFeedback = $("sync-feedback");
const peerDialog = $("peer-dialog");
const tabs = [...document.querySelectorAll('[role="tab"]')];
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

const CATEGORY_LABELS = {
  mutual: "双向互动",
  outbound: "我单向别人",
  inbound: "别人单向我",
};

const CATEGORY_CLASS = {
  mutual: "badge-mutual",
  outbound: "badge-outbound",
  inbound: "badge-inbound",
};

const CATEGORY_ORDER = {
  mutual: 0,
  outbound: 1,
  inbound: 2,
};

let state = {
  ownId: "",
  accounts: [],
  activeAccount: null,
  summaries: {},
  profiles: {},
  linkedPartner: null,
  lastPartnerSyncAt: null,
};

const AVATAR_COLORS = ["#0284c7", "#0d9488", "#2563eb", "#7c3aed", "#db2777", "#d97706", "#059669"];

function avatarColor(handle) {
  let hash = 0;
  for (let i = 0; i < handle.length; i++) hash = (hash * 31 + handle.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function createAvatarFallback(name, handle) {
  const span = document.createElement("span");
  span.className = "avatar-fallback";
  span.setAttribute("aria-hidden", "true");
  span.style.background = avatarColor(handle);
  const first = Array.from((name || handle).trim())[0] || "?";
  span.textContent = first.toUpperCase();
  return span;
}

function createAvatar(name, handle, avatarUrl) {
  if (!avatarUrl) return createAvatarFallback(name, handle);
  const img = document.createElement("img");
  img.className = "user-avatar";
  img.src = avatarUrl;
  img.alt = "";
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    img.replaceWith(createAvatarFallback(name, handle));
  }, { once: true });
  return img;
}

let activeCategory = "all";
let datePreset = "all";
let customDateStart = "";
let customDateEnd = "";
let searchQuery = "";
let minTotal = 1;
let sortKey = "total";
let sortType = "number";
let sortDirection = "descending";

function toLocalDateInputValue(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseLocalDate(str, endOfDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str || "")) return null;
  const [y, m, d] = str.split("-").map(Number);
  return endOfDay
    ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
    : new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function dateRangeBounds() {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
  switch (datePreset) {
    case "today":
      return { startMs: todayStart.getTime(), endMs: todayEnd.getTime(), key: toLocalDateInputValue(now) };
    case "yesterday": {
      const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      return {
        startMs: new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0, 0).getTime(),
        endMs: new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59, 999).getTime(),
        key: toLocalDateInputValue(y),
      };
    }
    case "7d": {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0);
      return { startMs: start.getTime(), endMs: todayEnd.getTime(), key: "7d" };
    }
    case "30d": {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0);
      return { startMs: start.getTime(), endMs: todayEnd.getTime(), key: "30d" };
    }
    case "custom": {
      let s = parseLocalDate(customDateStart, false);
      let e = parseLocalDate(customDateEnd, true);
      if (s !== null && e !== null && s > e) {
        s = parseLocalDate(customDateEnd, false);
        e = parseLocalDate(customDateStart, true);
      }
      return {
        startMs: s,
        endMs: e,
        key: `${customDateStart || "start"}_${customDateEnd || "end"}`,
      };
    }
    default:
      return { startMs: null, endMs: null, key: "all" };
  }
}

function formatTime(ts) {
  if (!ts) return "早先记录";
  const date = new Date(ts);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat("zh-CN", {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function currentSummary() {
  return state.activeAccount ? state.summaries[state.activeAccount] : null;
}

function scopedSummary() {
  const base = currentSummary();
  if (!base) return null;
  if (datePreset === "all") return base;

  const { startMs, endMs } = dateRangeBounds();
  if (startMs === null && endMs === null) return base;

  let totalSent = 0;
  let totalReceived = 0;
  let mutualPeers = 0;
  let mutualSent = 0;
  let mutualReceived = 0;
  let outboundPeers = 0;
  let outboundTotal = 0;
  let inboundPeers = 0;
  let inboundTotal = 0;
  const peers = [];

  for (const item of base.peers || []) {
    const records = [];
    let sent = 0;
    let received = 0;
    let lastInteractionAt = null;

    for (const rec of item.records || []) {
      const ts = rec.createdAt || rec.observedAt || null;
      if (!ts) continue;
      if (startMs !== null && ts < startMs) continue;
      if (endMs !== null && ts > endMs) continue;
      records.push(rec);
      if (rec.direction === "sent") sent++;
      else received++;
      if (!lastInteractionAt || ts > lastInteractionAt) lastInteractionAt = ts;
    }

    if (!records.length) continue;
    let category = "mutual";
    if (sent > 0 && received > 0) {
      mutualPeers++;
      mutualSent += sent;
      mutualReceived += received;
    } else if (sent > 0) {
      category = "outbound";
      outboundPeers++;
      outboundTotal += sent;
    } else {
      category = "inbound";
      inboundPeers++;
      inboundTotal += received;
    }
    totalSent += sent;
    totalReceived += received;
    peers.push({
      ...item,
      sent,
      received,
      total: sent + received,
      category,
      lastInteractionAt,
      records,
    });
  }

  return {
    account: base.account,
    stats: {
      totalPeers: peers.length,
      totalInteractions: totalSent + totalReceived,
      totalSent,
      totalReceived,
      mutualPeers,
      mutualSent,
      mutualReceived,
      mutualTotal: mutualSent + mutualReceived,
      outboundPeers,
      outboundTotal,
      inboundPeers,
      inboundTotal,
    },
    peers,
  };
}

function renderAccounts() {
  accountSelect.replaceChildren();
  if (!state.accounts.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无账号数据";
    accountSelect.append(opt);
    accountSelect.disabled = true;
    return;
  }
  accountSelect.disabled = false;
  for (const account of state.accounts) {
    const s = state.summaries[account]?.stats;
    const display = state.profiles?.[account]?.name || account;
    const opt = document.createElement("option");
    opt.value = account;
    opt.textContent = `${display}（${s?.totalPeers || 0} 人 · ${s?.totalInteractions || 0} 次）`;
    opt.selected = account === state.activeAccount;
    accountSelect.append(opt);
  }
}

function renderKpis() {
  const s = scopedSummary()?.stats || {
    totalPeers: 0,
    totalInteractions: 0,
    totalSent: 0,
    totalReceived: 0,
    mutualPeers: 0,
    mutualSent: 0,
    mutualReceived: 0,
    mutualTotal: 0,
    outboundPeers: 0,
    outboundTotal: 0,
    inboundPeers: 0,
    inboundTotal: 0,
  };

  $("kpi-total-peers").textContent = `${s.totalPeers} 人`;
  $("kpi-total-detail").textContent = `回我 ${s.totalReceived} · 我回 ${s.totalSent} · 共 ${s.totalInteractions} 次`;
  $("kpi-mutual-peers").textContent = `${s.mutualPeers} 人`;
  $("kpi-mutual-detail").textContent = `回我 ${s.mutualReceived} · 我回 ${s.mutualSent} · 共 ${s.mutualTotal} 次`;
  $("kpi-outbound-peers").textContent = `${s.outboundPeers} 人`;
  $("kpi-outbound-detail").textContent = `共我主动回复 ${s.outboundTotal} 次`;
  $("kpi-inbound-peers").textContent = `${s.inboundPeers} 人`;
  $("kpi-inbound-detail").textContent = `共对方回复我 ${s.inboundTotal} 次`;

  const mutualRate = s.totalPeers ? Math.round((s.mutualPeers / s.totalPeers) * 100) : 0;
  $("kpi-mutual-rate").textContent = `${mutualRate}%`;
  const total = s.totalPeers || 1;
  $("bar-mutual").style.width = `${(s.mutualPeers / total) * 100}%`;
  $("bar-outbound").style.width = `${(s.outboundPeers / total) * 100}%`;
  $("bar-inbound").style.width = `${(s.inboundPeers / total) * 100}%`;
  $("kpi-ratio-legend").textContent = `双向 ${s.mutualPeers} · 单向出 ${s.outboundPeers} · 单向入 ${s.inboundPeers}`;

  $("count-all").textContent = String(s.totalPeers);
  $("count-mutual").textContent = String(s.mutualPeers);
  $("count-outbound").textContent = String(s.outboundPeers);
  $("count-inbound").textContent = String(s.inboundPeers);
}

function renderCompanion() {
  $("own-id").textContent = state.ownId || "";

  const partner = state.linkedPartner;
  if (partner?.id) {
    partnerConnected.hidden = false;
    manualPartnerDetails.hidden = true;
    syncNowTop.hidden = false;
    $("partner-name").textContent = `${partner.name || "已关联扩展"}（${partner.id}）`;
    $("partner-meta").textContent = state.lastPartnerSyncAt
      ? `最近同步：${formatTime(state.lastPartnerSyncAt)}（浏览 X 时新增互动也会自动同步）`
      : "已自动关联，可点击右侧按钮立即双向合并历史记录。";
  } else {
    partnerConnected.hidden = true;
    manualPartnerDetails.hidden = false;
    syncNowTop.hidden = true;
  }
}

function displayNameOf(item) {
  return item.name || item.peer;
}

function sortValue(item, key) {
  switch (key) {
    case "peer":
      return displayNameOf(item);
    case "category":
      return `${CATEGORY_ORDER[item.category]}-${displayNameOf(item)}`;
    case "received":
      return item.received;
    case "sent":
      return item.sent;
    case "total":
      return item.total;
    case "diff":
      return item.sent - item.received;
    case "lastInteractionAt":
      return item.lastInteractionAt || item.lastObservedAt || 0;
    default:
      return item.total;
  }
}

function createRow(item) {
  const tr = document.createElement("tr");
  tr.dataset.peer = item.peer;
  const displayName = displayNameOf(item);

  const userTh = document.createElement("th");
  userTh.scope = "row";
  userTh.dataset.value = displayName;
  const userLink = document.createElement("a");
  userLink.className = "user-cell";
  userLink.href = `https://x.com/${encodeURIComponent(item.peer)}`;
  userLink.target = "_blank";
  userLink.rel = "noopener noreferrer";
  userLink.title = `前往 ${displayName} 的 X 主页`;
  const nameSpan = document.createElement("span");
  nameSpan.className = "user-name";
  nameSpan.textContent = displayName;
  userLink.append(createAvatar(item.name, item.peer, item.avatar), nameSpan);
  userTh.append(userLink);

  const catTd = document.createElement("td");
  catTd.dataset.value = String(CATEGORY_ORDER[item.category]);
  const badge = document.createElement("span");
  badge.className = `badge ${CATEGORY_CLASS[item.category]}`;
  badge.textContent = CATEGORY_LABELS[item.category];
  catTd.append(badge);

  const recvTd = document.createElement("td");
  recvTd.dataset.value = String(item.received);
  recvTd.textContent = String(item.received);

  const sentTd = document.createElement("td");
  sentTd.dataset.value = String(item.sent);
  sentTd.textContent = String(item.sent);

  const totalTd = document.createElement("td");
  totalTd.dataset.value = String(item.total);
  const totalWrap = document.createElement("div");
  totalWrap.className = "total-cell";
  const totalText = document.createElement("strong");
  totalText.textContent = String(item.total);
  const miniBar = document.createElement("span");
  miniBar.className = "mini-bar";
  miniBar.setAttribute("aria-hidden", "true");
  const inBar = document.createElement("span");
  inBar.className = "mini-in";
  inBar.style.width = `${(item.received / item.total) * 100}%`;
  const outBar = document.createElement("span");
  outBar.className = "mini-out";
  outBar.style.width = `${(item.sent / item.total) * 100}%`;
  miniBar.append(inBar, outBar);
  totalWrap.append(totalText, miniBar);
  totalTd.append(totalWrap);

  const diff = item.sent - item.received;
  const diffTd = document.createElement("td");
  diffTd.dataset.value = String(diff);
  diffTd.textContent = diff > 0 ? `+${diff}` : String(diff);

  const lastTs = item.lastInteractionAt || item.lastObservedAt || 0;
  const timeTd = document.createElement("td");
  timeTd.dataset.value = String(lastTs);
  timeTd.textContent = formatTime(lastTs);

  const detailTd = document.createElement("td");
  const detailBtn = document.createElement("button");
  detailBtn.type = "button";
  detailBtn.className = "btn-secondary btn-detail";
  detailBtn.textContent = `查看 (${item.records.length})`;
  detailBtn.setAttribute("aria-label", `查看与 ${displayName} 的 ${item.records.length} 条互动明细`);
  detailBtn.addEventListener("click", () => openPeerDialog(item));
  detailTd.append(detailBtn);

  tr.append(userTh, catTd, recvTd, sentTd, totalTd, diffTd, timeTd, detailTd);
  return tr;
}

function filteredPeers() {
  const summary = scopedSummary();
  const peers = summary?.peers || [];
  const query = searchQuery.trim().toLowerCase().replace(/^@+/, "");
  return peers.filter((item) => {
    if (activeCategory !== "all" && item.category !== activeCategory) return false;
    if (item.total < minTotal) return false;
    if (query) {
      const nameMatch = (item.name || "").toLowerCase().includes(query);
      const handleMatch = item.peer.includes(query);
      if (!nameMatch && !handleMatch) return false;
    }
    return true;
  });
}

function sortedPeers(list) {
  const factor = sortDirection === "ascending" ? 1 : -1;
  return [...list].sort((a, b) => {
    const va = sortValue(a, sortKey);
    const vb = sortValue(b, sortKey);
    const cmp = sortType === "number" ? va - vb : collator.compare(String(va), String(vb));
    if (cmp !== 0) return factor * cmp;
    return b.total - a.total || a.peer.localeCompare(b.peer);
  });
}

function renderTable() {
  const list = sortedPeers(filteredPeers());
  tbody.replaceChildren(...list.map(createRow));
  emptyState.hidden = list.length > 0;
  if (!list.length) {
    emptyState.textContent = scopedSummary()?.peers?.length
      ? "当前筛选条件下没有匹配的互动用户。"
      : (currentSummary()?.peers?.length
        ? "所选时间范围内暂无互动记录，可切换「时间范围」查看。"
        : "暂无互动记录。打开 X 浏览帖子和原帖评论区，数据会自动累计到这里。");
  }
}

function reorderDomRows(orderedRows) {
  const canMove = typeof tbody.moveBefore === "function";
  for (const row of orderedRows) {
    if (canMove) tbody.moveBefore(row, null);
    else tbody.appendChild(row);
  }
}

function sortByHeaderButton(button) {
  const th = button.closest("th");
  const key = th.dataset.key;
  const type = th.dataset.type || "string";
  const nextDir = sortKey === key
    ? (sortDirection === "ascending" ? "descending" : "ascending")
    : (type === "number" ? "descending" : "ascending");

  sortKey = key;
  sortType = type;
  sortDirection = nextDir;

  for (const header of table.tHead.rows[0].cells) {
    header.removeAttribute("aria-sort");
  }
  th.setAttribute("aria-sort", nextDir);

  const index = th.cellIndex;
  const factor = nextDir === "ascending" ? 1 : -1;
  const rows = [...tbody.rows].sort((a, b) => {
    const va = a.cells[index].dataset.value ?? a.cells[index].textContent.trim();
    const vb = b.cells[index].dataset.value ?? b.cells[index].textContent.trim();
    return factor * (type === "number" ? Number(va) - Number(vb) : collator.compare(va, vb));
  });

  if (typeof table.startViewTransition === "function") {
    table.startViewTransition(() => reorderDomRows(rows));
  } else {
    reorderDomRows(rows);
  }

  const label = button.querySelector("span")?.textContent.trim() || key;
  sortStatus.textContent = `已按「${label}」${nextDir === "ascending" ? "升序" : "降序"}排列，共 ${rows.length} 位用户`;
}

table.addEventListener("command", (event) => {
  if (event.command === "--sort" && event.source) sortByHeaderButton(event.source);
});

if (!("commandForElement" in HTMLButtonElement.prototype)) {
  for (const button of table.tHead.querySelectorAll('button[command="--sort"]')) {
    button.addEventListener("click", () => sortByHeaderButton(button));
  }
}

function openPeerDialog(item) {
  const account = state.activeAccount;
  const displayName = displayNameOf(item);
  const titleEl = $("dialog-title");
  titleEl.replaceChildren();
  const profileLink = document.createElement("a");
  profileLink.className = "dialog-user";
  profileLink.href = `https://x.com/${encodeURIComponent(item.peer)}`;
  profileLink.target = "_blank";
  profileLink.rel = "noopener noreferrer";
  const labelSpan = document.createElement("span");
  labelSpan.textContent = `${displayName} · 互动明细`;
  profileLink.append(createAvatar(item.name, item.peer, item.avatar), labelSpan);
  titleEl.append(profileLink);
  $("dialog-subtitle").textContent = `${CATEGORY_LABELS[item.category]} · 对方回我 ${item.received} 次 · 我回对方 ${item.sent} 次（点击头像/昵称可打开主页）`;
  const list = $("dialog-records");
  list.replaceChildren();

  for (const rec of item.records) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    const dirBadge = document.createElement("span");
    dirBadge.className = `badge ${rec.direction === "sent" ? "badge-outbound" : "badge-inbound"}`;
    dirBadge.textContent = rec.direction === "sent" ? "我回对方" : "对方回我";

    const timeNote = document.createElement("span");
    timeNote.className = "subtitle";
    timeNote.style.marginInlineStart = "8px";
    timeNote.textContent = formatTime(rec.createdAt || rec.observedAt);
    info.append(dirBadge, timeNote);

    const links = document.createElement("div");
    links.className = "record-links";

    const replyAuthor = rec.direction === "sent" ? account : item.peer;
    const rootAuthor = rec.direction === "sent" ? item.peer : account;

    const replyLink = document.createElement("a");
    replyLink.href = `https://x.com/${encodeURIComponent(replyAuthor)}/status/${encodeURIComponent(rec.id)}`;
    replyLink.target = "_blank";
    replyLink.rel = "noopener noreferrer";
    replyLink.textContent = "查看回复";

    const rootLink = document.createElement("a");
    rootLink.href = `https://x.com/${encodeURIComponent(rootAuthor)}/status/${encodeURIComponent(rec.parentId)}`;
    rootLink.target = "_blank";
    rootLink.rel = "noopener noreferrer";
    rootLink.textContent = "查看原帖";

    links.append(replyLink, rootLink);
    li.append(info, links);
    list.append(li);
  }
  peerDialog.showModal();
}

$("close-dialog").addEventListener("click", () => peerDialog.close());
peerDialog.addEventListener("click", (event) => {
  if (event.target === peerDialog) peerDialog.close();
});

function selectTab(targetTab) {
  activeCategory = targetTab.dataset.category;
  for (const tab of tabs) {
    const selected = tab === targetTab;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  $("peers-panel").setAttribute("aria-labelledby", targetTab.id);
  renderTable();
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (event) => {
    let nextIndex = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    tabs[nextIndex].focus();
    selectTab(tabs[nextIndex]);
  });
}

accountSelect.addEventListener("change", () => {
  state.activeAccount = accountSelect.value || null;
  renderKpis();
  renderTable();
});

searchInput.addEventListener("input", () => {
  searchQuery = searchInput.value;
  renderTable();
});

dateRangeSelect.addEventListener("change", () => {
  datePreset = dateRangeSelect.value || "all";
  const isCustom = datePreset === "custom";
  customDateFields.hidden = !isCustom;
  if (isCustom && !dateStartInput.value && !dateEndInput.value) {
    const today = toLocalDateInputValue(new Date());
    dateStartInput.value = today;
    dateEndInput.value = today;
    customDateStart = today;
    customDateEnd = today;
  }
  renderKpis();
  renderTable();
});

dateStartInput.addEventListener("change", () => {
  customDateStart = dateStartInput.value;
  renderKpis();
  renderTable();
});

dateEndInput.addEventListener("change", () => {
  customDateEnd = dateEndInput.value;
  renderKpis();
  renderTable();
});

minCountSelect.addEventListener("change", () => {
  minTotal = Number(minCountSelect.value) || 1;
  renderTable();
});

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("export-csv").addEventListener("click", () => {
  const summary = scopedSummary();
  if (!summary?.peers?.length) {
    syncFeedback.textContent = "当前时间范围内暂无可导出的互动记录。";
    return;
  }
  const { key: rangeKey } = dateRangeBounds();
  const rows = [
    ["account", "name", "profile_url", "category", "received_from_peer", "sent_to_peer", "total", "diff_sent_minus_received", "last_interaction"],
    ...sortedPeers(filteredPeers()).map((item) => {
      const lastTs = item.lastInteractionAt || item.lastObservedAt;
      return [
        state.profiles?.[summary.account]?.name || summary.account,
        displayNameOf(item),
        `https://x.com/${item.peer}`,
        CATEGORY_LABELS[item.category],
        item.received,
        item.sent,
        item.total,
        item.sent - item.received,
        lastTs ? new Date(lastTs).toISOString() : "",
      ];
    }),
  ];
  const csv = "\uFEFF" + rows.map((cols) => cols.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  downloadTextFile(`x-interactions-${summary.account}-${rangeKey}.csv`, csv, "text/csv;charset=utf-8");
  syncFeedback.textContent = "已导出当前筛选视图的 CSV 文件。";
});

$("export-json").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "dashboard:export-json" });
  if (!res?.ok) {
    syncFeedback.textContent = "导出备份失败。";
    return;
  }
  const json = JSON.stringify({
    exportedAt: new Date().toISOString(),
    version: 2,
    ledgers: res.ledgers,
    profiles: res.profiles || {},
  }, null, 2);
  downloadTextFile("x-reply-interactions-backup.json", json, "application/json;charset=utf-8");
  syncFeedback.textContent = "已导出全账号 JSON 备份。";
});

$("import-json").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const ledgers = parsed?.ledgers && typeof parsed.ledgers === "object" ? parsed.ledgers : parsed;
    const profiles = parsed?.profiles && typeof parsed.profiles === "object" ? parsed.profiles : null;
    const res = await chrome.runtime.sendMessage({ type: "dashboard:import-json", ledgers, profiles });
    if (res) applyPayload(res);
    syncFeedback.textContent = `导入完成，共新增合并 ${res?.imported || 0} 条记录。`;
  } catch {
    syncFeedback.textContent = "无法解析该 JSON 文件，请确认是本扩展导出的备份格式。";
  }
});

$("copy-own-id").addEventListener("click", async () => {
  if (!state.ownId) return;
  try {
    await navigator.clipboard.writeText(state.ownId);
    syncFeedback.textContent = "已复制本扩展 ID，可粘贴到外部关联扩展中。";
  } catch {
    syncFeedback.textContent = `本扩展 ID：${state.ownId}`;
  }
});

async function runSync() {
  syncNowTop.disabled = true;
  syncNowPanel.disabled = true;
  syncFeedback.textContent = "正在与关联扩展双向同步…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "dashboard:sync-now" });
    if (res?.summaries) applyPayload(res);
    if (res?.syncResult?.ok) {
      syncFeedback.textContent = `同步成功：从关联扩展导入 ${res.syncResult.imported} 条，向关联扩展回传 ${res.syncResult.exported} 条。`;
    } else {
      syncFeedback.textContent = res?.syncResult?.error || res?.error || "同步失败，请检查关联扩展是否开启。";
    }
  } finally {
    syncNowTop.disabled = false;
    syncNowPanel.disabled = false;
  }
}

syncNowTop.addEventListener("click", runSync);
syncNowPanel.addEventListener("click", runSync);

partnerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const partnerId = partnerIdInput.value.trim().toLowerCase();
  if (!/^[a-p]{32}$/.test(partnerId)) {
    syncFeedback.textContent = "请输入有效的 32 位 Chrome 扩展 ID（由小写字母 a-p 组成）。";
    partnerIdInput.focus();
    return;
  }
  const btn = $("connect-partner");
  btn.disabled = true;
  syncFeedback.textContent = "正在请求关联…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "dashboard:set-partner", partnerId });
    if (res) applyPayload(res);
    if (!res?.ok) {
      syncFeedback.textContent = res?.error || "关联失败。";
      return;
    }
    partnerIdInput.value = "";
    if (res.syncResult?.ok) {
      syncFeedback.textContent = `已成功关联并双向同步：导入 ${res.syncResult.imported} 条，回传 ${res.syncResult.exported} 条。`;
    } else {
      syncFeedback.textContent = "已保存关联。";
    }
  } finally {
    btn.disabled = false;
  }
});

$("unlink-partner").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "dashboard:unlink-partner" });
  if (res) applyPayload(res);
  syncFeedback.textContent = "已断开与外部扩展的关联。";
});

function applyPayload(payload) {
  const prevAccount = state.activeAccount;
  state = {
    ownId: payload.ownId || state.ownId,
    accounts: payload.accounts || [],
    activeAccount: prevAccount && payload.summaries?.[prevAccount]
      ? prevAccount
      : (payload.activeAccount || payload.accounts?.[0] || null),
    summaries: payload.summaries || {},
    profiles: payload.profiles || {},
    linkedPartner: payload.linkedPartner || null,
    lastPartnerSyncAt: payload.lastPartnerSyncAt || null,
  };
  renderAccounts();
  renderKpis();
  renderCompanion();
  renderTable();
}

async function init() {
  const payload = await chrome.runtime.sendMessage({ type: "dashboard:get-data", sync: true });
  if (payload) {
    applyPayload(payload);
    if (payload.syncResult?.ok && (payload.syncResult.imported > 0 || payload.syncResult.exported > 0)) {
      syncFeedback.textContent = `已自动与关联扩展同步（导入 ${payload.syncResult.imported} 条，回传 ${payload.syncResult.exported} 条）。`;
    }
  }
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  const relevant = Object.keys(changes).some((key) =>
    key.startsWith("reply-interactions:top-level:")
    || key === "peer-profiles"
    || key === "linkedPartner"
    || key === "lastPartnerSyncAt"
    || key === "lastActiveAccount"
  );
  if (!relevant) return;
  try {
    const payload = await chrome.runtime.sendMessage({ type: "dashboard:get-data", sync: false });
    if (payload) applyPayload(payload);
  } catch {
    // Ignore transient reload errors.
  }
});

init().catch(() => {
  syncFeedback.textContent = "无法读取本地互动数据，请刷新页面重试。";
});
