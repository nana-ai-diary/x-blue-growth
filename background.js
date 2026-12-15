import { updateReplyCount } from "./pace.js";
import {
  EXTENSION_ID_PATTERN,
  HANDLE_PATTERN,
  exportAllLedgers,
  exportAllProfiles,
  getAllSummaries,
  ledgerKey,
  mergeInteractionLedgers,
  mergePeerProfiles,
  updateInteractions,
} from "./interactions.js";
import "./lens-parse.js";
import "./lens-store.js";

const P = self.FollowerLensParse;
const LENS_URLS = {
  reward: "https://x.com/i/jf/creators/original_content_rewards?fl_auto=1",
  daily: "https://x.com/i/account_analytics?fl_auto=1",
};
const LENS_WAIT_MS = 30000;
const LENS_MIN_GAP = 30 * 60e3;
const LENS_MAX_TRIES = 4;
const lensTabs = new Map();
const xTabIds = new Set();
let lensRunning = false;
let lensLastManual = 0;

const CONTENT_READ_KEYS = new Set([
  "fl_settings",
  "fl_dom",
  "fl_reward",
  "fl_daily",
  "fl_me",
  "fl_diag",
  "fl_flowdiag",
  "fl_cleared",
  "counterEnabled",
  "interactionBadgeEnabled",
  "lastActiveAccount",
]);
const CONTENT_WRITE_KEYS = new Set([
  "fl_dom",
  "fl_reward",
  "fl_daily",
  "fl_me",
  "fl_diag",
  "fl_flowdiag",
]);

const X_ORIGINS = new Set(["https://x.com", "https://twitter.com"]);
const TRUSTED_PAGE_URLS = new Set([
  chrome.runtime.getURL("popup.html"),
  chrome.runtime.getURL("dashboard.html"),
]);
const ADMIN_DB_TYPES = new Set(["db-summary", "db-clear"]);
const REPLY_ID_PATTERN = /^(?:\d{1,24}|notice-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

const storageReady = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
let storageQueue = Promise.resolve();

function serializeStorage(action) {
  const result = storageQueue.then(() => storageReady).then(action);
  storageQueue = result.catch(() => {});
  return result;
}

function sanitizeLabel(value, fallback = "外部扩展") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().slice(0, 60);
  return trimmed || fallback;
}

async function openOrFocusDashboard() {
  const url = chrome.runtime.getURL("dashboard.html");
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["TAB"],
      documentUrls: [url],
    });
    const existing = contexts.find((ctx) => Number.isInteger(ctx.tabId) && ctx.tabId >= 0);
    if (existing) {
      await chrome.tabs.update(existing.tabId, { active: true });
      if (Number.isInteger(existing.windowId) && existing.windowId >= 0) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      return { opened: true, focused: true };
    }
  }
  await chrome.tabs.create({ url });
  return { opened: true, focused: false };
}

async function sendToPartner(partnerId, payload) {
  if (!EXTENSION_ID_PATTERN.test(partnerId || "") || partnerId === chrome.runtime.id) {
    return { error: "扩展 ID 格式无效。" };
  }
  try {
    return await chrome.runtime.sendMessage(partnerId, payload);
  } catch {
    return { error: "无法连接到目标扩展，请确认对方已安装并启用。" };
  }
}

async function syncWithPartner(partnerId) {
  const pulled = await sendToPartner(partnerId, { type: "xrc:sync-pull" });
  if (!pulled?.ok) {
    return { ok: false, error: pulled?.error || "对方尚未响应。" };
  }

  const mergeResult = await serializeStorage(() => mergeInteractionLedgers(pulled.ledgers || {}));
  if (pulled.profiles) await serializeStorage(() => mergePeerProfiles(pulled.profiles));
  const [localLedgers, localProfiles] = await serializeStorage(() => Promise.all([
    exportAllLedgers(),
    exportAllProfiles(),
  ]));
  const pushed = await sendToPartner(partnerId, {
    type: "xrc:sync-push",
    ledgers: localLedgers,
    profiles: localProfiles,
  });
  const now = Date.now();
  await serializeStorage(() => chrome.storage.local.set({ lastPartnerSyncAt: now }));

  return {
    ok: true,
    imported: mergeResult.totalAdded,
    exported: pushed?.totalAdded || 0,
    syncedAt: now,
  };
}

async function getDashboardPayload() {
  await storageReady;
  const [data, meta] = await Promise.all([
    getAllSummaries(),
    chrome.storage.local.get(["linkedPartner", "lastPartnerSyncAt"]),
  ]);
  return {
    ownId: chrome.runtime.id,
    version: chrome.runtime.getManifest().version,
    linkedPartner: meta.linkedPartner || null,
    lastPartnerSyncAt: meta.lastPartnerSyncAt || null,
    ...data,
  };
}

async function rememberPartner(senderId, name) {
  const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
  const nextName = sanitizeLabel(name, linkedPartner?.name || "外部扩展");
  if (linkedPartner?.id === senderId && linkedPartner.name === nextName) return;
  await serializeStorage(() => chrome.storage.local.set({
    linkedPartner: {
      id: senderId,
      name: nextName,
      linkedAt: linkedPartner?.linkedAt || Date.now(),
    },
  }));
}

async function handleExternalMessage(message, sender) {
  const senderId = sender?.id;
  if (!senderId || !EXTENSION_ID_PATTERN.test(senderId)) return { ok: false, error: "无效来源。" };

  await storageReady;
  const manifest = chrome.runtime.getManifest();

  switch (message?.type) {
    case "xrc:ping": {
      const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
      return { ok: true, app: "x-reply-counter", name: manifest.name, version: manifest.version, paired: linkedPartner?.id === senderId };
    }
    case "xrc:pair-request": {
      await rememberPartner(senderId, message.name);
      return { ok: true, name: manifest.name, paired: true };
    }
    case "xrc:sync-pull": {
      const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
      if (linkedPartner?.id !== senderId && !message.autoLink) {
        return { ok: false, error: "尚未关联此扩展。" };
      }
      if (message.autoLink) await rememberPartner(senderId, message.name);
      const [ledgers, profiles] = await serializeStorage(() => Promise.all([
        exportAllLedgers(),
        exportAllProfiles(),
      ]));
      return { ok: true, ledgers, profiles };
    }
    case "xrc:sync-push": {
      const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
      if (linkedPartner?.id !== senderId && !message.autoLink) {
        return { ok: false, error: "尚未关联此扩展。" };
      }
      if (message.autoLink) await rememberPartner(senderId, message.name);
      const mergeResult = await serializeStorage(() => mergeInteractionLedgers(message.ledgers || {}));
      if (message.profiles) await serializeStorage(() => mergePeerProfiles(message.profiles));
      await serializeStorage(() => chrome.storage.local.set({ lastPartnerSyncAt: Date.now() }));
      const [ledgers, profiles] = await serializeStorage(() => Promise.all([
        exportAllLedgers(),
        exportAllProfiles(),
      ]));
      return { ok: true, totalAdded: mergeResult.totalAdded, ledgers, profiles };
    }
    case "xrc:open-dashboard": {
      await rememberPartner(senderId, message.name);
      if (message.ledgers) {
        await serializeStorage(() => mergeInteractionLedgers(message.ledgers));
      }
      if (message.profiles) {
        await serializeStorage(() => mergePeerProfiles(message.profiles));
      }
      if (message.ledgers || message.profiles) {
        await serializeStorage(() => chrome.storage.local.set({ lastPartnerSyncAt: Date.now() }));
      }
      await openOrFocusDashboard();
      const [ledgers, profiles] = await serializeStorage(() => Promise.all([
        exportAllLedgers(),
        exportAllProfiles(),
      ]));
      return { ok: true, paired: true, ledgers, profiles };
    }
    default:
      return { ok: false, error: "未知消息类型。" };
  }
}

// ----- 后台曝光与画像仓储、定时同步 -----
async function trackOpenLensTab(id, add) {
  if (!chrome.storage?.session || !Number.isInteger(id)) return;
  try {
    const { fl_open_tabs = {} } = await chrome.storage.session.get("fl_open_tabs");
    if (add) fl_open_tabs[id] = Date.now();
    else delete fl_open_tabs[id];
    await chrome.storage.session.set({ fl_open_tabs });
  } catch {}
}

async function pruneStaleLensTabs() {
  if (!chrome.storage?.session) return;
  try {
    const { fl_open_tabs = {} } = await chrome.storage.session.get("fl_open_tabs");
    const now = Date.now();
    let changed = false;
    for (const [idStr, ts] of Object.entries(fl_open_tabs)) {
      const id = Number(idStr);
      if (!lensTabs.has(id) && now - Number(ts || 0) > LENS_WAIT_MS + 5000) {
        chrome.tabs.remove(id).catch(() => {});
        delete fl_open_tabs[idStr];
        changed = true;
      }
    }
    if (changed) await chrome.storage.session.set({ fl_open_tabs });
  } catch {}
}

function finishLensTab(id) {
  const s = lensTabs.get(id);
  if (!s) return;
  clearTimeout(s.timer);
  lensTabs.delete(id);
  trackOpenLensTab(id, false).catch(() => {});
  chrome.tabs.remove(id).catch(() => {});
  s.done();
}

function openAndWaitLens(kind) {
  return new Promise((done) => {
    chrome.tabs.create({ url: LENS_URLS[kind], active: false }).then((tab) => {
      if (!tab) { done(); return; }
      trackOpenLensTab(tab.id, true).catch(() => {});
      lensTabs.set(tab.id, { kind, done, timer: setTimeout(() => finishLensTab(tab.id), LENS_WAIT_MS) });
    }).catch(() => done());
  });
}

async function runLensCapture(need) {
  if (lensRunning) return;
  lensRunning = true;
  try {
    for (const kind of need) if (LENS_URLS[kind]) await openAndWaitLens(kind);
  } finally {
    lensRunning = false;
  }
}

async function tryLensAuto(need) {
  const o = await chrome.storage.local.get(["fl_auto", "fl_settings"]);
  const s = P.mergeSettings(o.fl_settings);
  if (s.rewardAuto !== true || s.rewardCard === false || s.enabled === false) return;
  const day = new Date().toISOString().slice(0, 10);
  const a = o.fl_auto && o.fl_auto.day === day ? o.fl_auto : { day, tries: 0, last: 0 };
  if (lensRunning || a.tries >= LENS_MAX_TRIES || Date.now() - a.last < LENS_MIN_GAP) return;
  a.tries++;
  a.last = Date.now();
  await chrome.storage.local.set({ fl_auto: a });
  await runLensCapture(need.filter((k) => k === "reward" || k === "daily"));
}

async function checkLensDue() {
  const o = await chrome.storage.local.get(["fl_reward", "fl_daily", "fl_fc"]);
  const snap = P.snapshotForecast(o.fl_reward, o.fl_daily, o.fl_fc, Date.now());
  if (snap) await chrome.storage.local.set({ fl_fc: snap });
  const need = P.autoNeed(o.fl_reward, o.fl_daily, Date.now());
  if (need.length) await tryLensAuto(need);
}

async function readContentStorage(keys) {
  await storageReady;
  if (typeof keys === "string") {
    if (!CONTENT_READ_KEYS.has(keys)) return {};
    return chrome.storage.local.get([keys]);
  }
  if (Array.isArray(keys)) {
    const allowed = keys.filter((k) => typeof k === "string" && CONTENT_READ_KEYS.has(k));
    return allowed.length ? chrome.storage.local.get(allowed) : {};
  }
  if (keys && typeof keys === "object") {
    const allowed = {};
    for (const [k, v] of Object.entries(keys)) {
      if (CONTENT_READ_KEYS.has(k)) allowed[k] = v;
    }
    return Object.keys(allowed).length ? chrome.storage.local.get(allowed) : {};
  }
  return {};
}

async function writeContentStorage(items) {
  await storageReady;
  if (!items || typeof items !== "object" || Array.isArray(items)) return { ok: false };
  const allowed = {};
  for (const [k, v] of Object.entries(items)) {
    if (CONTENT_WRITE_KEYS.has(k)) allowed[k] = v;
  }
  if (!Object.keys(allowed).length) return { ok: false };
  await chrome.storage.local.set(allowed);
  return { ok: true };
}

const RELAY_STORAGE_KEYS = new Set([
  "fl_settings",
  "fl_cleared",
  "counterEnabled",
  "interactionBadgeEnabled",
  "fl_me",
  "lastActiveAccount",
]);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const relayed = {};
  let has = false;
  for (const [key, diff] of Object.entries(changes)) {
    if (RELAY_STORAGE_KEYS.has(key)) {
      relayed[key] = diff;
      has = true;
    } else if (key === "fl_dom" && diff.newValue === undefined) {
      relayed.fl_dom = { newValue: undefined };
      has = true;
    }
  }
  if (!has) return;
  chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] }).then((tabs) => {
    const targets = new Set(xTabIds);
    for (const tab of tabs) {
      if (Number.isInteger(tab.id) && tab.id >= 0) targets.add(tab.id);
    }
    for (const tabId of targets) {
      chrome.tabs.sendMessage(tabId, { type: "fl-storage-changed", changes: relayed }).catch(() => {});
      if ("counterEnabled" in relayed) {
        chrome.tabs.sendMessage(tabId, { type: "xrc-storage-changed", changes: { counterEnabled: relayed.counterEnabled } }).catch(() => {});
      }
    }
  }).catch(() => {});
});

async function handleTrustedPageMessage(message) {
  switch (message.type) {
    case "reply-count":
      return serializeStorage(() => updateReplyCount());
    case "adjust-replies":
      return serializeStorage(() => updateReplyCount({ delta: message.delta }));
    case "dashboard:get-data": {
      let syncResult = null;
      if (message.sync) {
        const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
        if (linkedPartner?.id) syncResult = await syncWithPartner(linkedPartner.id);
      }
      const payload = await getDashboardPayload();
      return { ...payload, syncResult };
    }
    case "dashboard:open":
      return openOrFocusDashboard();
    case "dashboard:sync-now": {
      const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
      if (!linkedPartner?.id) {
        const payload = await getDashboardPayload();
        return { ...payload, ok: false, syncResult: { ok: false, error: "尚未检测到关联的扩展。" } };
      }
      const syncResult = await syncWithPartner(linkedPartner.id);
      const payload = await getDashboardPayload();
      return { ...payload, syncResult };
    }
    case "dashboard:set-partner": {
      const partnerId = typeof message.partnerId === "string" ? message.partnerId.trim().toLowerCase() : "";
      if (!EXTENSION_ID_PATTERN.test(partnerId) || partnerId === chrome.runtime.id) {
        return { ok: false, error: "请输入有效的 32 位 Chrome 扩展 ID（不能是本扩展自身）。" };
      }
      const manifest = chrome.runtime.getManifest();
      const pairResponse = await sendToPartner(partnerId, {
        type: "xrc:pair-request",
        name: manifest.name,
        version: manifest.version,
      });
      if (!pairResponse?.ok) {
        return { ok: false, error: pairResponse?.error || "连接目标扩展失败，请检查 ID 是否正确且扩展已启用。" };
      }
      const partnerInfo = {
        id: partnerId,
        name: sanitizeLabel(pairResponse.name, "关联扩展"),
        linkedAt: Date.now(),
      };
      await serializeStorage(() => chrome.storage.local.set({ linkedPartner: partnerInfo }));
      const syncResult = await syncWithPartner(partnerId);
      const payload = await getDashboardPayload();
      return { ...payload, ok: true, syncResult };
    }
    case "dashboard:unlink-partner": {
      await serializeStorage(() => chrome.storage.local.remove(["linkedPartner", "lastPartnerSyncAt"]));
      return getDashboardPayload();
    }
    case "dashboard:import-json": {
      const result = await serializeStorage(() => mergeInteractionLedgers(message.ledgers));
      if (message.profiles) await serializeStorage(() => mergePeerProfiles(message.profiles));
      const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
      if (linkedPartner?.id && (result.totalAdded > 0 || message.profiles)) {
        const [localLedgers, localProfiles] = await serializeStorage(() => Promise.all([
          exportAllLedgers(),
          exportAllProfiles(),
        ]));
        await sendToPartner(linkedPartner.id, {
          type: "xrc:sync-push",
          ledgers: localLedgers,
          profiles: localProfiles,
        });
      }
      const payload = await getDashboardPayload();
      return { ...payload, ok: true, imported: result.totalAdded };
    }
    case "dashboard:export-json": {
      const [ledgers, profiles] = await serializeStorage(() => Promise.all([
        exportAllLedgers(),
        exportAllProfiles(),
      ]));
      return { ok: true, ledgers, profiles };
    }
    case "dashboard:delete-account": {
      if (typeof message.account !== "string" || !HANDLE_PATTERN.test(message.account)) {
        return { ok: false, error: "无效账号名。" };
      }
      await serializeStorage(() => chrome.storage.local.remove(ledgerKey(message.account)));
      return getDashboardPayload();
    }
    default:
      return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  const fromPopup = sender.id === chrome.runtime.id && TRUSTED_PAGE_URLS.has(sender.url);
  const fromX = Boolean(sender.tab && sender.frameId === 0 && X_ORIGINS.has(sender.origin));
  if (fromX && Number.isInteger(sender.tab.id)) {
    xTabIds.add(sender.tab.id);
  }

  if (message.type.startsWith("db-")) {
    if (ADMIN_DB_TYPES.has(message.type) ? !fromPopup : (!fromPopup && !fromX)) return false;
    self.FollowerLensStore.handle(message).then((r) => sendResponse(r), () => sendResponse(null));
    return true;
  }

  if (message.type === "fl-refresh" && fromPopup) {
    if (lensRunning || Date.now() - lensLastManual < 15000) {
      sendResponse({ ok: true, started: false });
      return false;
    }
    lensLastManual = Date.now();
    runLensCapture(["reward", "daily"]).catch(() => {});
    sendResponse({ ok: true, started: true });
    return false;
  }

  if (fromX) {
    if (message.type === "xrc-store-get") {
      storageReady.then(() => chrome.storage.local.get({ counterEnabled: true })).then(sendResponse, () => sendResponse({}));
      return true;
    }
    if (message.type === "fl-store-get") {
      readContentStorage(message.keys).then(sendResponse, () => sendResponse({}));
      return true;
    }
    if (message.type === "fl-store-set") {
      writeContentStorage(message.items).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (message.type === "reply-interactions") {
      (async () => {
        try {
          const result = await serializeStorage(() => updateInteractions(message.account, message.observations, message.profiles));
          const hasAddedEntries = Boolean(result.changed && Object.keys(result.addedEntries || {}).length);
          const hasAddedProfiles = Boolean(result.profilesChanged && Object.keys(result.addedProfiles || {}).length);
          if (hasAddedEntries || hasAddedProfiles) {
            const { linkedPartner } = await chrome.storage.local.get("linkedPartner");
            if (linkedPartner?.id) {
              sendToPartner(linkedPartner.id, {
                type: "xrc:sync-push",
                ledgers: hasAddedEntries ? { [message.account]: result.addedEntries } : undefined,
                profiles: hasAddedProfiles ? result.addedProfiles : undefined,
              }).catch(() => {});
            }
          }
          sendResponse({ counts: result.counts, error: result.error });
        } catch {
          sendResponse({ error: "无法记录互动往来。" });
        }
      })();
      return true;
    }
    if (message.type === "reply-sent") {
      if (typeof message.id !== "string" || !REPLY_ID_PATTERN.test(message.id)) {
        sendResponse({ error: "无法识别回复编号。" });
        return false;
      }
      serializeStorage(() => updateReplyCount({ id: message.id })).then(sendResponse, () => sendResponse({ error: "计数保存失败。" }));
      return true;
    }
    if (message.type === "fl-captured") {
      for (const [id, s] of lensTabs) {
        if (id === sender.tab.id && s.kind === message.kind) setTimeout(() => finishLensTab(id), 800);
      }
      return false;
    }
    if (message.type === "fl-auto" && Array.isArray(message.need) && message.need.length) {
      tryLensAuto(message.need).catch(() => {});
    }
    return false;
  }

  if (!fromPopup) return false;
  (async () => {
    try {
      const response = await handleTrustedPageMessage(message);
      sendResponse(response);
    } catch {
      sendResponse({ error: "读取扩展设置失败，请重试。" });
    }
  })();
  return true;
});

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      const response = await handleExternalMessage(message, sender);
      sendResponse(response);
    } catch {
      sendResponse({ ok: false, error: "跨扩展同步失败。" });
    }
  })();
  return true;
});

if (chrome.alarms) {
  chrome.alarms.get("fl-auto").then((a) => {
    if (!a) chrome.alarms.create("fl-auto", { delayInMinutes: 1, periodInMinutes: 30 });
  }).catch(() => {});
  chrome.alarms.onAlarm.addListener((al) => {
    if (al.name === "fl-auto") checkLensDue().catch(() => {});
  });
}

chrome.runtime.onInstalled.addListener(() => {
  self.FollowerLensStore?.migrate().catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => {
  xTabIds.delete(id);
  trackOpenLensTab(id, false).catch(() => {});
  if (lensTabs.has(id)) finishLensTab(id);
});

pruneStaleLensTabs();
serializeStorage(() => updateReplyCount()).catch(() => {});
