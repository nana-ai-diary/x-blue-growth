import { effectiveDailyTarget, MAX_DAILY_REPLIES, PACE_SETTINGS_VERSION, validDailyTarget } from "./pace.js";
import { initLensPopup } from "./lens-popup.js";

const $ = (id) => document.getElementById(id);
const topTabs = [...document.querySelectorAll('.app-tabs [role="tab"]')];
const panes = [...document.querySelectorAll('.tab-pane')];
const filterTabs = [...document.querySelectorAll('.counter-filter-tabs [role="tab"]')];
const lensPopup = initLensPopup();

function selectTopTab(targetTab) {
  const name = targetTab?.dataset.tab || "data";
  for (const tab of topTabs) {
    const selected = tab === targetTab;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const pane of panes) {
    const active = pane.dataset.pane === name;
    pane.hidden = !active;
    if (active) pane.tabIndex = 0;
    else pane.removeAttribute("tabindex");
  }
  try { localStorage.setItem("xrc_active_tab_v2", name); } catch {}
  if (name === "data") lensPopup?.refreshInsight?.();
}

for (const [index, tab] of topTabs.entries()) {
  tab.addEventListener("click", () => selectTopTab(tab));
  tab.addEventListener("keydown", (event) => {
    let next = null;
    if (event.key === "ArrowRight") next = (index + 1) % topTabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + topTabs.length) % topTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = topTabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    topTabs[next].focus();
    selectTopTab(topTabs[next]);
  });
}

try {
  const savedTabName = localStorage.getItem("xrc_active_tab_v2");
  const savedTab = topTabs.find((t) => t.dataset.tab === savedTabName) || topTabs[0];
  if (savedTab) selectTopTab(savedTab);
} catch {}

// ---------- 每日回复计数与目标 ----------
const dailyTarget = $("daily");
dailyTarget.max = String(MAX_DAILY_REPLIES);
let lastDay = new Date().toDateString();

async function updateCount(message = { type: "reply-count" }) {
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.daily) throw new Error(result?.error || "读取计数失败。");
    $("daily-count").textContent = `${result.today} / ${result.daily}`;
    $("subtract").disabled = result.today === 0;
    $("pace-status").textContent = "";
  } catch (error) {
    $("pace-status").textContent = error.message;
  }
}

$("add").addEventListener("click", () => updateCount({ type: "adjust-replies", delta: 1 }));
$("subtract").addEventListener("click", () => updateCount({ type: "adjust-replies", delta: -1 }));

$("pace-settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  const daily = dailyTarget.valueAsNumber;
  const feedback = $("pace-settings-status");
  if (!validDailyTarget(daily)) {
    feedback.textContent = `请输入 1 到 ${MAX_DAILY_REPLIES} 之间的整数。`;
    return;
  }
  try {
    await chrome.storage.local.set({ paceSettings: { daily, version: PACE_SETTINGS_VERSION } });
    await updateCount();
    feedback.textContent = "每日目标已保存。";
  } catch {
    feedback.textContent = "设置保存失败，请重试。";
  }
});

// ---------- 互动往来统计与 Dashboard ----------
const accountSelect = $("account-select");
const syncNowBtn = $("sync-now");
const linkStatusEl = $("dashboard-link-status");
const peerList = $("peer-list");
const emptyState = $("empty-state");

let state = {
  accounts: [],
  activeAccount: null,
  summaries: {},
  profiles: {},
  linkedPartner: null,
  lastPartnerSyncAt: null,
};
let activeCategory = "mutual";

const AVATAR_COLORS = ["#0284c7", "#0d9488", "#2563eb", "#7c3aed", "#db2777", "#d97706", "#059669"];

function avatarColor(handle) {
  let hash = 0;
  for (let i = 0; i < handle.length; i++) hash = (hash * 31 + handle.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function createAvatarFallback(name, handle) {
  const span = document.createElement("span");
  span.className = "cnt-avatar-fallback";
  span.setAttribute("aria-hidden", "true");
  span.style.background = avatarColor(handle);
  span.textContent = (Array.from((name || handle).trim())[0] || "?").toUpperCase();
  return span;
}

function createAvatar(name, handle, avatarUrl) {
  if (!avatarUrl) return createAvatarFallback(name, handle);
  const img = document.createElement("img");
  img.className = "cnt-avatar";
  img.src = avatarUrl;
  img.alt = "";
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    img.replaceWith(createAvatarFallback(name, handle));
  }, { once: true });
  return img;
}

function renderAccounts() {
  const current = state.activeAccount;
  accountSelect.replaceChildren();
  if (!state.accounts.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "暂无账号数据（请先登录浏览 X）";
    accountSelect.append(option);
    accountSelect.disabled = true;
    return;
  }
  accountSelect.disabled = false;
  for (const account of state.accounts) {
    const summary = state.summaries[account];
    const display = state.profiles?.[account]?.name || account;
    const option = document.createElement("option");
    option.value = account;
    option.textContent = `${display}（${summary?.stats?.totalPeers || 0} 人 / ${summary?.stats?.totalInteractions || 0} 次）`;
    option.selected = account === current;
    accountSelect.append(option);
  }
}

function renderSummary() {
  const active = state.activeAccount;
  const summary = active ? state.summaries[active] : null;
  const s = summary?.stats || {
    totalPeers: 0,
    totalInteractions: 0,
    mutualPeers: 0,
    mutualTotal: 0,
    outboundPeers: 0,
    outboundTotal: 0,
    inboundPeers: 0,
    inboundTotal: 0,
  };
  if (active && summary?.stats) {
    const display = state.profiles?.[active]?.name || active;
    $("interaction-summary").textContent = `${display}：双向 ${s.mutualPeers} · 单向出 ${s.outboundPeers} · 单向入 ${s.inboundPeers}`;
  } else {
    $("interaction-summary").textContent = "浏览 X 帖子和评论区后会自动记录互动统计";
  }

  if (state.linkedPartner?.id) {
    syncNowBtn.hidden = false;
    const syncText = state.lastPartnerSyncAt
      ? `最近同步 ${new Date(state.lastPartnerSyncAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`
      : "已自动关联";
    linkStatusEl.textContent = `已自动连接「${state.linkedPartner.name || state.linkedPartner.id.slice(0, 8)}」· ${syncText}`;
  } else {
    syncNowBtn.hidden = true;
    linkStatusEl.textContent = "";
  }

  $("stat-total-peers").textContent = String(s.totalPeers);
  $("stat-total-count").textContent = `${s.totalInteractions} 次`;
  $("stat-mutual-peers").textContent = String(s.mutualPeers);
  $("stat-mutual-count").textContent = `${s.mutualTotal} 次`;
  $("stat-outbound-peers").textContent = String(s.outboundPeers);
  $("stat-outbound-count").textContent = `${s.outboundTotal} 次`;
  $("stat-inbound-peers").textContent = String(s.inboundPeers);
  $("stat-inbound-count").textContent = `${s.inboundTotal} 次`;
}

function renderPeers() {
  const summary = state.activeAccount ? state.summaries[state.activeAccount] : null;
  const peers = (summary?.peers || []).filter((item) => activeCategory === "all" || item.category === activeCategory);
  peerList.replaceChildren();
  if (!peers.length) {
    emptyState.hidden = false;
    return;
  }
  emptyState.hidden = true;
  for (const item of peers.slice(0, 20)) {
    const li = document.createElement("li");
    const displayName = item.name || item.peer;
    const link = document.createElement("a");
    link.className = "cnt-peer-link";
    link.href = `https://x.com/${encodeURIComponent(item.peer)}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = `前往 ${displayName}（@${item.peer}）的 X 主页`;
    const nameSpan = document.createElement("span");
    nameSpan.className = "cnt-peer-name";
    nameSpan.textContent = displayName;
    link.append(createAvatar(item.name, item.peer, item.avatar), nameSpan);

    const pills = document.createElement("div");
    pills.className = "cnt-pills";

    const inPill = document.createElement("span");
    inPill.className = "cnt-pill cnt-pill-in";
    inPill.textContent = `回我 ${item.received}`;

    const outPill = document.createElement("span");
    outPill.className = "cnt-pill cnt-pill-out";
    outPill.textContent = `我回 ${item.sent}`;

    const totalPill = document.createElement("span");
    totalPill.className = "cnt-pill cnt-pill-total";
    totalPill.textContent = `共 ${item.total}`;

    pills.append(inPill, outPill, totalPill);
    li.append(link, pills);
    peerList.append(li);
  }
}

function renderInteractionAll() {
  renderAccounts();
  renderSummary();
  renderPeers();
}

function selectFilterTab(targetTab) {
  activeCategory = targetTab.dataset.category;
  for (const tab of filterTabs) {
    const selected = tab === targetTab;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  renderPeers();
}

for (const [index, tab] of filterTabs.entries()) {
  tab.addEventListener("click", () => selectFilterTab(tab));
  tab.addEventListener("keydown", (event) => {
    let nextIndex = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % filterTabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + filterTabs.length) % filterTabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = filterTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    filterTabs[nextIndex].focus();
    selectFilterTab(filterTabs[nextIndex]);
  });
}

accountSelect.addEventListener("change", () => {
  state.activeAccount = accountSelect.value || null;
  renderSummary();
  renderPeers();
});

$("open-dashboard").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "dashboard:open" });
  window.close();
});

syncNowBtn.addEventListener("click", async () => {
  syncNowBtn.disabled = true;
  linkStatusEl.textContent = "正在同步关联扩展数据…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "dashboard:sync-now" });
    if (res?.summaries) applyPayload(res);
    if (res?.syncResult?.ok) {
      linkStatusEl.textContent = `同步完成：导入 ${res.syncResult.imported} 条，回传 ${res.syncResult.exported} 条。`;
    } else {
      linkStatusEl.textContent = res?.syncResult?.error || res?.error || "同步失败。";
    }
  } finally {
    syncNowBtn.disabled = false;
  }
});

function applyPayload(payload) {
  const prevAccount = state.activeAccount;
  state = {
    accounts: payload.accounts || [],
    activeAccount: prevAccount && payload.summaries?.[prevAccount]
      ? prevAccount
      : (payload.activeAccount || payload.accounts?.[0] || null),
    summaries: payload.summaries || {},
    profiles: payload.profiles || {},
    linkedPartner: payload.linkedPartner || null,
    lastPartnerSyncAt: payload.lastPartnerSyncAt || null,
  };
  renderInteractionAll();
}

async function loadInteractions(sync = true) {
  const payload = await chrome.runtime.sendMessage({ type: "dashboard:get-data", sync });
  if (payload) applyPayload(payload);
}

async function init() {
  const saved = await chrome.storage.local.get(["paceSettings"]);
  dailyTarget.value = effectiveDailyTarget(saved.paceSettings);
  await Promise.all([
    updateCount(),
    loadInteractions(true).catch(() => {
      linkStatusEl.textContent = "无法读取互动数据，请重试。";
    }),
  ]);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.replyStats || changes.paceSettings) updateCount().catch(() => {});
  const interactionChanged = Object.keys(changes).some((key) =>
    key.startsWith("reply-interactions:top-level:")
    || key === "peer-profiles"
    || key === "linkedPartner"
    || key === "lastPartnerSyncAt"
    || key === "lastActiveAccount"
  );
  if (interactionChanged) loadInteractions(false).catch(() => {});
});

setInterval(() => {
  const today = new Date().toDateString();
  if (today !== lastDay) {
    lastDay = today;
    updateCount().catch(() => {});
  }
}, 1000);

init().catch(() => {
  $("pace-status").textContent = "无法读取扩展设置，请重新打开弹窗。";
});
