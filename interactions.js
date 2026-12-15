export const HANDLE_PATTERN = /^[a-z0-9_]{1,15}$/;
export const STATUS_PATTERN = /^\d{1,24}$/;
export const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
export const LEDGER_PREFIX = "reply-interactions:top-level:";
export const PROFILES_KEY = "peer-profiles";
const TWITTER_EPOCH = 1288834974657n;
const MIN_SNOWFLAKE_ID = 300000000000000n;

export function snowflakeTimestamp(id) {
  if (typeof id !== "string" || !STATUS_PATTERN.test(id)) return null;
  try {
    const raw = BigInt(id);
    if (raw < MIN_SNOWFLAKE_ID) return null;
    const ms = Number((raw >> 22n) + TWITTER_EPOCH);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

export function recordTimestamp(id, observedAt = null) {
  return snowflakeTimestamp(id) || (Number.isFinite(observedAt) && observedAt > 0 ? Math.trunc(observedAt) : null);
}

export function ledgerKey(account) {
  return `${LEDGER_PREFIX}${account}`;
}

export function normalizeEntry(account, id, entry) {
  if (typeof id !== "string" || !STATUS_PATTERN.test(id) || !Array.isArray(entry)) return null;
  const [peer, direction, parentId, observedAt] = entry;
  if (typeof peer !== "string" || !HANDLE_PATTERN.test(peer) || peer === account) return null;
  if (direction !== "sent" && direction !== "received") return null;
  if (typeof parentId !== "string" || !STATUS_PATTERN.test(parentId) || parentId === id) return null;
  const timestamp = Number.isFinite(observedAt) && observedAt > 0 ? Math.trunc(observedAt) : null;
  return timestamp ? [peer, direction, parentId, timestamp] : [peer, direction, parentId];
}

export function normalizeAvatarUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname.endsWith(".twimg.com")) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
  const avatar = normalizeAvatarUrl(raw.avatar);
  if (!name && !avatar) return null;
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? Math.trunc(raw.updatedAt) : Date.now();
  return { name: name || null, avatar: avatar || null, updatedAt };
}

export function computeCounts(saved) {
  const counts = Object.create(null);
  for (const entry of Object.values(saved || {})) {
    if (!Array.isArray(entry)) continue;
    const [peer, direction] = entry;
    if (!peer || (direction !== "sent" && direction !== "received")) continue;
    const totals = counts[peer] ||= { sent: 0, received: 0 };
    totals[direction]++;
  }
  return counts;
}

export function summarizeAccount(account, saved, profiles = {}) {
  const peerMap = new Map();
  let totalSent = 0;
  let totalReceived = 0;

  for (const [id, rawEntry] of Object.entries(saved || {})) {
    const entry = normalizeEntry(account, id, rawEntry);
    if (!entry) continue;
    const [peer, direction, parentId, observedAt = null] = entry;
    const createdAt = recordTimestamp(id, observedAt);
    let item = peerMap.get(peer);
    if (!item) {
      const profile = profiles?.[peer];
      item = {
        peer,
        name: profile?.name || null,
        avatar: profile?.avatar || null,
        sent: 0,
        received: 0,
        total: 0,
        category: "mutual",
        lastObservedAt: null,
        lastInteractionAt: null,
        records: [],
      };
      peerMap.set(peer, item);
    }
    item[direction]++;
    item.total++;
    if (direction === "sent") totalSent++;
    else totalReceived++;
    if (observedAt && (!item.lastObservedAt || observedAt > item.lastObservedAt)) {
      item.lastObservedAt = observedAt;
    }
    if (createdAt && (!item.lastInteractionAt || createdAt > item.lastInteractionAt)) {
      item.lastInteractionAt = createdAt;
    }
    item.records.push({ id, parentId, direction, observedAt, createdAt });
  }

  let mutualPeers = 0;
  let mutualSent = 0;
  let mutualReceived = 0;
  let outboundPeers = 0;
  let outboundTotal = 0;
  let inboundPeers = 0;
  let inboundTotal = 0;

  const peers = [];
  for (const item of peerMap.values()) {
    if (item.sent > 0 && item.received > 0) {
      item.category = "mutual";
      mutualPeers++;
      mutualSent += item.sent;
      mutualReceived += item.received;
    } else if (item.sent > 0) {
      item.category = "outbound";
      outboundPeers++;
      outboundTotal += item.sent;
    } else {
      item.category = "inbound";
      inboundPeers++;
      inboundTotal += item.received;
    }
    item.records.sort((a, b) => {
      const ta = a.createdAt || a.observedAt || 0;
      const tb = b.createdAt || b.observedAt || 0;
      if (tb !== ta) return tb - ta;
      return b.id.length - a.id.length || b.id.localeCompare(a.id);
    });
    peers.push(item);
  }

  peers.sort((a, b) => b.total - a.total || b.received - a.received || b.sent - a.sent || a.peer.localeCompare(b.peer));

  return {
    account,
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

function mergeProfileMaps(existingMap, incomingMap) {
  const next = { ...(existingMap || {}) };
  let changed = false;
  const addedProfiles = Object.create(null);

  if (!incomingMap || typeof incomingMap !== "object" || Array.isArray(incomingMap)) {
    return { next, changed, addedProfiles };
  }

  for (const [rawHandle, rawProfile] of Object.entries(incomingMap)) {
    const handle = typeof rawHandle === "string" ? rawHandle.trim().toLowerCase() : "";
    if (!HANDLE_PATTERN.test(handle)) continue;
    const normalized = normalizeProfile(rawProfile);
    if (!normalized) continue;

    const cur = next[handle];
    const incomingIsNewer = !cur || normalized.updatedAt >= (cur.updatedAt || 0);
    const merged = incomingIsNewer
      ? {
          name: normalized.name || cur?.name || null,
          avatar: normalized.avatar || cur?.avatar || null,
          updatedAt: normalized.updatedAt,
        }
      : {
          name: cur.name || normalized.name || null,
          avatar: cur.avatar || normalized.avatar || null,
          updatedAt: cur.updatedAt,
        };
    if (!cur || cur.name !== merged.name || cur.avatar !== merged.avatar || cur.updatedAt !== merged.updatedAt) {
      next[handle] = merged;
      addedProfiles[handle] = merged;
      changed = true;
    }
  }
  return { next, changed, addedProfiles };
}

export async function updateInteractions(account, observations, incomingProfiles = null) {
  if (typeof account !== "string" || !HANDLE_PATTERN.test(account)
      || !Array.isArray(observations) || observations.length > 200) {
    return { error: "无法读取回复往来。" };
  }

  const key = ledgerKey(account);
  const stored = await chrome.storage.local.get([key, "lastActiveAccount", PROFILES_KEY]);
  const saved = stored[key] || {};
  const addedEntries = Object.create(null);
  let changed = false;
  const now = Date.now();

  for (const entry of observations) {
    if (typeof entry?.id !== "string" || !STATUS_PATTERN.test(entry.id)) continue;
    const { id, parentId, peer, direction } = entry;
    if (typeof parentId !== "string" || !STATUS_PATTERN.test(parentId) || parentId === id
        || typeof peer !== "string" || !HANDLE_PATTERN.test(peer) || peer === account
        || (direction !== "sent" && direction !== "received") || Object.hasOwn(saved, id)) {
      continue;
    }
    const tuple = [peer, direction, parentId, now];
    saved[id] = tuple;
    addedEntries[id] = tuple;
    changed = true;
  }

  // Only keep profiles for known peers (or the logged-in account itself).
  const allowedHandles = new Set([account]);
  for (const entry of Object.values(saved)) {
    if (Array.isArray(entry) && entry[0]) allowedHandles.add(entry[0]);
  }
  const filteredIncoming = Object.create(null);
  if (incomingProfiles && typeof incomingProfiles === "object") {
    for (const [handle, profile] of Object.entries(incomingProfiles)) {
      const clean = handle.trim().toLowerCase();
      if (allowedHandles.has(clean)) filteredIncoming[clean] = profile;
    }
  }
  const profileMerge = mergeProfileMaps(stored[PROFILES_KEY], filteredIncoming);

  const updates = {};
  if (changed) updates[key] = saved;
  if (profileMerge.changed) updates[PROFILES_KEY] = profileMerge.next;
  if (stored.lastActiveAccount !== account) updates.lastActiveAccount = account;
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);

  return {
    counts: computeCounts(saved),
    changed,
    addedEntries,
    profilesChanged: profileMerge.changed,
    addedProfiles: profileMerge.addedProfiles,
  };
}

export async function exportAllProfiles() {
  const stored = await chrome.storage.local.get(PROFILES_KEY);
  const raw = stored[PROFILES_KEY];
  const clean = Object.create(null);
  if (!raw || typeof raw !== "object") return clean;
  for (const [handle, profile] of Object.entries(raw)) {
    if (!HANDLE_PATTERN.test(handle)) continue;
    const normalized = normalizeProfile(profile);
    if (normalized) clean[handle] = normalized;
  }
  return clean;
}

export async function mergePeerProfiles(incomingProfiles) {
  if (!incomingProfiles || typeof incomingProfiles !== "object" || Array.isArray(incomingProfiles)) {
    return { changed: false };
  }
  const stored = await chrome.storage.local.get(PROFILES_KEY);
  const { next, changed } = mergeProfileMaps(stored[PROFILES_KEY], incomingProfiles);
  if (changed) await chrome.storage.local.set({ [PROFILES_KEY]: next });
  return { changed };
}

export async function exportAllLedgers() {
  const all = await chrome.storage.local.get(null);
  const ledgers = Object.create(null);
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(LEDGER_PREFIX) || !value || typeof value !== "object") continue;
    const account = key.slice(LEDGER_PREFIX.length);
    if (!HANDLE_PATTERN.test(account)) continue;
    const clean = Object.create(null);
    for (const [id, rawEntry] of Object.entries(value)) {
      const normalized = normalizeEntry(account, id, rawEntry);
      if (normalized) clean[id] = normalized;
    }
    if (Object.keys(clean).length) ledgers[account] = clean;
  }
  return ledgers;
}

export async function mergeInteractionLedgers(incomingLedgers) {
  if (!incomingLedgers || typeof incomingLedgers !== "object" || Array.isArray(incomingLedgers)) {
    return { totalAdded: 0, accountsUpdated: [] };
  }

  const keysToFetch = [];
  const validAccounts = [];
  for (const account of Object.keys(incomingLedgers)) {
    if (HANDLE_PATTERN.test(account) && incomingLedgers[account] && typeof incomingLedgers[account] === "object") {
      validAccounts.push(account);
      keysToFetch.push(ledgerKey(account));
    }
  }
  if (!keysToFetch.length) return { totalAdded: 0, accountsUpdated: [] };

  const existing = await chrome.storage.local.get(keysToFetch);
  const updates = Object.create(null);
  let totalAdded = 0;
  const accountsUpdated = [];

  for (const account of validAccounts) {
    const key = ledgerKey(account);
    const saved = { ...(existing[key] || {}) };
    let accountChanged = false;
    for (const [id, rawEntry] of Object.entries(incomingLedgers[account])) {
      const normalized = normalizeEntry(account, id, rawEntry);
      if (!normalized) continue;
      if (!Object.hasOwn(saved, id)) {
        saved[id] = normalized;
        totalAdded++;
        accountChanged = true;
      } else {
        const cur = saved[id];
        if (Array.isArray(cur) && cur.length === 3 && normalized.length === 4
            && cur[0] === normalized[0] && cur[1] === normalized[1] && cur[2] === normalized[2]) {
          saved[id] = normalized;
          accountChanged = true;
        }
      }
    }
    if (accountChanged) {
      updates[key] = saved;
      accountsUpdated.push(account);
    }
  }

  if (Object.keys(updates).length) {
    await chrome.storage.local.set(updates);
  }
  return { totalAdded, accountsUpdated };
}

export async function getAllSummaries() {
  const [ledgers, profiles, meta] = await Promise.all([
    exportAllLedgers(),
    exportAllProfiles(),
    chrome.storage.local.get(["lastActiveAccount"]),
  ]);
  const accounts = Object.keys(ledgers).sort((a, b) => {
    if (a === meta.lastActiveAccount) return -1;
    if (b === meta.lastActiveAccount) return 1;
    return a.localeCompare(b);
  });
  const summaries = Object.create(null);
  for (const account of accounts) {
    summaries[account] = summarizeAccount(account, ledgers[account], profiles);
  }
  return {
    activeAccount: meta.lastActiveAccount && summaries[meta.lastActiveAccount]
      ? meta.lastActiveAccount
      : (accounts[0] || null),
    accounts,
    summaries,
    profiles,
  };
}
