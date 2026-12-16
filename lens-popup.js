export function initLensPopup() {
  const T0 = performance.now();
  const KEY = "fl_settings";
  const HIST_KEY = "fl_hist";
  const DOM_KEY = "fl_dom";
  const P = window.FollowerLensParse;
  if (!P) return;

  const $ = (id) => document.getElementById(id);
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

  let settings = null;
  let refreshing = 0;
  const perf = { settings: 0, insight: 0 };

  const merge = (s) => P.mergeSettings(s);
  const save = async () => {
    await chrome.storage.local.set({ [KEY]: settings, counterEnabled: settings.enabled !== false });
  };

  function paintToggles() {
    if (!settings) return;
    document.querySelectorAll('input[type="checkbox"][data-key]').forEach((el) => {
      el.checked = !!settings[el.dataset.key];
    });
    document.querySelectorAll('input[type="radio"][data-key]').forEach((el) => {
      el.checked = String(settings[el.dataset.key]) === el.value;
    });
    document.querySelectorAll("input[data-tag]").forEach((el) => {
      el.checked = !!settings.tags?.[el.dataset.tag];
    });

    const ta = $("customDomains");
    if (ta && document.activeElement !== ta) ta.value = settings.customDomains || "";
    const fl = $("fansLines");
    if (fl && document.activeElement !== fl) fl.value = settings.fansLines || "";
    const nl = $("notifyLine");
    if (nl && document.activeElement !== nl) nl.value = String(settings.notifyLine || 10000);
    const rm = $("radarMinFollowers");
    if (rm && document.activeElement !== rm) rm.value = String(settings.radarMinFollowers || 0);

    const want = String(settings.radarDomains || "").split(",").filter(Boolean);
    document.querySelectorAll("input[data-radar-domain]").forEach((el) => {
      el.checked = want.includes(el.dataset.radarDomain);
    });

    const enabled = settings.enabled !== false;
    $("app-main")?.classList.toggle("is-paused", !enabled);
    const pausedBanner = $("paused-banner");
    if (pausedBanner) pausedBanner.hidden = enabled;
  }

  function buildRadarChips() {
    const box = $("radarDomains");
    if (!box) return;
    const list = [...P.parseCustomDomains(settings ? settings.customDomains : ""), ...P.DOMAINS];
    box.replaceChildren();
    for (const d of list) {
      const label = document.createElement("label");
      label.className = "chip";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.radarDomain = d.key;
      const span = document.createElement("span");
      span.textContent = d.name;
      label.append(input, span);
      box.append(label);
    }
  }

  const REWARD_URL = "https://x.com/i/jf/creators/original_content_rewards";
  const ANALYTICS_URL = "https://x.com/i/account_analytics";
  const fmtK = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K" : String(Math.round(n)));
  const fmtDays = (d) => (d <= 0 ? "已达到" : d > 365 ? "超过一年" : d <= 1 ? "约 1 天" : `约 ${d} 天`);
  const dateAfter = (d) => { const t = new Date(Date.now() + d * 86400e3); return `${t.getMonth() + 1}月${t.getDate()}日`; };
  const md = (s) => { const x = String(s || ""); return x ? `${Number(x.slice(5, 7))}/${Number(x.slice(8))}` : "—"; };
  const money = (n) => "$" + Number(n).toFixed(2);
  const usd = (v) => "$" + (v >= 100 ? Math.round(v).toLocaleString() : v >= 10 ? v.toFixed(0) : v.toFixed(2));
  const when = (ms) => {
    if (!ms) return "";
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    const today = new Date();
    const y = new Date(Date.now() - 86400e3);
    return (d.toDateString() === today.toDateString() ? "今天" : d.toDateString() === y.toDateString() ? "昨天" : `${d.getMonth() + 1}月${d.getDate()}日`) + " " + hh;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

  const ICON = {
    refresh: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
    open: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/></svg>',
    chev: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  };

  const cardHead = (title, sub, at, extra) => `<div class="card-h"><div><b>${title}</b><small>${sub}</small></div>
<div class="card-act"><span class="muted">${when(at)}</span><button type="button" class="ic" data-act="refresh" title="去 X 刷新最新数据">${ICON.refresh}</button>${extra || `<a class="ic" href="${REWARD_URL}" target="_blank" rel="noreferrer" title="打开 X 原创内容奖励页">${ICON.open}</a>`}</div></div>`;

  function buildDailyDetailBlock(rows, joined) {
    const latest = rows.slice().reverse().find((x) => x.total !== null);
    if (!latest) return "";
    const third = joined
      ? ["蓝 V 占比", latest.total ? Math.round((latest.verified / latest.total) * 100) + "%" : "—"]
      : ["计入奖励", latest.counted === null ? "—" : (latest.counted >= 0 ? "+" : "") + fmtK(latest.counted)];
    const kpi = `<div class="kpi"><div><small>${md(latest.day)} 总曝光</small><b>${fmtK(latest.total)}</b></div><div><small>蓝 V 曝光</small><b>${fmtK(latest.verified)}</b></div><div><small>${third[0]}</small><b>${third[1]}</b></div></div>`;
    const open = lsGet("fl_daily_open") === "1";
    const f = (n) => (n === null ? "—" : fmtK(n));
    const body = rows.slice().reverse().map((x) => {
      const pct = x.total ? Math.round((x.verified / x.total) * 100) + "%" : "";
      return `<tr><td>${md(x.day)}</td><td>${f(x.total)}</td><td>${f(x.verified)}<em>${pct}</em></td>${joined ? "" : `<td>${x.counted === null ? "—" : (x.counted >= 0 ? "+" : "") + fmtK(x.counted)}</td>`}</tr>`;
    }).join("");
    const note = joined
      ? ""
      : `<p class="fine">「计入奖励」是相邻两天累计数的差（净变化，含到期移出），不是当天新增。达标后 X 不再给累计数，这一列不再有新数字。</p>`;
    return `${kpi}<button type="button" class="more${open ? " open" : ""}" data-act="daily"><span>近 7 天每日明细</span>${ICON.chev}</button>
<div class="detail${open ? " on" : ""}"><table class="dtab"><thead><tr><th>日期</th><th>整体</th><th>蓝 V</th>${joined ? "" : "<th>计入</th>"}</tr></thead><tbody>${body}</tbody></table>${note}</div>`;
  }

  function rewardCard(c) {
    const { r, now, hiddenSet } = c;
    const rw = P.rewardSummary(r.fl_reward, now);
    const rows = P.rewardDaily(r.fl_reward, r.fl_daily, now);
    const hasDaily = rows.some((x) => x.total !== null);
    const head = cardHead(
      "原创内容奖励",
      rw?.phase === "joined" ? "发放周期和付款记录" : "曝光进度和每日变化",
      Math.max((rw && Math.max(rw.stateAt || 0, rw.at || 0)) || 0, (r.fl_daily && r.fl_daily.at) || 0),
    );
    let body = "";
    if (!rw) {
      body = `<div class="empty">还没有数据。点右上角刷新，或打开一次 X 的「原创内容奖励」页即可自动记录。</div>`;
    } else if (rw.phase === "joined") {
      const ps = P.payoutSummary(r.fl_reward, r.fl_daily, now);
      const prog = ps && ps.dayIdx ? (ps.dayIdx / ps.period) * 100 : 0;
      const pays = ps && ps.payments.length
        ? `<table class="dtab"><thead><tr><th>发放日期</th><th>金额</th></tr></thead><tbody>${ps.payments.map((p) => `<tr><td>${md(p.d)}</td><td>${money(p.a)}</td></tr>`).join("")}</tbody></table>`
        : `<p class="fine">还没有发放记录。</p>`;
      const over = ps && ps.overdue ? `<p class="eta mute">已经到发放日，等待 X 更新下期日期。</p>` : "";
      body = `<div class="status ok slim"><div class="status-h">${ICON.check}<b>原创内容奖励已启用</b></div></div>
<div class="kpi"><div><small>累计发放</small><b>${ps && ps.total !== null ? money(ps.total) : "—"}</b></div><div><small>下次发放</small><b>${ps ? md(ps.next) : "—"}</b></div><div><small>还有</small><b>${ps && ps.daysLeft !== null ? ps.daysLeft + " 天" : "—"}</b></div></div>
${ps && ps.dayIdx ? `<div class="prog sp"><span class="sub2">本期第 <b>${ps.dayIdx}</b> / ${ps.period} 天</span><span class="sub2">蓝 V 曝光 <b>${fmtK(ps.sumV)}</b></span></div><div class="pbar"><i style="width:${prog}%"></i></div>` : ""}
${over}${pays}`;
    } else if (rw.phase === "pending") {
      body = `<div class="status ok"><div class="status-h">${ICON.check}<b>已达标，审核中</b></div><p>过去 90 天已验证曝光已满门槛，X 正在审核中。</p><a class="btn" href="${REWARD_URL}" target="_blank" rel="noreferrer">查看审核状态</a></div>`;
    } else if (rw.phase === "eligible") {
      body = `<div class="status ok"><div class="status-h">${ICON.check}<b>已达标，可申请加入</b></div><p>去 X 奖励页点“下一步”提交申请。</p><a class="btn" href="${REWARD_URL}" target="_blank" rel="noreferrer">去申请加入</a></div>`;
    } else {
      let eta;
      if (rw.reached) eta = "累计已达到门槛（滚动 90 天）。";
      else if (rw.etaDays !== null) eta = `按近 ${rw.n} 天平均净增 +${fmtK(rw.avg)}/天，${fmtDays(rw.etaDays)}后（${dateAfter(rw.etaDays)}）达标。这是估算，旧曝光会不断滚出 90 天窗口。`;
      else if (rw.n >= 3) eta = "近几天净增为 0 或负数，按当前趋势暂未能追上。";
      else eta = `明天起每天自动累计对比；若已有前几天历史记录，可点下方补录导入。`;
      const hasCountedBars = rw.bars.some((b) => b.diff !== null);
      const useBlueFallback = !hasCountedBars && rows.some((x) => x.verified !== null);
      let chartHtml = "";
      if (useBlueFallback) {
        const vMax = Math.max(1, ...rows.map((x) => x.verified || 0));
        const bars = rows.map((x) => `<div class="bar${x.verified === null ? " na" : " soft"}" style="height:${x.verified === null ? 10 : Math.max(8, Math.round(((x.verified || 0) / vMax) * 100))}%" title="${x.day} 蓝 V 曝光：${x.verified === null ? "无记录" : fmtK(x.verified)}"></div>`).join("");
        const lbs = rows.map((x) => `<span>${md(x.day)}</span>`).join("");
        chartHtml = `<div class="chart-wrap"><div class="chart-h"><span>近 7 天蓝 V 曝光（明天起自动切换为每日净增）</span><button type="button" class="link-btn" data-act="open-import">导入历史 ›</button></div><div class="bars">${bars}</div><div class="lbs">${lbs}</div></div>`;
      } else {
        const max = Math.max(1, ...rw.bars.map((b) => Math.abs(b.diff || 0)));
        const bars = rw.bars.map((b) => `<div class="bar${b.diff === null ? " na" : b.diff < 0 ? " neg" : ""}" style="height:${b.diff === null ? 10 : Math.max(8, Math.round((Math.abs(b.diff) / max) * 100))}%" title="${b.day}: ${b.diff === null ? "无记录" : (b.diff >= 0 ? "+" : "") + fmtK(b.diff)}"></div>`).join("");
        const lbs = rw.bars.map((b) => `<span>${md(b.day)}</span>`).join("");
        const importAction = rw.n < 3 ? `<button type="button" class="link-btn" data-act="open-import">导入历史 ›</button>` : "";
        chartHtml = `<div class="chart-wrap"><div class="chart-h"><span>近 7 天每日计入奖励</span>${importAction}</div><div class="bars">${bars}</div><div class="lbs">${lbs}</div></div>`;
      }
      const dailyBlock = hasDaily && !hiddenSet.has("daily") ? buildDailyDetailBlock(rows, false) : "";
      body = `<div class="prog"><div class="big">${fmtK(rw.v)}<small>/ ${fmtK(rw.target)}</small></div><span class="pill">${rw.pct.toFixed(1)}%</span></div>
<div class="pbar"><i style="width:${rw.pct}%"></i></div>
<div class="sub"><span>每天北京时间 10:30 后更新</span><span>${rw.reached ? "已达标" : "还差 " + fmtK(rw.remain)}</span></div>
<p class="eta">${eta}</p>
${chartHtml}
${dailyBlock}`;
    }
    return `<div class="card">${head}${body}</div>`;
  }

  function incomeCard(c) {
    const { r, now } = c;
    const rw = P.rewardSummary(r.fl_reward, now);
    if (!rw || rw.phase !== "joined") return "";
    const fc = P.incomeForecast(r.fl_reward, r.fl_daily, now);
    const cls = fc && fc.confidence ? (fc.confidence === "低" ? "lo" : fc.confidence === "中" ? "mid" : "hi") : "";
    const head = `<div class="card-h"><div><b>本期收益预估</b><small>按本期蓝 V 曝光和发放记录推算</small></div><div class="card-act">${fc?.confidence ? `<span class="conf c-${cls}">把握:${fc.confidence}</span>` : ""}<button type="button" class="ic" data-act="refresh" title="刷新数据">${ICON.refresh}</button></div></div>`;
    if (!fc || fc.mode === "none") return `<div class="card">${head}<div class="empty">本期尚无每日曝光数据，打开一次「账号分析」页或点刷新即可估算。</div></div>`;
    const verdict = fc.verdict === "likely" ? `<p class="eta">✓ 照此速度大概率可过 ${usd(fc.min)} 最低发放额。</p>`
      : fc.verdict === "unlikely" ? `<p class="eta warn">⚠ 照此速度整期预计不足 ${usd(fc.min)}。</p>`
      : `<p class="eta mute">能否过 ${usd(fc.min)} 尚在区间内（${usd(fc.full.low)} – ${usd(fc.full.high)}）。</p>`;
    const cover = Math.min(100, fc.coverage * 100);
    const revs = P.forecastReview(r.fl_reward?.joined?.payments, r.fl_fc);
    const revHtml = revs && revs.length
      ? `<p class="fine">历史准确度：${revs.map((x) => `${md(x.d)} 估 ${usd(x.mid)} / 实 ${usd(x.actual)}`).join(" · ")}</p>`
      : "";
    return `<div class="card">${head}<div class="prog"><div class="big">≈ ${usd(fc.full.mid)}<small> 整期 · ${usd(fc.full.low)}–${usd(fc.full.high)}</small></div></div>
<div class="sub"><span>已过 ${fc.dayIdx} / ${fc.period} 天 · 至今约 ${usd(fc.soFar.mid)}</span><span>预计蓝 V ${fmtK(fc.vFull)}</span></div>
<div class="pbar"><i style="width:${cover}%"></i></div>${verdict}${revHtml}</div>`;
  }

  function dailyCard(c) {
    const { r, now, hiddenSet } = c;
    const rw = P.rewardSummary(r.fl_reward, now);
    const joined = !!(rw && rw.phase === "joined");
    const rows = P.rewardDaily(r.fl_reward, r.fl_daily, now);
    const has = rows.some((x) => x.total !== null);
    if (rw && rw.phase === "progress" && !hiddenSet.has("reward") && has) return "";
    const head = cardHead("每日曝光", "整体与蓝 V 曝光", (r.fl_daily && r.fl_daily.at) || 0, `<a class="ic" href="${ANALYTICS_URL}" target="_blank" rel="noreferrer" title="打开 X 账号分析">${ICON.open}</a>`);
    if (!has) return `<div class="card">${head}<div class="empty">还没有每日曝光数据，点右上角刷新或打开一次「账号分析」页即可自动记录。</div></div>`;
    return `<div class="card">${head}${buildDailyDetailBlock(rows, joined)}</div>`;
  }

  function replyCard(list, now) {
    if (!list.length) return "";
    const week = list.filter((x) => now - x.at < 7 * 86400e3);
    const withV = (arr) => arr.filter((x) => x.views > 0);
    const avg = (arr) => { const a = withV(arr); return a.length ? Math.round(a.reduce((s, x) => s + x.views, 0) / a.length) : null; };
    const hot = list.filter((x) => x.radar);
    const cold = list.filter((x) => !x.radar);
    const ah = avg(hot);
    const ac = avg(cold);
    const top = withV(list).sort((a, b) => b.views - a.views).slice(0, 3);
    const cmp = ah !== null && ac !== null && ac > 0
      ? `回复 🎯 标过的帖子，平均被看 <b>${fmtK(ah)}</b> 次，其它回复平均 <b>${fmtK(ac)}</b> 次（${(ah / ac).toFixed(1)} 倍）。`
      : "回复被看的次数要等你之后再刷到这些回复（比如打开自己主页的「回复」页）才会更新，攒几天就能对比。";
    return `<div class="card"><div class="card-h"><div><b>回复复盘</b><small>近 14 天你发出的回复</small></div></div>
<div class="kpi"><div><small>近 7 天回复</small><b>${week.length}</b></div><div><small>回复 🎯 帖子</small><b>${hot.length}</b></div><div><small>有浏览数据</small><b>${withV(list).length}</b></div></div>
<p class="eta">${cmp}</p>
${top.length ? `<table class="dtab"><thead><tr><th>回复了谁</th><th>被看</th></tr></thead><tbody>${top.map((x) => `<tr><td>@${esc(x.parentAuthor || "?")}${x.radar ? " 🎯" : ""}</td><td>${fmtK(x.views)}</td></tr>`).join("")}</tbody></table>` : ""}</div>`;
  }

  function followerCard(meta, now) {
    const arr = meta && Array.isArray(meta.meHist) ? meta.meHist : [];
    if (!meta || !meta.me || !arr.length) return "";
    const cur = arr[arr.length - 1][1];
    const fe = P.followerEta(arr, now);
    const head = `<div class="card-h"><div><b>粉丝增长</b><small>@${esc(meta.me)} · 按本地记录估算</small></div></div>`;
    if (!fe) return `<div class="card">${head}<div class="prog"><div class="big">${cur.toLocaleString()}<small> 位粉丝</small></div></div><p class="fine">至少相隔一天记录两次后，自动计算每日增速和下一档达标时间。</p></div>`;
    const prog = fe.next ? Math.min(100, (fe.cur / fe.next) * 100) : 100;
    const etaText = fe.etaDays !== null
      ? `按这个速度，${fmtDays(fe.etaDays)}后（${dateAfter(fe.etaDays)}）到 ${fe.next.toLocaleString()}。这是估算。`
      : "近期增长趋平。";
    return `<div class="card">${head}<div class="prog"><div class="big">${fe.cur.toLocaleString()}<small> 位粉丝</small></div><span class="pill">${fe.perDay >= 0 ? "+" : ""}${fe.perDay.toFixed(1)}/天</span></div>
<div class="pbar"><i style="width:${prog}%"></i></div>
<div class="sub"><span>近 ${Math.max(1, Math.round(fe.spanDays))} 天</span><span>${fe.next ? "下一档 " + fe.next.toLocaleString() : ""}</span></div>
${fe.next ? `<p class="eta">${etaText}</p>` : ""}</div>`;
  }

  const CARDS = [
    { id: "reward", name: "原创内容奖励", render: rewardCard },
    { id: "income", name: "本期收益预估", render: incomeCard },
    { id: "daily", name: "每日曝光", render: dailyCard },
    { id: "replies", name: "回复复盘", render: (c) => replyCard(c.sum.replies || [], c.now) },
    { id: "followers", name: "粉丝增长", render: (c) => followerCard({ me: c.r.fl_me, meHist: c.sum.meHist }, c.now) },
  ];

  function buildCardToggles() {
    const box = $("cardToggles");
    if (!box) return;
    const hidden = String((settings && settings.cardsHidden) || "").split(",");
    box.replaceChildren();
    for (const k of CARDS) {
      const label = document.createElement("label");
      label.className = "chip";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.card = k.id;
      input.checked = !hidden.includes(k.id);
      const span = document.createElement("span");
      span.textContent = k.name;
      label.append(input, span);
      box.append(label);
    }
  }

  function showPerf() {
    const nav = performance.getEntriesByType("navigation")[0];
    const startup = nav ? Math.round(nav.domContentLoadedEventEnd) : 0;
    const el = $("popupPerf");
    const perfObj = { startup, settings: perf.settings, insight: perf.insight, at: Date.now() };
    if (el) el.textContent = `就绪 ${startup}ms · 设置 ${perf.settings}ms · 数据 ${perf.insight}ms`;
    chrome.storage.local.set({ fl_popup_perf: perfObj }).catch(() => {});
  }

  async function renderInsight() {
    const container = $("insight");
    if (!container) return;
    const r = await chrome.storage.local.get(["fl_reward", "fl_daily", "fl_me", "fl_fc"]);
    let sum = null;
    try {
      sum = await chrome.runtime.sendMessage({ type: "db-summary", me: r.fl_me || "" });
    } catch {}
    sum = sum || { n: 0, meHist: [], replies: [] };
    const now = Date.now();
    const hiddenSet = new Set(String((settings && settings.cardsHidden) || "").split(",").filter(Boolean));
    const c = { r, sum, now, hiddenSet };
    const snap = P.snapshotForecast(r.fl_reward, r.fl_daily, r.fl_fc, now);
    if (snap) {
      r.fl_fc = snap;
      await chrome.storage.local.set({ fl_fc: snap });
    }
    let html = CARDS.filter((k) => !hiddenSet.has(k.id)).map((k) => k.render(c)).join("");
    if (refreshing && now - refreshing < 35000) {
      html = `<div class="toast">正在后台打开 X 页面读取最新数据，请稍候…</div>` + html;
    } else if (refreshMsg) {
      html = `<div class="toast">${esc(refreshMsg)}</div>` + html;
    }
    container.innerHTML = html || `<div class="card"><div class="empty">当前数据卡片已全部隐藏，可在「设置」中重新勾选显示。</div></div>`;
    const histEl = $("histCount");
    if (histEl) histEl.textContent = String(sum.n || 0);
    if (!perf.insight) {
      perf.insight = Math.round(performance.now() - T0);
      showPerf();
    }
  }

  let refreshMsg = "";
  $("insight")?.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "open-import") {
      const moreTab = $("tab-more");
      if (moreTab) moreTab.click();
      const det = $("history-import-details");
      if (det) {
        det.open = true;
        det.scrollIntoView({ behavior: "smooth", block: "center" });
        $("rewardImportInput")?.focus();
      }
      return;
    }
    if (b.dataset.act === "daily") {
      const open = lsGet("fl_daily_open") !== "1";
      lsSet("fl_daily_open", open ? "1" : "0");
      renderInsight();
    }
    if (b.dataset.act === "refresh") {
      const res = await chrome.runtime.sendMessage({ type: "fl-refresh" }).catch(() => null);
      if (res?.started) {
        refreshMsg = "";
        refreshing = Date.now();
        renderInsight();
        setTimeout(() => { refreshing = 0; renderInsight(); }, 32000);
      } else {
        refreshing = 0;
        refreshMsg = "正在读取或刚刷新过，请 15 秒后再试。";
        renderInsight();
        setTimeout(() => { refreshMsg = ""; renderInsight(); }, 3000);
      }
    }
  });

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (!settings) return;
    if (el.id === "toggle-interaction-badge") {
      chrome.storage.local.set({ interactionBadgeEnabled: el.checked });
      return;
    }
    if (el.dataset.card) {
      const h = new Set(String(settings.cardsHidden || "").split(",").filter(Boolean));
      if (el.checked) h.delete(el.dataset.card);
      else h.add(el.dataset.card);
      settings.cardsHidden = [...h].join(",");
      save();
      renderInsight();
      return;
    }
    if (el.dataset.radarDomain) {
      const set = new Set(String(settings.radarDomains || "").split(",").filter(Boolean));
      if (el.checked) set.add(el.dataset.radarDomain);
      else set.delete(el.dataset.radarDomain);
      settings.radarDomains = [...set].join(",");
      save();
      return;
    }
    if (el.type === "radio" && el.dataset.key) {
      settings[el.dataset.key] = (el.dataset.key === "maxTags" || el.dataset.key === "radarWindow") ? Number(el.value) : el.value;
    } else if (el.type === "checkbox" && el.dataset.key) {
      settings[el.dataset.key] = el.checked;
    } else if (el.type === "checkbox" && el.dataset.tag) {
      settings.tags[el.dataset.tag] = el.checked;
    } else {
      return;
    }
    paintToggles();
    save();
  });

  const timers = {};
  const debounce = (key, fn, ms = 400) => {
    clearTimeout(timers[key]);
    timers[key] = setTimeout(fn, ms);
  };
  $("fansLines")?.addEventListener("input", (e) => {
    debounce("fansLines", () => { if (settings) { settings.fansLines = e.target.value; save(); } });
  });
  $("notifyLine")?.addEventListener("input", (e) => {
    debounce("notifyLine", () => {
      const m = String(e.target.value).trim().match(/^([\d.]+)\s*(万|w)?$/i);
      const n = m ? Number(m[1]) * (m[2] ? 10000 : 1) : NaN;
      if (settings && n > 0) { settings.notifyLine = Math.round(n); save(); }
    });
  });
  $("radarMinFollowers")?.addEventListener("input", (e) => {
    debounce("radarMinFollowers", () => {
      const m = String(e.target.value).trim().match(/^([\d.]+)\s*(万|w)?$/i);
      const n = m ? Number(m[1]) * (m[2] ? 10000 : 1) : NaN;
      if (settings && n >= 0) { settings.radarMinFollowers = Math.round(n); save(); }
    });
  });
  $("customDomains")?.addEventListener("input", (e) => {
    debounce("customDomains", () => { if (settings) { settings.customDomains = e.target.value; save(); buildRadarChips(); paintToggles(); } });
  });

  $("copyDiag")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const { fl_diag } = await chrome.storage.local.get("fl_diag");
    const txt = (fl_diag || []).length ? JSON.stringify(fl_diag) : "";
    if (!txt) { btn.textContent = "暂无记录"; setTimeout(() => { btn.textContent = "复制诊断"; }, 1500); return; }
    await navigator.clipboard.writeText(txt);
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = "复制诊断"; }, 1500);
  });

  $("copyFlow")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const old = btn.textContent;
    const r = await chrome.storage.local.get(["fl_flowdiag", "fl_reward", "fl_popup_perf"]);
    const txt = (r.fl_flowdiag || []).length || r.fl_reward ? JSON.stringify({ reward: r.fl_reward, popup: r.fl_popup_perf, responses: r.fl_flowdiag }) : "";
    if (!txt) { btn.textContent = "暂无记录"; setTimeout(() => { btn.textContent = old; }, 1500); return; }
    await navigator.clipboard.writeText(txt);
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = old; }, 1500);
  });

  $("copyLensCmd")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const cmd = $("lens-export-cmd")?.textContent?.trim();
    if (!cmd) return;
    await navigator.clipboard.writeText(cmd);
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = "复制提取命令"; }, 1500);
  });

  function normalizeShortDate(s, refYear) {
    const mFull = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (mFull) return `${mFull[1]}-${mFull[2].padStart(2, "0")}-${mFull[3].padStart(2, "0")}`;
    const mShort = /^(\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (mShort) {
      const mo = Number(mShort[1]), da = Number(mShort[2]);
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
        const now = new Date();
        let yr = refYear || now.getUTCFullYear();
        if (mo > now.getUTCMonth() + 2) yr -= 1;
        return `${yr}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
      }
    }
    return null;
  }

  $("importRewardBtn")?.addEventListener("click", async () => {
    const raw = ($("rewardImportInput")?.value || "").trim();
    const statusEl = $("rewardImportStatus");
    if (!raw) {
      if (statusEl) statusEl.textContent = "请先粘贴 JSON 或输入每天净增数字。";
      return;
    }
    try {
      const store = await chrome.storage.local.get(["fl_reward", "fl_daily"]);
      const curReward = store.fl_reward || { days: {}, target: 500000 };
      curReward.days = Object.assign({}, curReward.days || {});
      const curDaily = store.fl_daily || { days: {} };
      curDaily.days = Object.assign({}, curDaily.days || {});

      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw);
        const srcR = parsed.fl_reward || (parsed.days && parsed.v !== undefined ? parsed : null);
        const srcD = parsed.fl_daily;
        let count = 0;
        if (srcR?.days) {
          curReward.days = Object.assign({}, srcR.days, curReward.days);
          if (!(curReward.v > 0) && srcR.v >= 0) curReward.v = srcR.v;
          if (!curReward.at && srcR.at) curReward.at = srcR.at;
          if (!curReward.target && srcR.target) curReward.target = srcR.target;
          count += Object.keys(srcR.days).length;
        }
        if (srcD?.days) {
          curDaily.days = Object.assign({}, srcD.days, curDaily.days);
          if (!curDaily.at && srcD.at) curDaily.at = srcD.at;
        }
        if (!count && !srcD?.days) throw new Error("JSON 中没有识别到奖励或曝光记录。");
        await chrome.storage.local.set({ fl_reward: curReward, fl_daily: curDaily });
        if (statusEl) statusEl.textContent = `导入成功，共合并 ${Object.keys(curReward.days).length} 天奖励记录。`;
      } else {
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const diffs = new Map();
        const totals = new Map();
        for (const line of lines) {
          const m = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2})\s+([+-=]?)\s*([\d,.]+\s*[KkMm万wW]?)$/.exec(line);
          if (!m) continue;
          const day = normalizeShortDate(m[1]);
          const val = P.parseCount(m[3]);
          if (!day || val === null) continue;
          if (m[2] === "=") totals.set(day, val);
          else diffs.set(day, m[2] === "-" ? -val : val);
        }
        for (const [d, v] of totals) curReward.days[d] = { v, at: Date.parse(d + "T12:00:00Z") };
        if (diffs.size) {
          const sortedDays = [...diffs.keys()].sort().reverse();
          const anchorDay = sortedDays[0];
          const hasAnchorOrNewer = Object.keys(curReward.days).some((k) => k >= anchorDay && curReward.days[k]?.v >= 0);
          if (!hasAnchorOrNewer && curReward.v >= 0) {
            curReward.days[anchorDay] = { v: curReward.v, at: curReward.at || Date.now() };
          }
          for (const d of sortedDays) {
            const curEntry = curReward.days[d];
            if (!curEntry || !(curEntry.v >= 0)) continue;
            const prevDay = new Date(Date.parse(d + "T00:00:00Z") - 86400e3).toISOString().slice(0, 10);
            if (!totals.has(prevDay)) {
              const prevV = Math.max(0, curEntry.v - diffs.get(d));
              curReward.days[prevDay] = { v: prevV, at: Date.parse(prevDay + "T12:00:00Z") };
            }
          }
        }
        const totalDays = Object.keys(curReward.days).length;
        if (!totalDays) throw new Error("未识别到有效行，请按「12/14 +34.1K」格式每行一条输入。");
        await chrome.storage.local.set({ fl_reward: curReward });
        if (statusEl) statusEl.textContent = `补录成功，现共有 ${totalDays} 天记录。`;
      }
      if ($("rewardImportInput")) $("rewardImportInput").value = "";
      await renderInsight();
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message || "导入失败，请检查格式。";
    }
  });

  $("clearHist")?.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "db-clear" }).catch(() => {});
    await chrome.storage.local.remove([HIST_KEY, DOM_KEY, "fl_fans", "fl_follows", "fl_flowdiag", "fl_meta"]);
    await chrome.storage.local.set({ fl_cleared: Date.now() });
    await renderInsight();
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local") return;
    if (ch.fl_reward || ch.fl_daily || ch.fl_me) {
      if (refreshing && (ch.fl_reward || ch.fl_daily)) refreshing = 0;
      renderInsight();
    }
    if (ch[KEY]) {
      settings = merge(ch[KEY].newValue);
      paintToggles();
    }
    if (ch.interactionBadgeEnabled && $("toggle-interaction-badge")) {
      $("toggle-interaction-badge").checked = ch.interactionBadgeEnabled.newValue !== false;
    }
    if (ch.counterEnabled && !ch[KEY] && settings) {
      settings.enabled = ch.counterEnabled.newValue !== false;
      paintToggles();
    }
  });

  chrome.storage.local.get({
    [KEY]: null,
    counterEnabled: true,
    interactionBadgeEnabled: true,
  }).then((res) => {
    settings = merge(res[KEY]);
    if (res.counterEnabled === false && !res[KEY]) settings.enabled = false;
    if (res[KEY] && (Number(res[KEY].defaultsVer) || 0) < (P.DEFAULTS.defaultsVer || 2)) {
      chrome.storage.local.set({ [KEY]: settings }).catch(() => {});
    }
    const ib = $("toggle-interaction-badge");
    if (ib) ib.checked = res.interactionBadgeEnabled !== false;
    buildRadarChips();
    buildCardToggles();
    paintToggles();
    perf.settings = Math.round(performance.now() - T0);
    renderInsight();
  });

  return { refreshInsight: renderInsight };
}
