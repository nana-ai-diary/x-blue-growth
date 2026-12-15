export const MAX_DAILY_REPLIES = 1000;
export const PACE_SETTINGS_VERSION = 2;

export function validDailyTarget(daily) {
  return Number.isInteger(daily) && daily >= 1 && daily <= MAX_DAILY_REPLIES;
}

export function effectiveDailyTarget(saved) {
  return saved?.version === PACE_SETTINGS_VERSION && validDailyTarget(saved.daily) ? saved.daily : MAX_DAILY_REPLIES;
}

function dateKey() {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join("-");
}

export async function updateReplyCount(action = {}) {
  const { replyStats, paceSettings } = await chrome.storage.local.get(["replyStats", "paceSettings"]);
  const date = dateKey();
  const stats = replyStats?.date === date
    ? { date, today: replyStats.today, seen: replyStats.seen }
    : { date, today: 0, seen: [] };

  if (action.id && !stats.seen.includes(action.id)) {
    stats.seen.push(action.id);
    stats.today++;
  } else if (action.delta === 1 || action.delta === -1) {
    stats.today = Math.max(0, stats.today + action.delta);
  }

  if (JSON.stringify(stats) !== JSON.stringify(replyStats)) {
    await chrome.storage.local.set({ replyStats: stats });
  }
  return { daily: effectiveDailyTarget(paceSettings), today: stats.today };
}
