(() => {
  const P = window.FollowerLensParse;
  // 节奏系数:只有自动化测试的假页面会在 <html> 上打 data-fl-test-fast 标记,把自动加载、定时保存的等待缩到十分之一;真实的 X 页面没有这个标记
  const PACE = () => (document.documentElement.hasAttribute("data-fl-test-fast") ? 0.1 : 1);
  const SETTINGS_KEY = "fl_settings";
  const HIST_KEY = "fl_hist";
  const DOM_KEY = "fl_dom";
  const FANS_KEY = "fl_fans";
  const FANS_MAX_ROWS = 20000, FANS_MAX_OWNERS = 3;
  const FOLLOWS_KEY = "fl_follows";
  const FOLLOWS_MAX_ROWS = 10000, FOLLOWS_MAX_OWNERS = 3;
  const HIST_MAX_USERS = 3000;
  const HIST_MAX_POINTS = 24;
  const HIST_MIN_GAP = 6 * 3600e3;

  const OWNER_ID = (() => { try { return chrome?.runtime?.id || "fl"; } catch { return "fl"; } })();
  const ownNode = (el) => { if (el && el.dataset) el.dataset.flOwner = OWNER_ID; return el; };
  const isMine = (el) => !!(el && el.dataset && el.dataset.flOwner === OWNER_ID);
  const isOther = (el) => !!(el && el.dataset && el.dataset.flOwner && el.dataset.flOwner !== OWNER_ID);
  const hasOtherLens = () => [...document.querySelectorAll("[data-fl-owner]")].some((n) => n.dataset.flOwner !== OWNER_ID);

  let lensStopped = false;
  let perfTimer = 0;
  let rewardTimer = 0;
  let autoFetchTimer = 0;
  let saveTimer = null;
  let timer = null;
  let renderRaf = 0;
  let lastRenderAt = 0;
  let alignVer = 1;
  let darkCache = null;
  let darkCacheAt = 0;
  let barStyleCache = null;
  let hadReplyMarks = false;
  let mo = null;

  function extAlive() {
    try {
      return !lensStopped && typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function stopLens() {
    if (lensStopped) return;
    lensStopped = true;
    try { clearInterval(perfTimer); } catch {}
    try { clearInterval(rewardTimer); } catch {}
    try { clearInterval(autoFetchTimer); } catch {}
    try { clearTimeout(saveTimer); saveTimer = null; } catch {}
    try { clearTimeout(timer); timer = null; } catch {}
    try { cancelAnimationFrame(renderRaf); renderRaf = 0; } catch {}
    try { mo?.disconnect(); } catch {}
    try { io?.disconnect(); } catch {}
    try { ioVis?.disconnect(); } catch {}
    try { headerRO?.disconnect(); } catch {}
    try { cleanup(); } catch {}
  }

  function safeSend(msg, onReply) {
    if (!extAlive()) {
      stopLens();
      onReply(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        try {
          void chrome.runtime?.lastError;
          onReply(res);
        } catch {
          if (!extAlive()) stopLens();
          onReply(null);
        }
      });
    } catch {
      if (!extAlive()) stopLens();
      onReply(null);
    }
  }

  // 自我计时:插件自己累计占用了多少主线程时间(毫秒),写到 <html data-fl-perf>,方便排查"是不是插件拖慢了页面"
  const perf = { packets: 0, bytes: 0, handleMs: 0, renderMs: 0, renders: 0, mutMs: 0, mutCalls: 0, since: Date.now() };
  let perfShown = "";
  let lastPerfRenders = -1;
  perfTimer = setInterval(() => {
    if (!extAlive()) { stopLens(); return; }
    if (!settings?.debug && perf.renders === lastPerfRenders) return;
    lastPerfRenders = perf.renders;
    const s = JSON.stringify({
      ...perf,
      users: users.size,
      tweets: tweetInfo.size,
      flowShown: document.querySelectorAll(".fl-flow").length,
      viewsShown: document.querySelectorAll(".fl-grok-views").length,
      badgesShown: document.querySelectorAll(".fl-badge").length,
      handleMs: Math.round(perf.handleMs),
      renderMs: Math.round(perf.renderMs),
      mutMs: Math.round(perf.mutMs),
      totalMs: Math.round(perf.handleMs + perf.renderMs + perf.mutMs),
    });
    if (s !== perfShown) { perfShown = s; document.documentElement.dataset.flPerf = s; }
  }, 5000);

  const users = new Map();      // handle -> user
  const tweetSeen = new Set();  // 去重,避免同一条推文重复累计
  const stats = new Map();      // handle -> { views, interactions }
  // 粉丝构成:owner(正在看的是谁的粉丝列表) -> { ts, rows: Map(handle -> [粉丝数, 关注数, 注册时间ms, 记录时间ms]) }
  // 只存这几个数字,不存简介和头像;只在本地,不上传
  const fans = new Map();
  let fansDirty = false;
  // 关注列表分析:owner(正在看的是谁的"正在关注"列表) -> { ts, rows: Map(handle -> [粉丝数, 关注数, 注册时间ms, 记录时间ms, 对方是否关注你(1/0)]) }
  const follows = new Map();
  let followsDirty = false;
  const authorTweets = new Map();  // 作者 -> Map(推文 id -> { id, views, createdAt, inter, text }),算"TA 平时的水平"和推文复盘用
  const tweetInfo = new Map();  // 推文 id -> { views, createdAt, author }(浏览量取最新一次)
  let settings = null;          // 读完存储后才渲染
  let settingsVer = 0;
  const domScores = new Map();   // handle -> { n: 命中总数, ts: 最后更新时间, s: { 方向key: 命中的推文条数 } }
  let domDirty = false;
  let histDirty = false;
  let msgCount = 0;
  const pending = [];           // 设置读完之前收到的数据包

  // ---------- 设置与历史（通过后台白名单桥访问，保持网页上下文与扩展存储隔离） ----------
  const storage = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage)
    ? {
        get(keys, cb) {
          const p = new Promise((resolve) => {
            safeSend({ type: "fl-store-get", keys }, (res) => {
              resolve(res && typeof res === "object" ? res : {});
            });
          });
          if (typeof cb === "function") p.then(cb);
          return p;
        },
        set(items, cb) {
          const p = new Promise((resolve) => {
            safeSend({ type: "fl-store-set", items }, (res) => {
              resolve(res);
            });
          });
          if (typeof cb === "function") p.then(() => cb());
          return p;
        },
      }
    : null;

  function applyStorageChanges(changes) {
    if (!changes || typeof changes !== "object") return;
    if (changes.fl_cleared) {
      histPending.clear(); histSent.clear(); histCache.clear();
      fans.clear(); follows.clear(); myReplyIds.clear(); replyViewQ.clear();
      scheduleRender();
    }
    if (changes[DOM_KEY] && changes[DOM_KEY].newValue === undefined) { domScores.clear(); scheduleRender(); }
    if (!changes[SETTINGS_KEY]) return;
    settings = P.mergeSettings(changes[SETTINGS_KEY].newValue);
    settingsVer++;
    applyDebug(); applyHtml();
    scheduleRender();
  }

  function init() {
    if (!storage) { settings = P.mergeSettings(); flush(); return; }
    if (onListPath()) ensureLists();
    // 首屏优先只读轻量设置（<1KB）立刻渲染，避免被几百 KB 的 fl_dom 历史阻塞首屏出现速度
    storage.get([SETTINGS_KEY], (res) => {
      settings = P.mergeSettings(res && res[SETTINGS_KEY]);
      applyDebug(); applyHtml(true);
      flush();
      storage.get([DOM_KEY], (domRes) => {
        const saved = (domRes && domRes[DOM_KEY]) || {};
        let loaded = 0;
        for (const h in saved) {
          if (!domScores.has(h)) {
            domScores.set(h, { ts: saved[h][0], s: saved[h][1], n: Object.values(saved[h][1]).reduce((a, b) => a + b, 0) });
            loaded++;
          }
        }
        if (loaded > 0) scheduleRender();
      });
    });
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.type === "fl-storage-changed") applyStorageChanges(msg.changes);
      });
    }
  }

  function isDarkBg() {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor;
      const m = bg && bg.match(/\d+(?:\.\d+)?/g);
      if (!m || m.length < 3) continue;
      if (m.length >= 4 && Number(m[3]) === 0) continue;
      return (+m[0] * 299 + +m[1] * 587 + +m[2] * 114) / 1000 < 128;
    }
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  // 把"隐藏别的插件的流速标"与主题落到 <html> 的类上,由样式表生效
  function applyHtml(forceTheme) {
    document.documentElement.classList.toggle("fl-hide-foreign", !!(settings && settings.enabled && settings.flow && settings.hideForeign));
    for (const s of ["l", "xl"]) document.documentElement.classList.toggle("fl-size-" + s, !!(settings && settings.flowSize === s));   // 流速标大小
    const now = Date.now();
    if (forceTheme || darkCache === null || now - darkCacheAt > 4000) {
      const nextDark = isDarkBg();
      if (darkCache !== nextDark) barStyleCache = null;
      darkCache = nextDark;
      darkCacheAt = now;
      document.documentElement.classList.toggle("fl-dark", darkCache);
    }
  }

  function flush() {
    while (pending.length) {
      const item = pending.shift();
      if (item.kind === "ao") noteAO(item.ao);
      else if (item.kind === "dx") noteDx(item.dx);
      else enqueue(item.body, item.op);
    }
    // 首屏首批数据包直接同步处理一个 12ms 时间片，免去额外 setTimeout 延迟
    if (queue.length && settings && settings.enabled) {
      const t0 = performance.now();
      while (queue.length && performance.now() - t0 < 12) {
        const q = queue.shift();
        if (q) handleMessage(q.body, q.op);
      }
      if (!queue.length) draining = false;
    }
    captureReward();
    if (/^\/i\/jf\/creators\/original_content_rewards/.test(location.pathname)) {
      setTimeout(captureReward, 800);
      setTimeout(captureReward, 2000);
    }
    scheduleRender();
  }

  // ---- 和后台仓库(IndexedDB)通信 ----
  const dbCall = (m) => new Promise((res) => safeSend(m, res));

  // ---- 粉丝/关注库:按需读 ----
  let listsLoaded = false, listsP = null;
  const onListPath = () => /\/(?:followers|verified_followers|following|followers_you_follow)\/?$/i.test(location.pathname);
  function buildLists(res) {
    const sf = (res && res.fans) || {};
    for (const o in sf) if (!fans.has(o)) fans.set(o, { ts: sf[o].ts || 0, full: !!sf[o].full, vfull: !!sf[o].vfull, rows: new Map(Object.entries(sf[o].rows || {})) });
    const sg = (res && res.follows) || {};
    for (const o in sg) if (!follows.has(o)) follows.set(o, { ts: sg[o].ts || 0, rows: new Map(Object.entries(sg[o].rows || {})) });
    listsLoaded = true;
  }
  function ensureLists() {
    if (listsLoaded) return Promise.resolve();
    if (!listsP) listsP = dbCall({ type: "db-lists" }).then((res) => { buildLists(res); scheduleRender(); }).catch(() => { listsLoaded = true; });
    return listsP;
  }
  // ---- 回复机会雷达 + 回复复盘 ----
  const radarHits = new Map();     // 推文 id -> { score, at }:标过 🎯 的帖子(你回复时用来判断「是不是按雷达回的」)
  const myReplyIds = new Set();    // 你近 14 天发出的回复 id(再刷到时更新浏览量)
  const replyViewQ = new Map();
  dbCall({ type: "db-reply-ids" }).then((ids) => { if (Array.isArray(ids)) ids.forEach((id) => myReplyIds.add(id)); });
  function applyLeftStripe(a, cls, on) {
    if (a.classList.contains(cls) !== on) a.classList.toggle(cls, on);
    const needEdge = a.classList.contains("fl-vip") || a.classList.contains("fl-radar");
    if (!needEdge) {
      if (a.classList.contains("fl-edge-out") || a.classList.contains("fl-edge-pad")) {
        a.classList.remove("fl-edge-out", "fl-edge-pad");
      }
      if (a.dataset.flEdgeVer) delete a.dataset.flEdgeVer;
      return;
    }
    if (a.dataset.flEdgeVer === String(alignVer)) return;
    if (renderCtx) {
      renderCtx.stripeChecks.add(a);
      return;
    }
    applyStripeEdge(a, readStripeEdge(a));
  }

  function readStripeEdge(a) {
    const padL = parseFloat(getComputedStyle(a).paddingLeft) || 0;
    if (padL >= 10) return { a, mode: "none" };
    const parent = a.parentElement;
    const ar = a.getBoundingClientRect();
    const pr = parent && parent.getBoundingClientRect();
    const gutter = pr ? ar.left - pr.left : 0;
    const ov = parent ? getComputedStyle(parent).overflowX : "hidden";
    return { a, mode: gutter >= 10 && ov === "visible" ? "out" : "pad" };
  }

  function applyStripeEdge(a, res) {
    if (!a || !res) return;
    a.dataset.flEdgeVer = String(alignVer);
    if (res.mode === "none") {
      a.classList.remove("fl-edge-out", "fl-edge-pad");
    } else {
      a.classList.toggle("fl-edge-out", res.mode === "out");
      a.classList.toggle("fl-edge-pad", res.mode === "pad");
    }
  }

  function decorateRadar(article) {
    const id = tweetIdOf(article) || tweetIdAny(article);
    const info = id && tweetInfo.get(id);
    const author = info && users.get(info.author);
    let r = null;
    if (settings.radar && info && author) {
      const rate = info.views / Math.max(1 / 60, (Date.now() - new Date(info.createdAt).getTime()) / 3600e3);
      const tr = P.trendOf(info.obs, rate);
      const want = String(settings.radarDomains || "").split(",").map((s) => s.trim()).filter(Boolean);
      r = P.radarOf(info, author, Date.now(), {
        window: Number(settings.radarWindow) || 60, minFollowers: Number(settings.radarMinFollowers) || 0,
        me: meLast ? meLast.toLowerCase() : "", domains: want, trendUp: !!(tr && tr.dir === "up"),
        authorDomains: P.pickDomains(author.bio, (domScores.get(info.author) || {}).s, settings.customDomains),
      });
    }
    const on = !!(r && r.hot);
    applyLeftStripe(article, "fl-radar", on);
    let pill = article.querySelector(".fl-rd");
    if (!on) { if (pill) pill.remove(); return; }
    radarHits.set(id, { score: r.score, at: Date.now() });
    const tip = "回复机会:" + r.why.join(" · ") + "。早点去回复,被作者和他的粉丝看到的机会更大(回复不计入奖励曝光,但能带来关注)";
    const host = article.querySelector(".fl-badge") || article.querySelector(".x-meta-row");
    if (!host) return;
    if (!pill || pill.parentElement !== host) { if (pill) pill.remove(); pill = document.createElement("span"); pill.className = "fl-rd"; pill.textContent = "🎯 抢回复"; host.append(pill); }
    if (pill.title !== tip) pill.title = tip;
  }
  // 你发出了一条回复:记下回的是谁、那条帖子当时有没有被雷达标 🎯(之后再刷到这条回复时,会补上它被看了多少次)
  function noteMyTweet(json) {
    let tw = null;
    (function walk(n) { if (!n || typeof n !== "object" || tw) return; if (Array.isArray(n)) { n.forEach(walk); return; } if (n.__typename === "Tweet" && n.rest_id && (n.legacy || n.details)) { tw = n; return; } for (const k in n) walk(n[k]); })(json);
    const lg = tw && tw.legacy || {};
    const parent = lg.in_reply_to_status_id_str || tw?.reply_to_results?.rest_id || tw?.reply_to_results?.result?.rest_id;
    if (!tw || !parent) return;
    const hit = radarHits.get(parent), pinfo = tweetInfo.get(parent), pa = pinfo && users.get(pinfo.author);
    const bodyText = tw.details?.full_text || lg.full_text || "";
    const replyUser = tw.reply_to_user_results?.result?.core?.screen_name || lg.in_reply_to_screen_name || (pinfo && pinfo.author) || "";
    const rec = { id: tw.rest_id, parent, parentAuthor: String(replyUser).toLowerCase(), parentFollowers: pa ? pa.followers : 0,
      radar: hit ? 1 : 0, score: hit ? hit.score : 0, at: Date.now(), views: 0, text: String(bodyText).replace(/^(@\w+\s+)+/, "").slice(0, 40) };
    myReplyIds.add(rec.id);
    dbCall({ type: "db-reply-put", rec });
  }

  // ---- 粉丝数历史:新见到的点攒着,一两分钟交给后台一次(后台按账号逐条追加);悬停卡要用时再按账号去取 ----
  const histPending = new Map();   // 还没交给后台的点:handle -> [时间, 粉丝数]
  const histSent = new Map();      // 这个页面里已经交过的点(6 小时内同一个账号不再交)
  const histCache = new Map();     // 悬停卡要用的历史:handle -> 数组;null = 正在取
  let lastHistSave = 0;
  const HIST_SAVE_GAP = 15000;   // 每次只交新增的几个点,很便宜:攒十几秒就交,不指望关页面那一刻(那时发给后台的消息常常送不到)

  function recordHistory(u, now) {
    if (!settings.trackHistory) return;
    const p = histPending.get(u.handle) || histSent.get(u.handle);
    if (p && now - p[0] < HIST_MIN_GAP) return;
    histPending.set(u.handle, [now, u.followers]);
    histDirty = true;
  }
  function flushHist() {
    histDirty = false; lastHistSave = Date.now();
    if (!histPending.size) return;
    const points = [];
    for (const [h, p] of histPending) {
      points.push([h, p[0], p[1]]);
      histSent.set(h, p);
      const c = histCache.get(h);
      if (c) { const last = c[c.length - 1]; if (!last || p[0] - last[0] >= HIST_MIN_GAP) c.push(p); }
    }
    histPending.clear();
    dbCall({ type: "db-hist-append", points });
  }
  function histFor(handle) {
    if (histCache.has(handle)) return histCache.get(handle);
    histCache.set(handle, null);
    dbCall({ type: "db-hist-get", handles: [handle] }).then((r) => {
      histCache.set(handle, (r && r[handle]) || []);
      if (tipBadge && tipBadge.isConnected && tipBadge.dataset.flHandle === handle && tip && tip.style.display !== "none") showTip(tipBadge);   // 悬停卡还开着:补上「近 7 天变化」
    });
    return null;
  }

  function doSave(force) {
    saveTimer = null;
    if (!extAlive()) { stopLens(); return; }
    const out = {};
    if (histDirty && (force || Date.now() - lastHistSave >= HIST_SAVE_GAP * PACE())) {
      flushHist();
      if (replyViewQ.size) { dbCall({ type: "db-reply-views", list: [...replyViewQ].map(([id, views]) => ({ id, views })) }); replyViewQ.clear(); }
    }
    if (domDirty) {
      domDirty = false;
      const rows = [...domScores.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, HIST_MAX_USERS);
      const obj = {};
      for (const [h, v] of rows) obj[h] = [v.ts, v.s];
      out[DOM_KEY] = obj;
    }
    if (fansDirty && listsLoaded) {
      fansDirty = false;
      for (const [o, v] of [...fans.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, FANS_MAX_OWNERS))
        dbCall({ type: "db-list-put", store: "fans", owner: o, value: { ts: v.ts, full: v.full ? 1 : 0, vfull: v.vfull ? 1 : 0, rows: Object.fromEntries(v.rows) } });
    }
    if (followsDirty && listsLoaded) {
      followsDirty = false;
      for (const [o, v] of [...follows.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, FOLLOWS_MAX_OWNERS))
        dbCall({ type: "db-list-put", store: "follows", owner: o, value: { ts: v.ts, rows: Object.fromEntries(v.rows) } });
    }
    // 每个键单独存:chrome.storage 有总量上限(约 10MB),一个键存不进去不能连累其它键(比如历史记录)
    if (storage) for (const k of Object.keys(out)) { try { storage.set({ [k]: out[k] }); } catch (_) {} }
    if (histDirty && extAlive()) scheduleSave();   // 历史还没到保存时间:过会儿再来
  }
  // 平时 20 秒才存一次(整份历史序列化不小,滚动时别频繁存);页面切到后台或关闭时立刻存,不丢数据
  function scheduleSave() {
    if (!storage || saveTimer || !extAlive()) return;
    saveTimer = setTimeout(doSave, 20000 * PACE());
  }
  function flushSave() {
    if (!extAlive()) { stopLens(); return; }
    if (saveTimer) { clearTimeout(saveTimer); doSave(true); }
    else if (histDirty) doSave(true);
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushSave(); });
  window.addEventListener("pagehide", flushSave);

  // ---------- 数据包处理 ----------
  // 数据包排队,分片处理:每次最多占 12ms 就让出主线程(不卡页面),但不等"空闲"
  // (空闲回调在页面刚打开最忙的时候会被饿很久,标就出来得慢)
  const queue = [];
  let draining = false;
  function drain() {
    if (!extAlive()) { stopLens(); return; }
    if (!queue.length) { draining = false; return; }
    const t0 = performance.now();
    while (queue.length && performance.now() - t0 < 12) {
      const q = queue.shift();
      if (q) handleMessage(q.body, q.op);
    }
    scheduleRender();
    if (queue.length) setTimeout(drain, 0); else draining = false;
  }
  function enqueue(body, op) {
    // 总开关关着:数据包直接丢掉,不解析、不记录历史、不排队。这样关掉总开关就能干净地对比"有没有这个插件"
    if (!extAlive()) { stopLens(); return; }
    if (!settings.enabled) return;
    if (!listsLoaded && (op === "Followers" || op === "BlueVerifiedFollowers" || op === "Following")) { ensureLists().then(() => enqueue(body, op)); return; }
    queue.push({ body, op });
    if (!draining) { draining = true; setTimeout(drain, 0); }
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.source !== "x-local-lens") return;
    if (!extAlive()) { stopLens(); return; }
    msgCount++;
    if (e.data.rl) { noteRate(e.data.rl); return; }
    if (e.data.dx) {
      if (!settings) { pending.push({ kind: "dx", dx: e.data.dx }); return; }
      noteDx(e.data.dx);
      return;
    }
    if (e.data.ao) {
      if (!settings) { pending.push({ kind: "ao", ao: e.data.ao }); return; }
      noteAO(e.data.ao);
      return;
    }
    if (!settings) { pending.push({ kind: "body", body: e.data.body, op: e.data.op }); return; }
    enqueue(e.data.body, e.data.op);
  });

  // ---------- 原创内容奖励:进度记录 + 原始响应(实验) ----------
  // 奖励页上只有一个累计数(过去 90 天已验证首页曝光)。每次你打开那个页面,插件把它记下来(按天一条,只存本地),弹窗里用它画进度。
  // 另外在「奖励页」和「账号分析页」上,把和曝光有关的响应原样存下最近 10 条(隐去令牌),用来研究每日明细从哪里取;弹窗里「复制奖励页诊断」可以拿出来。
  const REDACT = /"([^"]*(?:token|csrf|auth|cookie|secret|password)[^"]*)"\s*:\s*"[^"]*"/gi;
  function noteDx(dx) {
    if (!settings || !settings.enabled || !settings.rewardCard || !storage || !dx || typeof dx.body !== "string") return;
    const body = dx.body.replace(REDACT, '"$1":"[已隐去]"');
    storage.get("fl_flowdiag").then((o) => {
      const arr = (o.fl_flowdiag || []).filter((x) => !(x.url === dx.url && x.len === dx.body.length));
      arr.push({ url: dx.url, status: dx.status, at: dx.at, page: location.pathname, len: dx.body.length, body });
      while (arr.length > 10 || arr.reduce((s, x) => s + x.body.length, 0) > 500000) arr.shift();
      storage.set({ fl_flowdiag: arr });
    }).catch(() => {});
  }
  // 账号分析页的每日曝光:合并进 fl_daily(按 UTC 日一条,最多 120 天)
  function noteAO(text) {
    if (!settings || !settings.enabled || !settings.rewardCard || !storage) return;
    let days = null;
    try { days = P.parseOverviewDaily(JSON.parse(text)); } catch (_) {}
    if (!days) return;
    storage.get("fl_daily").then((o) => {
      const rec = o.fl_daily || { days: {} };
      rec.days = Object.assign(rec.days || {}, days);
      rec.at = Date.now();
      const keys = Object.keys(rec.days).sort();
      while (keys.length > 120) delete rec.days[keys.shift()];
      storage.set({ fl_daily: rec }, () => tellDone("daily"));
    }).catch(() => {});
  }
  let rewardLast = { v: -1, at: 0 }, meLast = "";
  function captureReward() {
    if (!settings || !settings.enabled || !settings.rewardCard || !storage) return;
    const meLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"], nav a:is([aria-label="Profile" i], [aria-label="个人资料"], [aria-label="個人資料"], [aria-label="個人檔案"])');
    const mm = meLink ? /^\/([A-Za-z0-9_]{1,15})$/.exec(meLink.getAttribute("href") || "") : null;
    if (mm) {
      const h = mm[1].toLowerCase();
      if (h !== meLast) { meLast = h; storage.set({ fl_me: h }); }
    }
    if (!/^\/i\/jf\/creators\/original_content_rewards/.test(location.pathname)) return;
    const main = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector("main");
    if (!main) return;
    // 真实页面上累计数(如 373.1K)是一个单独的 <p>,紧跟在「过去 90 天内…已验证首页时间线曝光」那段说明后面。
    // 所以不挑标签和字号:取说明之后第一个"整段就是一个数字"的叶子节点;数字要么带 K/M/万,要么 ≥1000;和目标(50 万)相同的跳过。
    const leaves = [...main.querySelectorAll("*")].filter((el) => !el.children.length);
    const ai = leaves.findIndex((el) => /90\s*天|90\s*days|已验证首页|home\s*timeline/i.test(el.textContent || ""));
    // 已加入计划后,页面是「累计收益发放 / 付款 / 下次发放日期」,不再有累计曝光数
    const joinedInfo = P.parseJoinedPage(leaves.map((el) => (el.textContent || "").trim()));
    if (joinedInfo) { noteRewardJoined(joinedInfo); return; }
    let best = null;
    for (let i = Math.max(ai + 1, 0); i < leaves.length && !best; i++) {
      const tx = (leaves[i].textContent || "").trim();
      if (tx.length > 9 || !/\d/.test(tx)) continue;
      const v = P.parseCount(tx);
      if (v === null || v === 500000 || (v < 1000 && !/[KkMm万wW]$/.test(tx))) continue;
      best = { v };
    }
    if (!best) {
      // 页面上没有累计数:可能是还没渲染完,也可能是已经达标(X 把页面换成了「让帖子开始为你赚取收益 / 申请加入 / 下一步」)
      const txt = main.innerText || "";
      if (ai < 0 && /申请审核中|账户审核|感谢提交|under review|in review/i.test(txt)) noteRewardState("pending");
      else if (ai < 0 && /让帖子开始为你赚取收益|申请加入原创内容奖励|start earning|apply to join|apply for/i.test(txt)) noteRewardState("eligible");
      return;
    }
    const now = Date.now();
    if (best.v === rewardLast.v && now - rewardLast.at < 30 * 60e3) return;
    rewardLast = { v: best.v, at: now };
    let target = 500000;
    const mainText = main.innerText || "";
    const tm = /(\d[\d,]*)\s*万\s*次/.exec(mainText);
    if (tm) {
      const t = Number(tm[1].replace(/,/g, "")) * 1e4;
      if (t >= 100000 && t <= 1e8) target = t;
    } else {
      const em = /(?:of|\/)\s*(\d[\d.,]*\s*[KkMm])/i.exec(mainText);
      const parsedT = em && P.parseCount(em[1]);
      if (parsedT >= 100000 && parsedT <= 1e8) target = parsedT;
    }
    storage.get("fl_reward").then((o) => {
      const rec = o.fl_reward || { days: {} };
      rec.v = best.v; rec.at = now; rec.target = target;
      rec.days = rec.days || {};
      const dk = P.rewardDayFor(now);              // UTC 02:30 之前读到的是旧数,不写进每日历史
      if (dk) rec.days[dk] = { v: best.v, at: now };
      const keys = Object.keys(rec.days).sort();
      while (keys.length > 120) delete rec.days[keys.shift()];
      storage.set({ fl_reward: rec }, () => tellDone("reward"));
    }).catch(() => {});
  }
  let joinedLast = 0;
  function noteRewardJoined(info) {
    const now = Date.now();
    if (now - joinedLast < 10 * 60e3) { tellDone("reward"); return; }
    joinedLast = now;
    storage.get("fl_reward").then((o) => {
      const rec = o.fl_reward || { days: {} };
      const old = (rec.joined && rec.joined.payments) || [];
      const seen = new Set(), pays = [...old, ...info.payments].filter((p) => { const k = p.d + "|" + p.a; if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => (a.d < b.d ? -1 : 1)).slice(-40);   // 付款记录只增不减
      rec.state = "joined"; rec.stateAt = now;
      rec.joined = { total: info.total, next: info.next, payments: pays, raw: info.raw && info.raw.length ? info.raw : undefined, at: now };
      storage.set({ fl_reward: rec }, () => tellDone("reward"));
    }).catch(() => {});
  }
  let stateLast = 0;
  function noteRewardState(state) {
    const now = Date.now();
    if (now - stateLast < 30 * 60e3) { tellDone("reward"); return; }
    stateLast = now;
    storage.get("fl_reward").then((o) => {
      const rec = o.fl_reward || { days: {} };
      rec.state = state; rec.stateAt = now;
      storage.set({ fl_reward: rec }, () => tellDone("reward"));
    }).catch(() => {});
  }
  rewardTimer = setInterval(captureReward, 3000);

  // 每天自动更新:今天该有的数据还没记,就请后台脚本去悄悄开页面(最多每 5 分钟问一次,真正的次数限制在后台)
  const AUTO_TAB = /[?&]fl_auto=1/.test(location.search);
  let autoAsk = 0;
  function maybeAutoFetch() {
    if (!extAlive()) { stopLens(); return; }
    if (!settings || !settings.enabled || !settings.rewardCard || settings.rewardAuto !== true || !storage || AUTO_TAB) return;
    if (document.visibilityState !== "visible" || /^\/i\/(?:jf\/creators|account_analytics)/.test(location.pathname)) return;
    if (Date.now() - autoAsk < 5 * 60e3) return;
    autoAsk = Date.now();
    storage.get(["fl_reward", "fl_daily"]).then((o) => {
      if (!extAlive()) return;
      const need = P.autoNeed(o.fl_reward, o.fl_daily, Date.now());
      if (need.length) safeSend({ type: "fl-auto", need }, () => {});
    }).catch(() => {});
  }
  autoFetchTimer = setInterval(maybeAutoFetch, 20000);
  setTimeout(maybeAutoFetch, 4000);
  const tellDone = (kind) => safeSend({ type: "fl-captured", kind }, () => {});

  function handleMessage(body, op) {
    const t0 = performance.now();
    perf.packets++; perf.bytes += body.length;
    try { handleMessageInner(body, op); } finally { perf.handleMs += performance.now() - t0; }
  }

  function handleMessageInner(body, op) {
    let json;
    try { json = JSON.parse(body); } catch (_) { return; }
    const { users: us, tweets, viewer } = P.extract(json);
    const now = Date.now();
    if (viewer && viewer !== meLast) {
      meLast = viewer;
      if (storage) storage.set({ fl_me: viewer });
    }
    if (op === "CreateTweet") noteMyTweet(json);
    if (op && /^(BlueVerified)?Followers$/.test(op)) captureFans(us, now, op);
    else if (op === "Following") captureFollows(us, now);
    else if (op === "NotificationsTimeline") captureNotifs(json);
    for (const u of us) {
      users.set(u.handle, u);
      recordHistory(u, now);
    }
    for (const t of tweets) {
      // 记录观察历史(浏览量变了才追加),最多留 8 条,用来算趋势
      const prevInfo = tweetInfo.get(t.id);
      const bestViews = t.views > 0 ? t.views : (prevInfo?.views || 0);
      const obs = prevInfo ? prevInfo.obs : [];
      if (bestViews > 0 && (!obs.length || obs[obs.length - 1].views !== bestViews)) {
        obs.push({ views: bestViews, at: Date.now() });
        if (obs.length > 8) obs.shift();
      }
      tweetInfo.set(t.id, { views: bestViews, createdAt: t.createdAt, author: t.author, obs, replies: t.replies || prevInfo?.replies || 0, replyTo: t.replyTo ?? prevInfo?.replyTo ?? null });
      if (myReplyIds.has(t.id) && bestViews > 0) { replyViewQ.set(t.id, bestViews); histDirty = true; scheduleSave(); }   // 你自己的回复又刷到了:更新它被看了多少次
      let ai = authorTweets.get(t.author);
      if (!ai) authorTweets.set(t.author, (ai = new Map()));
      ai.set(t.id, { id: t.id, views: t.views, createdAt: t.createdAt, inter: t.interactions, text: t.text ? t.text.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 48) : "" });
      if (tweetSeen.has(t.id)) continue;
      tweetSeen.add(t.id);
      if (t.text && settings.tags.domain) {
        const keys = P.tweetDomains(t.text, settings.customDomains);
        if (keys.length) {
          const d = domScores.get(t.author) || { n: 0, ts: 0, s: {} };
          for (const k of keys) d.s[k] = (d.s[k] || 0) + 1;
          d.n += keys.length; d.ts = Date.now();
          domScores.set(t.author, d); domDirty = true;
        }
      }
      const s = stats.get(t.author) || { views: 0, interactions: 0 };
      s.views += t.views;
      s.interactions += t.interactions;
      stats.set(t.author, s);
    }
    if (histDirty || domDirty) scheduleSave();
    pruneMemory();
  }

  // 刷一整天 X 也不能让内存一直涨:各个表超过上限就丢最老的(Map 按插入顺序)
  function pruneMemory() {
    const cap = (m, max, keep) => { if (m.size > max) { let n = m.size - keep; for (const k of m.keys()) { if (n-- <= 0) break; m.delete(k); } } };
    cap(tweetInfo, 30000, 20000);
    cap(users, 30000, 20000);
    cap(stats, 30000, 20000);
    if (tweetSeen.size > 60000) tweetSeen.clear();
    cap(authorTweets, 5000, 4000);
    for (const ai of authorTweets.values()) cap(ai, 600, 400);
  }

  // ---------- 粉丝构成:边看粉丝列表边记 ----------
  const FANS_PATH = /^\/([A-Za-z0-9_]{1,15})\/(?:followers|verified_followers)\/?$/i;
  function fansOwner() { const m = location.pathname.match(FANS_PATH); return m ? m[1].toLowerCase() : null; }
  // 列表接口的限流信息(每 15 分钟 50 次):op -> { limit, remaining, reset(秒), status, at }
  const rate = {};
  let rlCount = 0;
  function noteRate(rl) { rate[rl.op] = { ...rl, at: Date.now() }; rlCount++; }
  // 每收到一页列表数据就记一笔:自动加载靠它判断"这一页里有多少是新面孔"
  const pkt = { count: 0, n: 0, newCount: 0, op: "" };
  let fansSess = null;   // 这次打开粉丝页的第一页情况:{ key, startSize, firstN, firstNew }
  function captureFans(us, now, op) {
    const owner = fansOwner();
    if (!owner || !settings.fansBar) return;
    let rec = fans.get(owner);
    if (!rec) fans.set(owner, (rec = { ts: now, rows: new Map() }));
    const verified = op === "BlueVerifiedFollowers";
    const startSize = rec.rows.size;
    let n = 0, fresh = 0;
    for (const u of us) {
      if (u.handle === owner) continue;
      n++;
      const old = rec.rows.get(u.handle);
      if (!old) fresh++;
      rec.rows.set(u.handle, [u.followers, u.following, u.createdAt ? new Date(u.createdAt).getTime() || 0 : 0, now, (old && old[4]) || verified ? 1 : 0]);
    }
    if (rec.rows.size > FANS_MAX_ROWS) {
      [...rec.rows.entries()].sort((a, b) => a[1][3] - b[1][3]).slice(0, rec.rows.size - FANS_MAX_ROWS).forEach(([h]) => rec.rows.delete(h));
    }
    if (!fansSess || fansSess.key !== location.pathname) fansSess = { key: location.pathname, startSize, firstN: n, firstNew: fresh };
    pkt.count++; pkt.n = n; pkt.newCount = fresh; pkt.op = op || "";
    rec.ts = now; fansDirty = true;
    scheduleSave();
  }

  // ---------- 新粉丝提醒:通知页里"谁关注了你" ----------
  // 通知接口里每条通知带 notification_icon:person_icon = 有人关注了你(heart_icon 是点赞,retweet_icon 是转发)。
  // 这里只记"关注了你的人"的用户名;粉丝数、标签用已有的用户数据(同一个接口响应里本来就带着)
  const newFollowers = new Set();
  const PERSON_SIG = "M17.863 13.44";   // 通知里"关注"图标(小人)的路径开头
  function captureNotifs(json) {
    const stack = [json];
    while (stack.length) {
      const o = stack.pop();
      if (!o || typeof o !== "object") continue;
      if (o.notification_icon === "person_icon" && o.template && Array.isArray(o.template.from_users)) {
        for (const fu of o.template.from_users) {
          const r = fu && fu.user_results && fu.user_results.result;
          const h = r && ((r.core && r.core.screen_name) || (r.legacy && r.legacy.screen_name));
          if (h) newFollowers.add(String(h).toLowerCase());
        }
        continue;
      }
      for (const k in o) { const v = o[k]; if (v && typeof v === "object") stack.push(v); }
    }
  }
  function markNotifs() {
    const on = settings.notifyMark && settings.enabled && /^\/notifications/.test(location.pathname);
    const line = Number(settings.notifyLine) > 0 ? Number(settings.notifyLine) : 10000;
    const nodes = [...document.querySelectorAll('article[data-testid="notification"]')];
    // 同一个人先关注了你、又点了赞,那条点赞通知里也有他:用通知左边的图标区分(关注 = 小人图标,不依赖界面语言)。
    // X 哪天换了图标,页面上一个"小人图标"都找不到时,退回只按用户名匹配
    const sigOf = (a) => { const p = a.querySelector("svg path"); const d = p && p.getAttribute("d"); return d ? d.slice(0, PERSON_SIG.length) : ""; };
    const anyPerson = nodes.some((a) => sigOf(a) === PERSON_SIG);
    for (const a of nodes) {
      let matched = [];
      if (on && newFollowers.size && (sigOf(a) === PERSON_SIG || !anyPerson)) {
        const seen = new Set();
        for (const l of a.querySelectorAll('a[href^="/"]')) {
          const m = l.getAttribute("href").match(/^\/([A-Za-z0-9_]{1,15})$/);
          const h = m && m[1].toLowerCase();
          if (h && !seen.has(h) && newFollowers.has(h) && users.has(h)) { seen.add(h); matched.push(h); }
        }
        matched.sort((x, y) => users.get(y).followers - users.get(x).followers);
      }
      const sig = matched.length ? matched.map((h) => h + ":" + users.get(h).followers).join(",") + "|" + line + "|" + settingsVer : "";
      const next = a.nextElementSibling, old = next && next.classList && next.classList.contains("fl-notif-row") ? next : null;   // 放在通知(article)下面一行,不去动 X 自己的版式
      if (!matched.length) { if (old) old.remove(); a.classList.remove("fl-notif-vip"); delete a.dataset.flN; continue; }
      if (old && a.dataset.flN === sig) continue;
      if (old) old.remove();
      const row = ownNode(document.createElement("div")); row.className = "fl-notif-row";
      let vip = false;
      for (const h of matched.slice(0, 3)) {
        const u = users.get(h), big = u.followers >= line;
        vip = vip || big;
        const item = document.createElement("span"); item.className = "fl-notif-item" + (big ? " big" : "");
        const name = document.createElement("b"); name.textContent = (big ? "⭐ " : "") + "@" + h;
        item.append(name);
        const built = buildBadge(h, false);
        if (built && built.wrap) item.append(built.wrap);
        row.append(item);
      }
      if (matched.length > 3) { const more = document.createElement("span"); more.className = "fl-notif-more"; more.textContent = `…还有 ${matched.length - 3} 位`; row.append(more); }
      row.classList.toggle("vip", vip);
      a.insertAdjacentElement("afterend", row);
      a.classList.toggle("fl-notif-vip", vip);
      a.dataset.flN = sig;
    }
  }

  // ---------- 关注列表分析:边看"正在关注"列表边记 ----------
  const FOLLOWS_PATH = /^\/([A-Za-z0-9_]{1,15})\/following\/?$/i;
  function followsOwner() { const m = location.pathname.match(FOLLOWS_PATH); return m ? m[1].toLowerCase() : null; }
  function captureFollows(us, now) {
    const owner = followsOwner();
    if (!owner || !settings.followsBar) return;
    let rec = follows.get(owner);
    if (!rec) follows.set(owner, (rec = { ts: now, rows: new Map() }));
    for (const u of us) {
      if (u.handle === owner) continue;
      rec.rows.set(u.handle, [u.followers, u.following, u.createdAt ? new Date(u.createdAt).getTime() || 0 : 0, now, u.followedBy ? 1 : 0]);
    }
    if (rec.rows.size > FOLLOWS_MAX_ROWS) {
      [...rec.rows.entries()].sort((a, b) => a[1][3] - b[1][3]).slice(0, rec.rows.size - FOLLOWS_MAX_ROWS).forEach(([h]) => rec.rows.delete(h));
    }
    pkt.count++; pkt.n = us.length; pkt.newCount = 0; pkt.op = "Following";
    rec.ts = now; followsDirty = true;
    scheduleSave();
  }

  // ---------- 渲染 ----------
  const ARTICLE_SEL = 'article, [data-fl-post="1"]';
  const POST_TEXT_SEL = '[data-testid="tweetText"], div.whitespace-pre-wrap.wrap-anywhere.text-primary';
  const QUOTE_OR_CARD_SEL = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], [id$="-attachments"]';
  const BODY_OR_MEDIA_SEL = `${POST_TEXT_SEL}, ${QUOTE_OR_CARD_SEL}, [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="toolBar"], [id$="-text"], [id$="-counts"]`;
  const ROUTE_IGNORE = new Set(["home", "explore", "notifications", "messages", "i", "settings", "search", "compose", "login", "signup", "tos", "privacy", "intent", "share", "hashtag", "jobs", "lists", "bookmarks", "communities", "premium"]);

  function snowflakeIso(id) {
    if (!id || !/^\d{10,22}$/.test(id)) return null;
    try {
      const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
      return Number.isFinite(ms) && ms > 1288834974657 ? new Date(ms).toISOString() : null;
    } catch {
      return null;
    }
  }

  function linkHandle(a) {
    if (!a || a.origin !== location.origin) return null;
    const m = a.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    if (!m) return null;
    const h = m[1].toLowerCase();
    return ROUTE_IGNORE.has(h) ? null : h;
  }

  function inOwnSub(el, article, sel) {
    if (!el || !el.closest) return false;
    const hit = el.closest(sel);
    return Boolean(hit && hit !== article && (!article || article.contains(hit)));
  }

  function isRetweetShell(art) {
    if (!art) return false;
    const inner = [...art.querySelectorAll(ARTICLE_SEL)].find(
      (child) => child !== art && child.parentElement?.closest(ARTICLE_SEL) === art,
    );
    if (!inner) return false;
    const hasOwnStatus = [...art.querySelectorAll('a[href*="/status/"]')].some(
      (link) => link.closest(ARTICLE_SEL) === art,
    );
    const hasOwnBar = [...art.querySelectorAll('[id$="-counts"], [role="group"], button.x-engagement-button, [data-testid="reply"]')].some(
      (b) => b.closest(ARTICLE_SEL) === art,
    );
    return !hasOwnStatus && !hasOwnBar;
  }

  function isTopPost(a) {
    if (!a || isRetweetShell(a)) return false;
    const parentArt = a.parentElement && a.parentElement.closest(ARTICLE_SEL);
    if (!parentArt) return true;
    return isRetweetShell(parentArt);
  }

  function isSocialBanner(el, article) {
    if (!el || !el.closest) return false;
    if (el.closest('[data-testid="socialContext"]')) return true;
    const art = article || el.closest(ARTICLE_SEL);
    if (!art) return false;
    const re = /(已转帖|已轉帖|已转发|已轉發|reposted|retweeted|pinned|已置顶|已置頂)\s*$/i;
    let cur = el;
    for (let i = 0; i < 4 && cur && cur !== art; i++) {
      if (cur.querySelector && !cur.querySelector('[data-testid="User-Name"], [id$="-author"], time, a[href*="/status/"]')) {
        const txt = (cur.textContent || "").trim();
        if (txt && txt.length < 90 && re.test(txt)) return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function statusAuthorOf(article) {
    if (!article) return null;
    const tid = tweetIdAny(article);
    if (tid && tweetInfo.get(tid)?.author) return tweetInfo.get(tid).author;
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (inOwnSub(a, article, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}`)) continue;
      const m = (a.pathname || "").match(/^\/([A-Za-z0-9_]{1,15})\/status\//i);
      if (m && m[1].toLowerCase() !== "i") return m[1].toLowerCase();
    }
    return null;
  }

  function handleOf(container) {
    if (!container) return null;
    const art = container.closest ? container.closest(ARTICLE_SEL) : null;
    for (const a of container.querySelectorAll('a[href]')) {
      if (inOwnSub(a, art, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}`) || isSocialBanner(a, art)) continue;
      const h = linkHandle(a);
      if (h && a.textContent.trim().toLowerCase().includes("@" + h)) return h;
    }
    for (const sp of container.querySelectorAll("span, div")) {
      if (sp.children.length > 3 || inOwnSub(sp, art, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}`) || isSocialBanner(sp, art)) continue;
      const m = sp.textContent.trim().match(/^@([A-Za-z0-9_]{1,15})$/);
      if (m) return m[1].toLowerCase();
    }
    const sa = statusAuthorOf(art);
    if (sa) return sa;
    for (const a of container.querySelectorAll('a[href]')) {
      if (inOwnSub(a, art, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}`) || isSocialBanner(a, art)) continue;
      if (a.querySelector('img[src*="profile_images"]')) continue;
      const h = linkHandle(a);
      if (h && a.textContent.trim()) return h;
    }
    return null;
  }

  function findUserNameAnchor(article) {
    if (!article) return null;
    const statusAuthor = statusAuthorOf(article);
    const inHeader = (el) => el.closest(ARTICLE_SEL) === article
      && !inOwnSub(el, article, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}, [data-testid="replyingTo"]`)
      && !isSocialBanner(el, article);
    const wrapFor = (el) => {
      const bu = el.closest('div[id^="base-ui-"]');
      if (
        bu && bu !== article
        && !bu.closest('[data-testid="socialContext"]')
        && !bu.querySelector('[data-testid="socialContext"]')
        && !bu.querySelector(POST_TEXT_SEL)
        && !isSocialBanner(bu, article)
      ) {
        const buText = (bu.textContent || "").trim();
        if (!/(已转帖|已轉帖|已转发|已轉發|reposted|retweeted)/i.test(buText)) return bu;
      }
      return el.parentElement;
    };
    const unList = [];
    for (const u of article.querySelectorAll('[data-testid="User-Name"], [id$="-author"]')) {
      if (inHeader(u)) unList.push(u);
    }
    if (unList.length) {
      if (statusAuthor) {
        const matched = unList.find((u) => handleOf(u) === statusAuthor);
        if (matched) return matched;
      }
      return unList[0];
    }
    for (const a of article.querySelectorAll('a[href]')) {
      if (!inHeader(a)) continue;
      const h = linkHandle(a);
      if (!h) continue;
      const txt = a.textContent.trim().toLowerCase();
      if (txt === "@" + h || txt.includes("@" + h)) return wrapFor(a);
    }
    if (statusAuthor) {
      for (const a of article.querySelectorAll('a[href]')) {
        if (!inHeader(a) || a.querySelector('img[src*="profile_images"]')) continue;
        if (linkHandle(a) === statusAuthor) return wrapFor(a);
      }
    }
    for (const sp of article.querySelectorAll("span, div")) {
      if (sp.children.length > 3 || !inHeader(sp)) continue;
      const m = sp.textContent.trim().match(/^@([A-Za-z0-9_]{1,15})$/);
      if (m && (!statusAuthor || m[1].toLowerCase() === statusAuthor)) return wrapFor(sp);
    }
    for (const a of article.querySelectorAll('a[href]')) {
      if (!inHeader(a) || a.querySelector('img[src*="profile_images"]')) continue;
      const h = linkHandle(a);
      if (h && a.textContent.trim()) return wrapFor(a);
    }
    return null;
  }

  function buildBadge(handle, compact) {
    const u = users.get(handle);
    if (!u) return null;
    const stat = stats.get(handle);
    const doms = settings.tags.domain ? P.pickDomains(u.bio, (domScores.get(handle) || {}).s, settings.customDomains) : [];
    const list = P.tags(u, stat, Date.now(), settings, { domain: doms[0] || null });

    const wrap = ownNode(document.createElement("span"));
    wrap.className = "fl-badge";
    wrap.dataset.flHandle = handle;
    // 徽标在名字链接里时,鼠标移上来不应触发 X 自己的资料悬浮卡:
    // 不让这些事件冒泡给 X(它靠这几个事件判断悬停),我们自己的详情卡直接监听徽标。
    for (const ev of ["mouseover", "mouseout", "pointerover", "pointerout", "mousemove", "pointermove"]) {
      wrap.addEventListener(ev, (e) => e.stopPropagation());
    }
    wrap.addEventListener("mouseenter", () => showTip(wrap));
    wrap.addEventListener("mouseleave", hideTip);

    if (settings.showFollowers) {
      const main = document.createElement("span");
      main.className = "fl-main" + (settings.tierColors ? " t" + P.tier(u.followers) : "");
      main.textContent = `${P.fmt(u.followers)} 粉丝`;
      wrap.append(main);
    }
    const risk = P.statusOf(u).risk;
    if (risk >= 1) { const dot = document.createElement("span"); dot.className = "fl-dot r" + risk; dot.setAttribute("aria-hidden", "true"); wrap.append(dot); }

    if (settings.showRatio && u.following > 0) {
      const r = document.createElement("span");
      r.className = "fl-ratio";
      r.textContent = `比 ${P.fmtRatio(P.ratioOf(u))}`;
      wrap.append(r);
    }

    if (!compact) {
      for (const t of list.slice(0, settings.maxTags)) {
        const el = document.createElement("span");
        el.className = "fl-tag " + t.cls;
        el.textContent = t.text;
        if (t.dom) {
          el.dataset.dom = t.dom;
          // 自定义方向没有预设颜色:按名字算一个固定的色相(同一个名字永远同一个颜色)
          if (t.dom.startsWith("custom")) {
            let h = 0;
            for (const ch of t.text) h = (h * 31 + ch.charCodeAt(0)) % 360;
            el.style.background = `hsl(${h}, 62%, 40%)`;
            el.style.color = "#fff";
          }
        }
        wrap.append(el);
      }
    }
    if (!wrap.children.length) return { wrap: null, list };
    return { wrap, list };
  }

  function sigOf(handle, compact) {
    const u = users.get(handle), s = stats.get(handle);
    const d = domScores.get(handle);
    const st = u.st;
    return [u.followers, s ? s.views : 0, u.followedBy, u.iFollow, settingsVer, compact ? 1 : 0, d ? d.n : 0, st ? [st.inter, st.wh ? 1 : 0, st.sens ? 1 : 0, st.blockedBy ? 1 : 0].join("") : ""].join("|");
  }

  // ----- 推文头部:行内 / 单独一行 / 自动 -----
  const placed = new WeakMap();   // User-Name 元素 -> { badge, line, sig }
  const flowTier = new WeakMap(); // article -> 这条推文的流速档位(-1 = 没有),给头像装饰用

  // 头部整行(名字区 + 右侧 Grok / 菜单按钮)。必须包含 User-Name 外部的右侧按钮,绝不能停在 User-Name(蓝V认证按钮)内部。
  function headerRow(un, article) {
    const art = article || (un && un.closest(ARTICLE_SEL));
    let node = un?.parentElement;
    for (let depth = 1; node && node !== art && depth < 6; depth++) {
      const rs = getComputedStyle(node);
      const isRow = (rs.display.includes("flex") && rs.flexDirection.startsWith("row")) || rs.display.includes("grid");
      if (isRow && !node.querySelector(BODY_OR_MEDIA_SEL)) {
        const hasOuterButton = [...node.querySelectorAll('button, [role="button"], [aria-label*="Grok" i], a[href*="grok"], [data-testid="caret"]')].some(
          (b) => !un.contains(b) && !b.closest('a[href*="/status/"]'),
        );
        if (hasOuterButton) return node;
      }
      const parent = node.parentElement;
      if (!parent || parent === art || parent.querySelector(BODY_OR_MEDIA_SEL)) break;
      node = parent;
    }
    const row = un?.parentElement?.parentElement?.parentElement;
    const host = row && row.parentElement;
    if (!row || !host || row === un || un.contains(row) || (art && !art.contains(row))) return null;
    const rs = getComputedStyle(row), hs = getComputedStyle(host);
    const hasOuter = [...row.querySelectorAll('button, [role="button"], [data-testid="caret"]')].some((b) => !un.contains(b));
    return hasOuter && rs.display.includes("flex") && rs.flexDirection.startsWith("row") && (hs.flexDirection === "column" || !hs.display.includes("flex")) ? row : null;
  }

  function verticalSlotAnchor(un, article) {
    const art = article || un.closest(ARTICLE_SEL);
    const row = headerRow(un, art);
    if (row) return row;
    let node = un;
    while (node && node !== art) {
      const parent = node.parentElement;
      if (!parent) break;
      const style = getComputedStyle(parent);
      const isRow = style.display.includes("flex") && style.flexDirection.startsWith("row");
      if (!isRow) return node;
      if (parent === art || parent.querySelector(BODY_OR_MEDIA_SEL)) return node;
      node = parent;
    }
    return null;
  }

  // 名字或 @ID 因为空间不够被省略(...)了吗
  function crowded(un, badge) {
    for (const n of un.querySelectorAll("*")) {
      if (n === badge || badge.contains(n)) continue;
      if (n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 1) return true;
    }
    return false;
  }

  function computeMetaRowMarginTop(row, un, slotAnchor) {
    if (!row || !slotAnchor) return null;
    const sr = slotAnchor.getBoundingClientRect();
    if (!sr.height) return null;
    let textTop = Infinity;
    let textBottom = sr.top;
    for (const n of slotAnchor.querySelectorAll("a, span, time")) {
      if (n.children.length > 0) continue;
      if (n.closest('button, [role="button"], .fl-badge, .fl-rd, .fl-flow, .x-local-interactions, .x-reply-counter')) continue;
      if (!n.textContent || !n.textContent.trim()) continue;
      const r = n.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.height <= 42 && r.bottom <= sr.bottom + 2) {
        if (r.top < textTop) textTop = r.top;
        if (r.bottom > textBottom) textBottom = r.bottom;
      }
    }
    if (textBottom <= sr.top && un) {
      const ur = un.getBoundingClientRect();
      textTop = ur.top;
      textBottom = ur.bottom;
    }
    const textH = Number.isFinite(textTop) ? (textBottom - textTop) : sr.height;
    const targetGap = textH > 28 ? 5 : 1;
    const rr = row.getBoundingClientRect();
    let naturalGap;
    if (rr.height > 0) {
      const curMt = parseFloat(getComputedStyle(row).marginTop) || 0;
      naturalGap = (rr.top - textBottom) - curMt;
    } else {
      const parentGap = row.parentElement ? (parseFloat(getComputedStyle(row.parentElement).rowGap) || 0) : 0;
      const slotMb = parseFloat(getComputedStyle(slotAnchor).marginBottom) || 0;
      naturalGap = (sr.bottom - textBottom) + parentGap + slotMb;
    }
    const mt = Math.max(-16, Math.min(8, Math.round(targetGap - naturalGap)));
    return `${mt}px`;
  }

  function alignMetaRow(row, un, slotAnchor) {
    const v = computeMetaRowMarginTop(row, un, slotAnchor);
    if (v === null) return;
    if (row.style.marginTop !== v) row.style.marginTop = v;
    row.dataset.xAlignVer = String(alignVer);
  }

  function ensureMetaRow(anchor) {
    if (!anchor || !anchor.parentElement) return null;
    const next = anchor.nextElementSibling;
    if (next && next.classList.contains("x-meta-row")) return next;
    const row = document.createElement("div");
    row.className = "x-meta-row";
    anchor.after(row);
    return row;
  }

  function pruneMetaRow(row) {
    if (row && row.classList.contains("x-meta-row") && !row.children.length) row.remove();
  }

  let renderCtx = null;

  function placeBelow(un, badge, preSlotAnchor) {
    const anchor = preSlotAnchor || verticalSlotAnchor(un, un.closest(ARTICLE_SEL));
    if (!anchor) return null;
    const row = ensureMetaRow(anchor);
    if (!row) return null;
    row.append(badge);
    if (renderCtx) renderCtx.metaAligns.push({ row, un, slotAnchor: anchor });
    else alignMetaRow(row, un, anchor);
    return row;
  }

  function decorateTweet(un, preArt, preSlotAnchor) {
    const handle = handleOf(un);
    if (!handle || !users.has(handle)) return;
    const art = preArt || un.closest(ARTICLE_SEL);
    if (art && [...art.querySelectorAll(".fl-badge")].some((b) => isOther(b) && b.closest(ARTICLE_SEL) === art)) {
      const prev = placed.get(un);
      if (prev) {
        const row = prev.line;
        prev.badge.remove();
        if (row) { if (row.classList.contains("x-meta-row")) pruneMetaRow(row); else row.remove(); }
        placed.delete(un);
      }
      return;
    }
    const sig = sigOf(handle, false);
    const rec = placed.get(un);
    if (rec && rec.badge.isConnected && rec.sig === sig) {
      if (rec.line && rec.line.classList.contains("x-meta-row") && rec.line.dataset.xAlignVer !== String(alignVer)) {
        const anchor = preSlotAnchor || rec.line.previousElementSibling || verticalSlotAnchor(un, art);
        if (anchor) {
          if (renderCtx) renderCtx.metaAligns.push({ row: rec.line, un, slotAnchor: anchor });
          else alignMetaRow(rec.line, un, anchor);
        }
      }
      return;
    }
    if (rec) {
      const row = rec.line;
      rec.badge.remove();
      if (row) {
        if (row.classList.contains("x-meta-row")) pruneMetaRow(row);
        else row.remove();
      }
    }

    const built = buildBadge(handle, false);
    if (!built || !built.wrap) {
      if (rec) placed.delete(un);
      return;
    }
    let line = null;
    if (settings.layout === "below") {
      line = placeBelow(un, built.wrap, preSlotAnchor);
      if (!line) un.append(built.wrap);
    } else {
      un.append(built.wrap);
      // 自动:放进去之后名字被挤省略了,就挪到下一行(只判断这一次,不来回挪)
      const corner = art && art.querySelector(".fl-flow-c");
      const hitsCorner = corner && built.wrap.getBoundingClientRect().right > corner.getBoundingClientRect().left && built.wrap.getBoundingClientRect().left < corner.getBoundingClientRect().right;
      if (settings.layout === "auto" && (crowded(un, built.wrap) || hitsCorner)) line = placeBelow(un, built.wrap, preSlotAnchor);
    }
    placed.set(un, { badge: built.wrap, line, sig });
  }

  // ----- 关注 / 粉丝列表里的用户行 -----
  function decorateCell(cell, anchor) {
    const handle = handleOf(cell);
    if (!handle || !users.has(handle)) return;
    const compact = !!cell.closest('[data-testid="sidebarColumn"]');
    const sig = sigOf(handle, compact);
    const old = cell.querySelector(".fl-badge");
    if (old && old.dataset.flHandle === handle && old.dataset.flSig === sig) return;
    if (old) old.remove();
    const built = buildBadge(handle, compact);
    if (!built) return;
    if (built.wrap) {
      built.wrap.dataset.flSig = sig;
      if (anchor) anchor.append(built.wrap);
    }
    cell.classList.toggle("fl-dim", settings.dimLowQuality && P.shouldDim(built.list));
  }

  // ----- 推文流速 & 底部浏览量 -----
  function isOwnStatusLink(article, a) {
    return a && a.closest(ARTICLE_SEL) === article
      && !inOwnSub(a, article, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}`);
  }

  const artTidCache = new WeakMap();

  function cachedTweetId(article) {
    const c = artTidCache.get(article);
    if (c && c.link && c.link.isConnected && article.contains(c.link) && c.link.getAttribute("href") === c.href) {
      return c.id;
    }
    return null;
  }

  function rememberTweetId(article, link, id) {
    if (article && link && id) artTidCache.set(article, { link, href: link.getAttribute("href"), id });
    return id;
  }

  function tweetIdAny(article) {
    if (!article) return null;
    const hit = cachedTweetId(article);
    if (hit) return hit;
    const extractId = (a) => a.getAttribute("href")?.match(/\/status\/(\d+)/)?.[1] || null;
    const links = [...article.querySelectorAll('a[href*="/status/"]')].filter((a) => isOwnStatusLink(article, a));
    const preferred = links.find((a) => a.matches('[id$="-time"], .x-link.inline-flex.w-fit') || a.querySelector("time"));
    if (preferred) {
      const id = extractId(preferred);
      if (id) return rememberTweetId(article, preferred, id);
    }
    const exact = links.find((a) => /^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/\d+\/?$/i.test(a.pathname || a.getAttribute("href") || ""));
    if (exact) {
      const id = extractId(exact);
      if (id) return rememberTweetId(article, exact, id);
    }
    for (const a of links) { const id = extractId(a); if (id) return rememberTweetId(article, a, id); }
    const urlId = location.pathname.match(/\/status\/(\d+)/)?.[1];
    if (urlId && isTopPost(article)) {
      if (article.querySelector('a[href*="/analytics"], [id$="-counts"], [role="group"], time, [data-testid="tweetText"], div.whitespace-pre-wrap.wrap-anywhere.text-primary')) {
        return urlId;
      }
    }
    return null;
  }

  function tweetIdOf(article) {
    const hit = cachedTweetId(article);
    if (hit && tweetInfo.has(hit)) return hit;
    const idOf = (a) => { const m = a.getAttribute("href")?.match(/\/status\/(\d+)/); return m && tweetInfo.has(m[1]) ? m[1] : null; };
    const links = [...article.querySelectorAll('a[href*="/status/"]')].filter((a) => isOwnStatusLink(article, a));
    const preferred = links.find((a) => a.matches('[id$="-time"], .x-link.inline-flex.w-fit') || a.querySelector("time"));
    if (preferred) {
      const id = idOf(preferred);
      if (id) return rememberTweetId(article, preferred, id);
    }
    for (const a of links) { const id = idOf(a); if (id) return rememberTweetId(article, a, id); }
    const urlId = location.pathname.match(/\/status\/(\d+)/)?.[1];
    if (urlId && tweetInfo.has(urlId) && isTopPost(article)) {
      if (article.querySelector('a[href*="/analytics"], [id$="-counts"], [role="group"], time, [data-testid="tweetText"], div.whitespace-pre-wrap.wrap-anywhere.text-primary')) {
        return urlId;
      }
    }
    return null;
  }

  function findGrokButton(article, row, un, preBar) {
    if (!article) return null;
    const bar = preBar !== undefined ? preBar : findActionBar(article);
    let artRect = null;
    let maxBottom = 0;
    const ensureRects = () => {
      if (artRect) return;
      artRect = article.getBoundingClientRect();
      const unRect = un ? un.getBoundingClientRect() : null;
      maxBottom = unRect && unRect.height > 0 ? unRect.bottom + 48 : artRect.top + 110;
    };
    const inOwnHeader = (el) => {
      if (el.closest(ARTICLE_SEL) !== article) return false;
      if (inOwnSub(el, article, `${QUOTE_OR_CARD_SEL}, ${POST_TEXT_SEL}, [role="group"], [id$="-counts"]`)) return false;
      if (bar && (bar === el || bar.contains(el))) return false;
      if (un && un.contains(el)) return false;
      if (el.closest('a[href*="/status/"]')) return false;
      if (row) return row.contains(el);
      ensureRects();
      const r = el.getBoundingClientRect();
      if (maxBottom > 0 && r.top > maxBottom) return false;
      return true;
    };
    const scope = row || article;
    for (const btn of scope.querySelectorAll('button, [role="button"], a[href*="grok" i]')) {
      if (!inOwnHeader(btn) || isOurs(btn)) continue;
      if (!row) {
        const rect = btn.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
      }
      const aria = [
        btn.getAttribute("aria-label") || "",
        btn.getAttribute("title") || "",
        btn.getAttribute("data-testid") || "",
        btn.getAttribute("href") || "",
        btn.querySelector("title")?.textContent || "",
      ].join(" ");
      const txt = btn.textContent?.trim() || "";
      if (/\bgrok\b|解释|解析|总结|ask\s*ai|问\s*ai/i.test(aria) || /^(?:AI|Grok)$/i.test(txt)) {
        return btn;
      }
    }
    const more = [...scope.querySelectorAll('[data-testid="caret"], button[data-slot="xds-menu-trigger"], button[aria-label*="More" i], button[aria-label*="更多"], button[aria-haspopup="menu"]')]
      .find((el) => inOwnHeader(el) && !isOurs(el));
    if (more) {
      const btns = [...scope.querySelectorAll('button, [role="button"]')].filter((b) => {
        if (isOurs(b) || !inOwnHeader(b)) return false;
        if (row) return true;
        ensureRects();
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top <= artRect.top + 120;
      });
      const idx = btns.indexOf(more);
      if (idx > 0) {
        const candidate = btns[idx - 1];
        const label = (candidate.getAttribute("aria-label") || "") + " " + (candidate.getAttribute("title") || "");
        if (!/mute|静音|靜音|关闭声音|follow|关注|關注|subscribe|订阅|verified|认证/i.test(label)
            && (row || Math.abs(candidate.getBoundingClientRect().top - more.getBoundingClientRect().top) <= 24)) {
          return candidate;
        }
      }
      return more;
    }
    return null;
  }

  const VIEW_RX = /(\d[\d.,]*(?:\s*[KkMm万wW])?)\s*(?:views?|次\s*观看|次\s*觀看|次\s*浏览|次\s*查看|观看|觀看|浏览|查看)/i;
  const viewsDomMiss = new WeakMap();

  function viewsFromDom(article) {
    if (!article) return null;
    const missAt = viewsDomMiss.get(article);
    if (missAt && Date.now() - missAt < 2500) return null;
    for (const el of article.querySelectorAll('[id$="-counts"], [role="group"][aria-label], [data-engagement-action="generic"] button, a[href*="/analytics"], button[aria-label], button.x-engagement-button')) {
      if (el.closest(ARTICLE_SEL) !== article || el.closest(QUOTE_OR_CARD_SEL)) continue;
      const aria = el.getAttribute("aria-label") || "";
      if (/^(?:视频|video|图片|image|媒体|media)$/i.test(aria.trim())) continue;
      const txt = (el.textContent || "").trim();
      const raw = [aria, txt].filter(Boolean).join(" | ");
      const m = raw.match(VIEW_RX);
      const parsed = m && P.parseCount(m[1]);
      if (parsed !== null) return parsed;
      const isAnalyticsBtn = el.matches('a[href*="/analytics"], [data-engagement-action="generic"], [data-engagement-action="generic"] button')
        || (/view|analytics|观看|觀看|浏览|查看|分析/i.test(aria) && !/reply|repost|retweet|like|bookmark|share|回复|转帖|转发|点赞|喜欢|书签|分享/i.test(aria));
      if (isAnalyticsBtn && txt) {
        const direct = P.parseCount(txt);
        if (direct !== null) return direct;
      }
    }
    if (location.pathname.includes("/status/")) {
      for (const el of article.querySelectorAll("a, span, div")) {
        if (el.closest(ARTICLE_SEL) !== article || el.closest(QUOTE_OR_CARD_SEL) || el.closest(POST_TEXT_SEL)) continue;
        if (el.querySelector("article")) continue;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t || t.length > 80) continue;
        const m = t.match(/(?:^|[·•|\s])(\d[\d.,]*(?:\s*[KkMm万wW])?)\s*(?:次?\s*观看|次?\s*觀看|次?\s*浏览|次?\s*查看|views?)(?:\b|$)/i);
        const parsed = m && P.parseCount(m[1]);
        if (parsed !== null) return parsed;
      }
    }
    viewsDomMiss.set(article, Date.now());
    return null;
  }

  function createdAtFromDom(article, id) {
    const timeEl = [...article.querySelectorAll("time[datetime]")].find((t) => t.closest(ARTICLE_SEL) === article && !t.closest(QUOTE_OR_CARD_SEL));
    return timeEl?.getAttribute("datetime") || snowflakeIso(id);
  }

  function fmtGrokViews(views) {
    return views < 10000 ? views.toLocaleString() : P.fmt(views);
  }

  function findActionBar(article) {
    if (!article) return null;
    const byId = [...article.querySelectorAll('[id$="-counts"]')].find(
      (el) => el.closest(ARTICLE_SEL) === article && !inOwnSub(el, article, QUOTE_OR_CARD_SEL),
    );
    if (byId) return byId;
    for (const g of article.querySelectorAll('[role="group"]')) {
      if (g.closest(ARTICLE_SEL) !== article || inOwnSub(g, article, QUOTE_OR_CARD_SEL)) continue;
      if (g.querySelector('[data-engagement-action], button.x-engagement-button, [data-testid="like"], [data-testid="reply"]')) return g;
    }
    const eng = [...article.querySelectorAll('button.x-engagement-button')].find(
      (b) => b.closest(ARTICLE_SEL) === article && !inOwnSub(b, article, QUOTE_OR_CARD_SEL),
    );
    if (!eng) return null;
    let bar = eng.parentElement;
    while (bar && bar !== article && bar.querySelectorAll('button.x-engagement-button').length < 3) {
      bar = bar.parentElement;
    }
    return bar && bar !== article ? bar : eng.parentElement;
  }

  function directBarChild(bar, node) {
    let cur = node;
    while (cur && cur.parentElement && cur.parentElement !== bar) cur = cur.parentElement;
    return cur?.parentElement === bar ? cur : null;
  }

  function applyCachedBarStyle(chip, st) {
    if (st.fontFamily) chip.style.fontFamily = st.fontFamily;
    if (st.fontSize) chip.style.fontSize = st.fontSize;
    if (st.fontWeight) chip.style.fontWeight = st.fontWeight;
    if (st.lineHeight) chip.style.lineHeight = st.lineHeight;
    if (st.letterSpacing && st.letterSpacing !== "normal") chip.style.letterSpacing = st.letterSpacing;
    if (st.color) chip.style.setProperty("--fl-view-color", st.color);
    const ownSvg = chip.querySelector("svg");
    if (ownSvg && st.svgSize) {
      ownSvg.setAttribute("width", String(st.svgSize));
      ownSvg.setAttribute("height", String(st.svgSize));
      ownSvg.style.width = `${st.svgSize}px`;
      ownSvg.style.height = `${st.svgSize}px`;
    }
    chip.dataset.flStyled = "num";
  }

  function syncViewStyleFromBar(bar, chip) {
    if (chip.dataset.flStyled === "num") return;
    if (barStyleCache && barStyleCache.dark === darkCache) {
      applyCachedBarStyle(chip, barStyleCache);
      return;
    }
    const siblings = [...bar.querySelectorAll('button.x-engagement-button, [data-engagement-action] button, [role="button"]')]
      .filter((b) => !isOurs(b) && b.getClientRects().length);
    if (!siblings.length) return;
    const isToggled = (b) => {
      const tid = (b.getAttribute("data-testid") || "").toLowerCase();
      if (tid === "unlike" || tid === "unretweet" || tid === "removebookmark") return true;
      return b.getAttribute("aria-pressed") === "true";
    };
    const neutralSiblings = siblings.filter((b) => !isToggled(b));
    const pool = neutralSiblings.length ? neutralSiblings : siblings;
    const replyBtn = pool.find((b) => b.matches('[data-engagement-action="reply"], [data-testid="reply"]') || b.closest('[data-engagement-action="reply"]'));
    const numBtn = pool.find((b) => /\d/.test(b.textContent || "")) || replyBtn;
    const refBtn = replyBtn || numBtn || pool[0];
    const mode = numBtn ? "num" : "btn";
    if (chip.dataset.flStyled === mode) return;
    const textEl = (numBtn && [...numBtn.querySelectorAll("span, div")].find((el) => !el.children.length && /\d/.test(el.textContent || "")))
      || [...refBtn.querySelectorAll("span, div")].find((el) => !el.children.length && /\d/.test(el.textContent || ""))
      || refBtn.querySelector("span")
      || refBtn;
    const cs = getComputedStyle(textEl);
    const bcs = getComputedStyle(refBtn);
    const col = cs.color || bcs.color;
    const refSvg = refBtn.querySelector("svg");
    let svgSize = 18;
    if (refSvg) {
      const r = refSvg.getBoundingClientRect();
      svgSize = r.width >= 14 && r.width <= 22 ? Math.round(r.width * 10) / 10 : 18;
    }
    const st = {
      dark: darkCache,
      fontFamily: cs.fontFamily || "",
      fontSize: cs.fontSize || "",
      fontWeight: cs.fontWeight || "",
      lineHeight: cs.lineHeight || "",
      letterSpacing: cs.letterSpacing || "",
      color: col && col !== "rgba(0, 0, 0, 0)" && col !== "transparent" ? col : "",
      svgSize,
    };
    applyCachedBarStyle(chip, st);
    chip.dataset.flStyled = mode;
    if (mode === "num") barStyleCache = st;
  }

  function warmBarStyle(bar) {
    if (!bar || (barStyleCache && barStyleCache.dark === darkCache)) return;
    const siblings = [...bar.querySelectorAll('button.x-engagement-button, [data-engagement-action] button, [role="button"]')]
      .filter((b) => !isOurs(b) && b.getClientRects().length);
    if (!siblings.length) return;
    const isToggled = (b) => {
      const tid = (b.getAttribute("data-testid") || "").toLowerCase();
      if (tid === "unlike" || tid === "unretweet" || tid === "removebookmark") return true;
      return b.getAttribute("aria-pressed") === "true";
    };
    const neutralSiblings = siblings.filter((b) => !isToggled(b));
    const pool = neutralSiblings.length ? neutralSiblings : siblings;
    const replyBtn = pool.find((b) => b.matches('[data-engagement-action="reply"], [data-testid="reply"]') || b.closest('[data-engagement-action="reply"]'));
    const numBtn = pool.find((b) => /\d/.test(b.textContent || "")) || replyBtn;
    const refBtn = replyBtn || numBtn || pool[0];
    const textEl = (numBtn && [...numBtn.querySelectorAll("span, div")].find((el) => !el.children.length && /\d/.test(el.textContent || "")))
      || [...refBtn.querySelectorAll("span, div")].find((el) => !el.children.length && /\d/.test(el.textContent || ""))
      || refBtn.querySelector("span")
      || refBtn;
    const cs = getComputedStyle(textEl);
    const bcs = getComputedStyle(refBtn);
    const col = cs.color || bcs.color;
    const refSvg = refBtn.querySelector("svg");
    let svgSize = 18;
    if (refSvg) {
      const r = refSvg.getBoundingClientRect();
      svgSize = r.width >= 14 && r.width <= 22 ? Math.round(r.width * 10) / 10 : 18;
    }
    if (numBtn) {
      barStyleCache = {
        dark: darkCache,
        fontFamily: cs.fontFamily || "",
        fontSize: cs.fontSize || "",
        fontWeight: cs.fontWeight || "",
        lineHeight: cs.lineHeight || "",
        letterSpacing: cs.letterSpacing || "",
        color: col && col !== "rgba(0, 0, 0, 0)" && col !== "transparent" ? col : "",
        svgSize,
      };
    }
  }

  function decorateGrokViews(article, preBar) {
    const allViews = [...article.querySelectorAll(".fl-grok-views")];
    const old = allViews.find(isMine) || allViews.find((n) => !n.dataset.flOwner);
    if (allViews.some(isOther)) { if (old) old.remove(); return; }
    if (!settings.enabled || settings.grokViews === false) { if (old) old.remove(); return; }
    const id = tweetIdAny(article);
    // 稳态零重排快路径:同一条推文、相同浏览量且已套用样式时直接跳过 DOM 查询和布局读取
    if (old && old.isConnected && old.dataset.flStyled === "num" && id && old.dataset.flTid === id) {
      const cachedInfo = tweetInfo.get(id);
      if (cachedInfo && String(cachedInfo.views) === old.dataset.flViews) return;
    }
    const bar = preBar !== undefined ? preBar : findActionBar(article);
    if (!bar) { if (old) old.remove(); return; }
    const noNativeKey = id || "1";
    if (bar.dataset.flNoNative !== noNativeKey) {
      const nativeCandidates = [...bar.querySelectorAll('[data-engagement-action="generic"] button, a[href*="/analytics"], button[aria-label*="次观看"], button[aria-label*="views" i], button[aria-label*="次查看"]')].filter((el) => !isOurs(el) && /\d/.test(el.textContent?.trim() || ""));
      if (nativeCandidates.length && nativeCandidates.some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })) {
        if (old) old.remove();
        return;
      }
      bar.dataset.flNoNative = noNativeKey;
    }

    const info = id && tweetInfo.get(id);
    const views = info && typeof info.views === "number" && info.views > 0 ? info.views : (viewsFromDom(article) ?? (info ? info.views : null));
    if (views === null || views === undefined) { if (old) old.remove(); return; }
    const text = fmtGrokViews(views);
    if (old && old.isConnected && old.parentElement === bar && old.dataset.flViews === String(views)) {
      if (id) old.dataset.flTid = id;
      if (barStyleCache && barStyleCache.dark === darkCache) applyCachedBarStyle(old, barStyleCache);
      else if (renderCtx) renderCtx.viewStyles.push([bar, old]);
      else syncViewStyleFromBar(bar, old);
      return;
    }

    const chip = ownNode(old || document.createElement("span"));
    chip.className = "fl-grok-views";
    chip.dataset.flViews = String(views);
    if (id) chip.dataset.flTid = id;
    chip.dataset.flStyled = "";
    chip.title = `浏览量：${views.toLocaleString()} 次`;
    chip.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"/></svg><span>${esc(text)}</span>`;
    if (barStyleCache && barStyleCache.dark === darkCache) applyCachedBarStyle(chip, barStyleCache);

    const bookmark = bar.querySelector('[data-engagement-action="bookmark"], [data-testid="bookmark"], [data-testid="removeBookmark"], button[aria-label*="Bookmark" i], button[aria-label*="书签"], button[aria-label*="書籤"]');
    const bookmarkSlot = bookmark && directBarChild(bar, bookmark);
    const like = bar.querySelector('[data-engagement-action="like"], [data-testid="like"], [data-testid="unlike"], button[aria-label*="Like" i], button[aria-label*="点赞"], button[aria-label*="喜欢"], button[aria-label*="喜爱"], button[aria-label*="贊"], button[aria-label*="赞"]');
    const likeSlot = like && directBarChild(bar, like);

    if (likeSlot) {
      if (likeSlot.nextElementSibling !== chip) likeSlot.after(chip);
    } else if (bookmarkSlot) {
      if (bookmarkSlot.previousElementSibling !== chip) bookmarkSlot.before(chip);
    } else if (bar.children.length >= 2) {
      const slot = bar.children[bar.children.length - 2];
      if (slot.previousElementSibling !== chip) slot.before(chip);
    } else if (chip.parentElement !== bar) {
      bar.append(chip);
    }
    if (chip.dataset.flStyled !== "num") {
      if (renderCtx) renderCtx.viewStyles.push([bar, chip]);
      else syncViewStyleFromBar(bar, chip);
    }
  }

  // 别的插件的流速标。SoPilot 在时间线上是挂在 article 下的绝对定位浮层,在推文详情页上却是 position: static、
  // 直接嵌在标题行里,所以不能靠"绝对定位 + article 直接子元素"来找,要按它自己的标识找,不管它在哪。
  const FOREIGN_SEL = '[class*="sopilot-x-velocity-host"], [class*="xvm-badge"]';
  function findForeignChip(article) {
    const ar = article.getBoundingClientRect();
    for (const el of article.querySelectorAll(FOREIGN_SEL)) {
      if (isOurs(el)) continue;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;                                 // display:none 的(没数据的推文)不算
      if (r.right <= ar.left || r.left >= ar.right || r.bottom <= ar.top || r.top >= ar.bottom) continue;   // 得真的落在这条推文范围内
      return el;
    }
    return null;
  }

  // 压在头部这一行右边的"别人的东西":别人的流速标 + 其它绝对定位的浮层。
  function headerOverlays(article, row) {
    const rowRect = row.getBoundingClientRect();
    const out = [];
    const foreign = findForeignChip(article);
    if (foreign) out.push(foreign);
    for (const el of article.children) {
      if (el.contains(row) || isOurs(el) || el === foreign || (foreign && el.contains(foreign))) continue;   // 自己的元素不算"别人的浮层"
      const pos = getComputedStyle(el).position;
      if (pos !== "absolute" && pos !== "fixed") continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom <= rowRect.top || r.top >= rowRect.bottom) continue;
      if (r.right <= rowRect.left || r.left >= rowRect.right) continue;   // 横向也要真的压在这一行上
      out.push(el);
    }
    return out;
  }

  // 固定放头部时:让到浮层的左边,不盖也不被盖
  function avoidOverlays(chip, article, row, menu) {
    const menuLeft = menu.getBoundingClientRect().left;
    let gap = 8;
    for (const el of headerOverlays(article, row)) gap = Math.max(gap, menuLeft - el.getBoundingClientRect().left + 6);
    const v = Math.round(gap) + "px";
    if (chip.style.marginRight !== v) chip.style.marginRight = v;
  }

  // 页面底色:body 的背景;是透明的就看 html 的;还是透明就用白色。角落标要用它当底色才盖得住别人的标。
  function pageBg() {
    for (const el of [document.body, document.documentElement]) {
      const bg = getComputedStyle(el).backgroundColor;
      if (bg && !/^rgba\(.*,\s*0\)$/.test(bg) && bg !== "transparent") return bg;
    }
    return "#fff";
  }



  // 图标单独包一层(动效要让图标单独抖动),其余是文字
  function setChip(chip, text, emoji) {
    chip.textContent = "";
    if (chip.classList.contains("fl-fx")) {      // 动效的渐变层(放在最底下,不挡文字)
      const bg = document.createElement("span");
      bg.className = "fl-fxbg";
      chip.append(bg);
    }
    const e = document.createElement("span");
    e.className = "fl-emo";
    e.textContent = emoji;
    chip.append(e, document.createTextNode(text.slice(emoji.length)));
  }
  const fmtAge = (h) => (h < 1 ? Math.round(h * 60) + " 分钟" : h < 48 ? h.toFixed(1) + " 小时" : Math.round(h / 24) + " 天");

  const flowRechecked = new WeakSet();   // 每条推文只在放好后复查一次位置
  const flowCardData = new WeakMap();    // article -> 悬停信息卡要用的数据(芯片和头像特效共用)

  // 从详细到简略的几档写法(d = 标上显示的内容:图标、档名、倍数文字)
  function flowLevels(place, d, arrow) {
    const full = `${d.emoji} ${d.name} ${d.text}${arrow}`;
    return place !== "b"
      ? [{ t: full }, { t: `${d.emoji} ${d.text}${arrow}` }, { t: `${d.emoji}${arrow}` }]
      : [{ t: `${d.emoji} ${d.text}${arrow}` }, { t: `${d.emoji}${arrow}` }, { t: d.emoji }];
  }

  // 悬停信息卡:鼠标放到流速标、头像上的小图标时,立刻显示这条推文的流速信息(不用等浏览器原生提示的 1 秒延迟)
  function flowCardHtml(d) {
    const { flow, trend, views, usual } = d;
    const isHour = settings && settings.flowUnit === "hour";
    const MOOD = ["刚冒头", "有人在看", "势头不错", "正在升温", "全面爆发"];
    const rows = [];
    if (isHour) {
      rows.push(["每小时被看", `<b>${flow.rate >= 10 ? Math.round(flow.rate).toLocaleString() : flow.rate.toFixed(1)} 次</b>`]);
    } else {
      rows.push(["每分钟被看", `<b>${flow.rate / 60 >= 10 ? Math.round(flow.rate / 60) : (flow.rate / 60).toFixed(1)} 次</b>`]);
    }
    rows.push(["累计被看", Number(views).toLocaleString() + " 次"]);
    rows.push(["已发出", fmtAge(flow.ageH)]);
    if (usual) {
      const x = views / usual.median;
      const t = x >= 10 ? Math.round(x) : x.toFixed(1).replace(/\.0$/, "");
      rows.push(["比 TA 平时", flow.ageH < 24 ? `<b>已是 ${t} 倍</b>(还在涨)` : `<b>${t} 倍</b>`]);
    }
    if (trend) {
      const recentVal = isHour ? trend.recent : trend.recent / 60;
      const recentStr = recentVal >= 10 ? Math.round(recentVal).toLocaleString() : recentVal.toFixed(1);
      const unitStr = isHour ? "次/小时" : "次/分钟";
      rows.push(["近段走势", `约 ${recentStr} ${unitStr} ${trend.dir === "up" ? '<span class="up">↗ 越传越快</span>' : trend.dir === "down" ? '<span class="down">↘ 慢下来了</span>' : "和全程差不多"}`]);
    }
    const scale = isHour
      ? `<div class="fl-tip-r"><span>速度刻度</span><b style="font-weight:400;font-size:11.5px">🌱&lt;18 🍃&lt;90 🌊&lt;480 🔥&lt;2.4k 🌋≥2.4k(次/小时)</b></div>`
      : `<div class="fl-tip-r"><span>速度刻度</span><b style="font-weight:400;font-size:11.5px">🌱&lt;0.3 🍃&lt;1.5 🌊&lt;8 🔥&lt;40 🌋≥40(次/分钟)</b></div>`;
    const notes = [
      "速度 = 累计被看 ÷ 已发出的时长",
      usual ? `“TA 平时” = 这位作者发出一天以上的 ${usual.n} 条推文,浏览量的中位数` : "",
      flow.fresh ? "刚发出来,数字还会变" : flow.old ? "发出已久,这是整段时间的平均值" : "",
    ].filter(Boolean);
    return `<div class="fl-tip-h">${flow.emoji} ${flow.name} · ${MOOD[flow.tier] || ""}</div>` + rows.map(([k, v]) => `<div class="fl-tip-r"><span>${k}</span><b>${v}</b></div>`).join("") + scale + notes.map((n) => `<div class="fl-tip-n">${n}</div>`).join("");
  }

  // 悬停时才算"TA 平时的水平",平时不花时间
  function withUsual(d) {
    const ai = authorTweets.get(d.author);
    return { ...d, usual: ai ? P.usualViews([...ai.values()], d.id, Date.now()) : null };
  }

  function bindFlowHover(el, article) {
    if (el.dataset.flHover) return;
    el.dataset.flHover = "1";
    el.addEventListener("mouseenter", () => { const d = flowCardData.get(article); if (d && settings.hoverCard) placeTip(el, flowCardHtml(withUsual(d))); });
    el.addEventListener("mouseleave", hideTip);
  }

  // 贴靠:流速标放在头部时,让它的右边缘紧贴头部右边"看得见的"按钮(Grok、菜单、Boost),上下和这个按钮居中对齐。
  // 不依赖 X 的容器结构:直接量按钮的实际位置,再用相对偏移(position:relative; left / top)挪过去。相对偏移不影响布局。
  // 注意要跳过 visibility:hidden 的按钮:被我们隐藏的别家流速标仍然占着位置,不能拿它当对齐目标。
  // X 的头部按钮是陆续渲染出来的、评论区的节点还会被回收复用,所以不只放好后量几次:watchAlign 会盯着头部,变了就重新对齐。
  function computeSnapRight(chip, preArt, preUn, preRow) {
    if (!chip || !chip.isConnected || chip.dataset.flPlace === "b") return null;
    if (settings.flowPos === "header" && !settings.hideForeign) return null;
    const art = preArt || chip.closest(ARTICLE_SEL);
    const un = preUn || (art && findUserNameAnchor(art));
    if (!un || chip.parentElement === un || un.contains(chip)) return null;
    const row = preRow !== undefined ? preRow : headerRow(un, art);
    const cr = chip.getBoundingClientRect();
    const leftBlock = row?.firstElementChild && row.firstElementChild.contains(un) ? row.firstElementChild : un;
    const unLeft = un.getBoundingClientRect().left;
    let unTextRight = leftBlock.getBoundingClientRect().left;
    let nameTop = Infinity, nameBottom = -Infinity;
    for (const n of leftBlock.querySelectorAll('a, span, time')) {
      if (n.children.length > 0) continue;
      if (n.closest('.fl-badge, .fl-flow, .fl-rd')) continue;
      const r = n.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        if (r.right > unTextRight) unTextRight = r.right;
        if (r.height <= 28 && r.top < nameTop) nameTop = r.top;
        if (r.height <= 28 && r.top <= nameTop + 24 && r.bottom > nameBottom) nameBottom = r.bottom;
      }
    }
    let L = Infinity, ref = null, refEl = null;
    const btnScope = row || art;
    for (const b of btnScope.querySelectorAll('button, [role="button"], .fl-grok-views')) {
      if (chip.contains(b) || un.contains(b)) continue;
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height || r.top < cr.top - 22 || r.top > cr.bottom + 22 || r.left <= unLeft + 60) continue;
      if (r.left >= L) continue;
      const cs = getComputedStyle(b);
      if (cs.visibility === "hidden" || cs.opacity === "0" || cs.display === "none") continue;
      L = r.left; ref = r; refEl = b;
    }
    if (L === Infinity) return null;
    const svg = refEl?.querySelector('svg');
    const sr = svg ? svg.getBoundingClientRect() : null;
    const visLeft = sr && sr.width > 0 && sr.height > 0 && sr.left >= ref.left && sr.right <= ref.right ? sr.left : ref.left;
    const visCenterY = sr && sr.width > 0 && sr.height > 0 ? sr.top + sr.height / 2 : ref.top + ref.height / 2;
    const authorCenterY = nameTop < nameBottom ? (nameTop + nameBottom) / 2 : visCenterY;
    const targetY = Math.abs(visCenterY - authorCenterY) <= 6 ? (visCenterY + authorCenterY) / 2 : authorCenterY;
    const targetRight = Math.max(visLeft - 8, ref.left - 4);
    let dx = Math.round(targetRight - cr.right);
    if (Math.abs(dx) <= 2 || dx > 900 || dx < -900) dx = 0;
    if (dx && cr.left + dx < unTextRight + 6) dx = 0;
    if (Math.abs(dx) <= 2) dx = 0;
    let dy = Math.round(targetY - (cr.top + cr.height / 2));
    if (Math.abs(dy) <= 1 || Math.abs(dy) > 24) dy = 0;
    return { chip, dx, dy, art, un, ref };
  }

  function applySnapRight(res) {
    if (!res) return;
    const { chip, dx, dy, art, un, ref } = res;
    if (dx || dy) {
      chip.style.position = "relative";
      if (dx) chip.style.left = `${(parseFloat(chip.style.left) || 0) + dx}px`;
      if (dy) chip.style.top = `${(parseFloat(chip.style.top) || 0) + dy}px`;
    }
    if (settings.debug) selfCheck(chip, art, un, ref);
  }

  function snapRight(chip) {
    applySnapRight(computeSnapRight(chip));
  }

  // 自检(只在开了"调试条"时):对齐之后量一遍,左右应该是 8px、上下应该居中;还对不上就把头部结构摘要记下来,设置里可以复制发给我
  function selfCheck(chip, art, un, ref) {
    const c = chip.getBoundingClientRect(), gap = Math.round(ref.left - c.right), dyc = Math.round(ref.top + ref.height / 2 - (c.top + c.height / 2));
    if (Math.abs(gap - 8) <= 4 && Math.abs(dyc) <= 2) return;
    const row = headerRow(un, art);
    const sk = (e, d) => ({ t: e.tagName.toLowerCase() + (e.getAttribute("data-testid") ? "#" + e.getAttribute("data-testid") : "") + (e.getAttribute("role") ? "[" + e.getAttribute("role") + "]" : ""), r: [Math.round(e.getBoundingClientRect().left), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().width), Math.round(e.getBoundingClientRect().height)], c: d > 0 ? [...e.children].slice(0, 8).map((k) => sk(k, d - 1)) : undefined });
    const rec = { at: new Date().toISOString(), path: location.pathname, gap, dy: dyc, chip: [Math.round(c.left), Math.round(c.top), Math.round(c.width), Math.round(c.height)], row: row ? sk(row, 3) : null };
    console.warn("[X 蓝V增长台] 位置对不上", rec);
    if (storage) storage.get("fl_diag").then((o) => storage.set({ fl_diag: [...(o.fl_diag || []), rec].slice(-10) }));
  }

  // 盯着头部:全页共用一个 ResizeObserver,避免给每条推文单独新建 ResizeObserver + MutationObserver
  const alignWatched = new WeakSet();
  const rowToArt = new WeakMap();
  const alignQueue = new Set();
  let alignRaf = 0;
  function queueAlign(art) {
    if (!art) return;
    alignQueue.add(art);
    if (alignRaf) return;
    alignRaf = requestAnimationFrame(() => {
      alignRaf = 0;
      const snaps = [];
      for (const a of alignQueue) {
        const c = a.isConnected && a.querySelector(".fl-flow");
        if (c) snaps.push(computeSnapRight(c, a));
      }
      alignQueue.clear();
      for (const s of snaps) applySnapRight(s);
    });
  }
  const headerRO = new ResizeObserver((entries) => {
    for (const e of entries) {
      const art = rowToArt.get(e.target);
      if (art && art.isConnected) queueAlign(art);
      else if (!e.target.isConnected) headerRO.unobserve(e.target);
    }
  });
  function watchAlign(art, row) {
    if (!row || alignWatched.has(row)) return;
    alignWatched.add(row);
    rowToArt.set(row, art);
    headerRO.observe(row);
  }

  function decorateFlow(article, meta) {
    const allFlows = [...article.querySelectorAll(".fl-flow")];
    const old = allFlows.find(isMine) || allFlows.find((n) => !n.dataset.flOwner);
    if (allFlows.some(isOther)) { if (old) old.remove(); return; }
    const id = tweetIdOf(article) || tweetIdAny(article);
    const gqlInfo = id && tweetInfo.get(id);
    const domViews = !gqlInfo || !(gqlInfo.views > 0) ? viewsFromDom(article) : null;
    const views = gqlInfo && gqlInfo.views > 0 ? gqlInfo.views : domViews;
    const createdAt = gqlInfo?.createdAt || createdAtFromDom(article, id);
    const info = views >= 1 && createdAt
      ? { views, createdAt, author: gqlInfo?.author || handleOf(article), obs: gqlInfo?.obs || [] }
      : null;
    const author = info && info.author && users.get(info.author);
    // 所有档位、所有年龄(1 分钟 ~ 30 天)的推文都显示,和别人的流速插件对齐;不再藏任何一档
    const flow = settings.flow && info ? P.flowOf(info, author ? author.followers : 0, Date.now(), settings.flowMode) : null;
    if (!flow) {
      flowTier.set(article, -1);
      if (old) old.remove();
      if (article.classList.contains("fl-has-flow")) article.classList.remove("fl-has-flow");
      flowCardData.delete(article);
      return;
    }
    if (!article.classList.contains("fl-has-flow")) article.classList.add("fl-has-flow");

    const trend = flow.old ? null : P.trendOf(info.obs, flow.rate);
    const arrow = trend ? (trend.dir === "up" ? " ↗" : trend.dir === "down" ? " ↘" : "") : "";
    const flowUnit = settings.flowUnit === "hour" ? "hour" : "min";
    const disp = { tier: flow.tier, emoji: flow.emoji, name: flow.name, text: `${P.fmtPace(flow.rate, flowUnit)}${flowUnit === "hour" ? "/时" : "/分"}` };
    flowTier.set(article, flow.tier);
    // key = 结构(档位 + 单位 + 设置);sig0 = 结构 + 数字。
    // 稳态快路径:什么都没变,直接返回,不读任何布局(getComputedStyle / getBoundingClientRect 会强制同步重排)
    const key = `${disp.tier}|${flowUnit}|${settingsVer}`;
    const sig0 = `${key}|${disp.text}|${arrow}`;
    if (old && old.isConnected && old.dataset.flSig0 === sig0) return;
    flowCardData.set(article, { flow, trend, views: info.views, id, author: info.author });
    const un = meta ? meta.un : findUserNameAnchor(article);
    const bar = meta ? meta.bar : findActionBar(article);
    const analyticsLink = bar && bar.querySelector('a[href$="/analytics"], [data-engagement-action="generic"] button');
    const row = meta ? meta.row : (un && headerRow(un, article));
    const rawHeaderBtn = findGrokButton(article, row, un, bar);
    const rightHeaderBtn = rawHeaderBtn && (!row || row.contains(rawHeaderBtn)) && (!bar || (!bar.contains(rawHeaderBtn) && bar !== rawHeaderBtn))
      ? rawHeaderBtn
      : null;
    const menu = (row && row.lastElementChild) || rightHeaderBtn;
    const headerOk = !!menu && !menu.classList.contains("fl-flow") && (!bar || (!bar.contains(menu) && bar !== menu)) && (!un || (menu !== un && !un.contains(menu)));
    const cell = (analyticsLink && directBarChild(bar, analyticsLink)) || bar;
    const mode = settings.flowPos;
    const overlaid = headerOk && row && !settings.hideForeign && headerOverlays(article, row).length > 0;   // 别人的标被隐藏了就不算"占着"
    let place = headerOk && (mode === "header" || mode === "corner" || (mode === "auto" && !overlaid)) ? "h" : cell ? "b" : headerOk ? "h" : un ? "h" : "";
    if (!place) { if (old) old.remove(); return; }

    // 之前因头部未就绪暂放到底部时,若现在头部已经可用且配置允许放头部,重建挪回右上角
    if (old && old.isConnected && old.dataset.flKey === key) {
      if (!(old.dataset.flPlace === "b" && place === "h")) {
        const levels = flowLevels(old.dataset.flPlace, disp, arrow);
        const lv = levels[Math.min(+old.dataset.flLevel || 0, levels.length - 1)];
        const node = [...old.childNodes].find((n) => n.nodeType === 3);
        if (node) node.nodeValue = lv.t.slice(disp.emoji.length);
        old.dataset.flSig0 = sig0;
        if (renderCtx) renderCtx.flowSnaps.push({ chip: old, art: article, un, row });
        else snapRight(old);
        return;
      }
    }

    if (old) old.remove();

    const chip = ownNode(document.createElement("span"));
    chip.className = `fl-flow f${disp.tier}` + (place === "h" ? " fl-flow-h" : "") + (settings.flowFx && disp.tier >= 3 ? " fl-fx" : "");
    chip.dataset.flKey = key;
    chip.dataset.flSig0 = sig0;
    if (id) chip.dataset.flTid = id;
    bindFlowHover(chip, article);

    // 从详细到简略,先零重排插入默认档位,统一在批次末尾读布局后精调与贴靠
    const levels = flowLevels(place, disp, arrow);
    const level = 0;
    if (place === "h") {
      if (un && settings.layout !== "below") {
        const rec = placed.get(un);
        if (rec) {
          const oldRow = rec.line;
          rec.badge.remove();
          if (oldRow) {
            if (oldRow.classList.contains("x-meta-row")) pruneMetaRow(oldRow);
            else oldRow.remove();
          }
          placed.delete(un);
        }
      }
      const rowRightChild = row && rightHeaderBtn && row.contains(rightHeaderBtn)
        ? directBarChild(row, rightHeaderBtn)
        : null;
      const headerTarget = rowRightChild || rightHeaderBtn || menu;
      if (headerTarget && headerTarget !== chip && (!un || !un.contains(headerTarget)) && (!bar || (!bar.contains(headerTarget) && bar !== headerTarget))) {
        headerTarget.before(chip);
      } else if (row) {
        row.append(chip);
      } else if (un) {
        un.append(chip);
      }
      setChip(chip, levels[0].t, disp.emoji);
      if (row) watchAlign(article, row);
      if (renderCtx) {
        renderCtx.flowSnaps.push({ chip, art: article, un, row, levels, disp, mode, menu, cell, checkFit: Boolean(un && !meta?.wasClipped) });
      } else {
        if (mode === "header" && !settings.hideForeign && row) avoidOverlays(chip, article, row, menu);
        snapRight(chip);
      }
    } else {
      cell.append(chip);
      setChip(chip, levels[0].t, disp.emoji);
    }
    chip.dataset.flPlace = place;
    chip.dataset.flLevel = String(level);

    // 仅在暂放底部或需要避让别家流速标时做一次 1.5s 复查（头部正常放置已由共用 ResizeObserver 处理）
    if ((place === "b" || !settings.hideForeign) && !flowRechecked.has(article)) {
      flowRechecked.add(article);
      setTimeout(() => {
        if (!extAlive()) return;
        const c2 = article.querySelector(".fl-flow");
        if (!c2 || !c2.isConnected) return;
        const un2 = findUserNameAnchor(article);
        const row2 = un2 && headerRow(un2, article);
        if (!row2) return;
        snapRight(c2);
        const pl = c2.dataset.flPlace, md = settings.flowPos;
        if (pl === "h" && md === "header" && !settings.hideForeign) { avoidOverlays(c2, article, row2, row2.lastElementChild); return; }
        const wantOverlay = md === "auto" && !settings.hideForeign && headerOverlays(article, row2).length > 0;
        if (pl === "b" && md !== "bar" && !wantOverlay) {
          c2.dataset.flKey = ""; c2.dataset.flSig0 = ""; scheduleRender();
          return;
        }
        if (md === "auto" && !settings.hideForeign) {
          const want = wantOverlay ? "b" : "h";
          if (want !== pl) { c2.dataset.flKey = ""; c2.dataset.flSig0 = ""; scheduleRender(); }
        }
      }, 1500);
    }
  }

  // ----- 头像光环:按这条推文的流速,每一档配不一样的光环 -----
  // 头像是圆的还是方的:true 圆 / false 方 / null 还读不到(图片没加载完,圆角样式还没落下来)
  // 个人头像圆角是 9999px,企业号的方头像是几 px 的小圆角。
  function roundness(container) {
    let e = container.querySelector("img") || container, up = 0, passed = false;
    while (e && up <= 4) {
      const r = getComputedStyle(e).borderRadius;
      if (r && r !== "0px") {
        const px = parseFloat(r);
        return r.includes("%") || px >= 20;
      }
      if (e === container) passed = true;
      if (passed) up++;
      e = e.parentElement;
    }
    return null;
  }

  // ----- 头像速度环:一圈彗星环 + 一个沿环跑的小图标,转速就是流速 -----
  // 动画只用 transform(合成线程)。方形头像(企业号)不转,只留静态圈和角标。
  const AV_EMOJI = ["🌱", "🍃", "🌊", "🔥", "🌋"];
  const mk = (cls, text) => { const s = ownNode(document.createElement("span")); s.className = cls; if (text) s.textContent = text; return s; };

  function removeAvatarFx(container) {
    container.querySelectorAll(":scope > .fl-ring, :scope > .fl-ring-badge, :scope > .fl-avx").forEach((n) => {
      if (isMine(n) || !n.dataset.flOwner) n.remove();
    });
  }

  function buildAvatarFx(container, tier, round, article) {
    if (round) {
      const w = mk(`fl-avx ax${tier}` + (settings.avatarSpin ? " spin" : ""));
      const orbit = mk("fl-orbit"); orbit.append(mk("fl-orbit-i", AV_EMOJI[tier])); w.append(orbit);
      container.append(w);
    }
    // 鼠标放到头像(含小图标)上,立刻显示这条推文的流速信息
    if (!container.dataset.flHover) {
      container.dataset.flHover = "1";
      container.addEventListener("mouseenter", () => { const d = flowCardData.get(article); if (d && settings.hoverCard) placeTip(container, flowCardHtml(withUsual(d))); });
      container.addEventListener("mouseleave", hideTip);
    }
  }

  function decorateAvatar(article, meta) {
    const container = meta ? meta.avatarContainer : [...article.querySelectorAll('[data-testid^="UserAvatar-Container-"], [data-post-avatar]')].find(
      (el) => el.closest(ARTICLE_SEL) === article && !inOwnSub(el, article, QUOTE_OR_CARD_SEL),
    );
    if (!container) return;
    const tier = flowTier.get(article);
    const want = settings.avatarFx && tier >= 0 ? tier : -1;   // 每一档都有(慢档低调,快档华丽);只有没有流速标的推文没有
    const sig = `${want}|${settings.avatarSpin ? 1 : 0}`;
    const rings = [...container.querySelectorAll(":scope > .fl-ring")];
    if (rings.some(isOther)) { removeAvatarFx(container); return; }
    const ring = rings.find(isMine) || rings.find((n) => !n.dataset.flOwner);
    if (want < 0) { if (ring) removeAvatarFx(container); return; }
    if (ring && ring.dataset.flTier === sig) {
      // 稳态快路径。只有"形状还没读到"的,在前几次渲染里补判一次(之后不再读样式)
      if (ring.dataset.flShape === "?" && (+ring.dataset.flChecks || 0) < 4) {
        ring.dataset.flChecks = String((+ring.dataset.flChecks || 0) + 1);
        const sh = meta && meta.avatarShape !== undefined ? meta.avatarShape : roundness(container);
        if (sh === false) { removeAvatarFx(container); scheduleRender(); }   // 其实是方的:拆掉重建成方形版(没有绕圈角色)
        else if (sh === true) ring.dataset.flShape = "r";
      }
      return;
    }
    const shape = meta && meta.avatarShape !== undefined ? meta.avatarShape : roundness(container);               // 读不到就按圆形(绝大多数是个人头像),稍后补判
    const round = shape !== false;
    if (ring) removeAvatarFx(container);
    const el = mk(`fl-ring r${want}` + (settings.avatarSpin ? " spin" : "") + (round ? " round" : " square"));
    el.dataset.flTier = sig;
    el.dataset.flShape = shape === null ? "?" : round ? "r" : "s";
    container.append(el);
    // 角标只给方形头像(它不转);圆形头像已经有沿环跑的小图标
    if (want >= 3 && !round) container.append(mk("fl-ring-badge", want === 4 ? "🌋" : "🔥"));
    buildAvatarFx(container, want, round, article);
  }


  // ---------- 评论区:大 V 的回复高亮,低质量账号的回复可选淡化 ----------
  function markReplies(arts) {
    const m = location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)/);
    if (!m) {
      if (hadReplyMarks) {
        hadReplyMarks = false;
        for (const a of arts) {
          applyLeftStripe(a, "fl-vip", false);
          if (a.classList.contains("fl-dimreply")) a.classList.remove("fl-dimreply");
        }
      }
      return;
    }
    hadReplyMarks = true;
    for (const a of arts) {
      let vip = false, dim = false;
      if (m && settings.enabled && (settings.replyMark || settings.replyDim)) {
        const id = tweetIdOf(a) || tweetIdAny(a);
        const isFocal = id === m[1]
          || (!a.querySelector('[id$="-author"], [data-testid="User-Name"]') && !a.closest("li") && Boolean(a.querySelector(`a[href*="/status/${m[1]}"]`)));
        const un = findUserNameAnchor(a);
        const handle = un && handleOf(un);
        const u = handle && users.get(handle);
        if (u && !isFocal) {
          const list = P.tags(u, stats.get(handle), Date.now(), settings, null);
          vip = settings.replyMark && list.some((t) => t.key === "bigV");
          dim = settings.replyDim && P.shouldDim(list);
        }
      }
      applyLeftStripe(a, "fl-vip", vip);
      if (a.classList.contains("fl-dimreply") !== dim) a.classList.toggle("fl-dimreply", dim);
    }
  }

  // ---------- 粉丝构成 ----------
  const fmtPct = (x, n) => (n ? (x / n * 100).toFixed(x / n >= 0.1 ? 0 : 1) : "0") + "%";
  function fansTotal(owner) { const u = users.get(owner); return u ? u.followers : 0; }
  // ---------- 自动加载整份列表 ----------
  // 做法:自己不发任何请求,只是把页面往下滚到最底,让 X 自己的"加载下一页"一页页触发(和你手动往下滚一样),数据到了照旧由已有的逻辑记下来。
  // 为了不和你抢操作,加载期间整页盖一层遮罩(吞掉点击、滚轮和翻页键),只有"取消"和 Esc 能停。
  // 额度:X 对列表接口每 15 分钟只给 50 次(每次约 50 位)。页面的响应头会告诉我们还剩几次,用到只剩 RATE_RESERVE 次就停。
  // 增量:统计完整过一次之后,再打开粉丝页只看最新的一两页——这一页里 90% 以上都是已经统计过的人,就说明没有更多新粉丝了。
  const AUTO_MAX = 5000, RATE_RESERVE = 1;
  const auto = { running: false, kind: "", owner: "", stop: false, msg: "", openPanel: false, cancelled: false };
  const autoLast = new Map();   // owner|kind|verified -> 上一次自动加载结束的时间,避免页面重绘后又自动开始
  let autoPending = null;       // 主页上的"粉丝构成"图标点了之后:跳到粉丝页要自动开始并在结束后弹面板
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const onVerifiedPage = () => /\/verified_followers\/?$/i.test(location.pathname);
  const resetMin = (rl) => (rl && rl.reset ? Math.max(1, Math.ceil((rl.reset * 1000 - Date.now()) / 60000)) : 15);

  let overlayEl = null;
  function showOverlay() {
    if (overlayEl) return;
    overlayEl = document.createElement("div"); overlayEl.id = "fl-auto-overlay";
    overlayEl.innerHTML = '<div class="fl-ao-box"><div class="fl-ao-h"></div><div class="fl-ao-bar"><i></i></div><div class="fl-ao-t"></div><div class="fl-ao-n">加载期间页面已锁定,不用操作。这会用掉本时段的列表请求额度,约 15 分钟后恢复;期间你自己打开粉丝页可能暂时报错。</div><button type="button">取消</button></div>';
    overlayEl.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });
    overlayEl.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
    overlayEl.querySelector("button").addEventListener("click", () => { auto.stop = true; auto.cancelled = true; auto.msg = "已取消"; });
    document.documentElement.append(overlayEl);
  }
  function hideOverlay() { if (overlayEl) { overlayEl.remove(); overlayEl = null; } }
  function updateOverlay(n, total, kind, remaining, limit) {
    if (!overlayEl) return;
    const what = kind === "fans" ? (onVerifiedPage() ? "认证粉丝" : "粉丝") : "关注的人";
    overlayEl.querySelector(".fl-ao-h").textContent = `正在分析${what}…`;
    overlayEl.querySelector(".fl-ao-t").textContent = `已统计 ${n.toLocaleString()}${total ? ` / ${total.toLocaleString()}` : ""} 位${remaining !== undefined && limit ? ` · 本时段额度已用 ${limit - remaining} / ${limit} 次` : ""}`;
    overlayEl.querySelector(".fl-ao-bar i").style.width = total ? Math.min(100, n / total * 100) + "%" : "30%";
  }
  const SCROLL_KEYS = new Set([" ", "PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp"]);

  async function runAuto(kind, owner, opts) {
    if (auto.running || !owner) return;
    const store = kind === "fans" ? fans : follows;
    const ownerOf = kind === "fans" ? fansOwner : followsOwner;
    const verified = kind === "fans" && onVerifiedPage();
    const opName = verified ? "BlueVerifiedFollowers" : kind === "fans" ? "Followers" : "Following";
    const size = () => { const r = store.get(owner); if (!r) return 0; if (!verified) return r.rows.size; let c = 0; for (const v of r.rows.values()) if (v[4]) c++; return c; };
    const total = () => { if (verified) return 0; const u = users.get(owner); return u ? (kind === "fans" ? u.followers : u.following) : 0; };
    auto.running = true; auto.kind = kind; auto.owner = owner; auto.stop = false; auto.cancelled = false; auto.msg = ""; auto.openPanel = !!(opts && opts.openPanel);
    const rec0 = store.get(owner);
    const startSize = size();
    const incremental = kind === "fans" && !verified && !!(rec0 && rec0.full) && !!fansSess && fansSess.key === location.pathname && fansSess.startSize > 0;
    const onKey = (e) => { if (e.key === "Escape") { auto.stop = true; auto.cancelled = true; auto.msg = "已取消"; e.preventDefault(); e.stopPropagation(); } else if (SCROLL_KEYS.has(e.key)) { e.preventDefault(); e.stopPropagation(); } };
    window.addEventListener("keydown", onKey, true);
    const showTimer = setTimeout(() => { if (auto.running) { showOverlay(); updateOverlay(size(), total(), kind, rate[opName] && rate[opName].remaining, rate[opName] && rate[opName].limit); } }, 700);
    let stalls = 0, finished = false, limited = false, upToDate = false;
    scheduleRender();
    try {
      // 增量:这次打开的第一页就已经全是老面孔 → 不用滚
      if (incremental && fansSess.firstN > 0 && fansSess.firstNew / fansSess.firstN < 0.1) upToDate = true;
      while (!upToDate && !auto.stop && ownerOf() === owner && size() < AUTO_MAX) {
        const rl = rate[opName];
        if (rl && Date.now() - rl.at < 180000 && (rl.remaining <= RATE_RESERVE || rl.status === 429)) { limited = true; break; }
        const c0 = pkt.count, r0 = rlCount;
        // 直接滚到页面最底(在真实页面上量过:对最后一个 UserCell 做 scrollIntoView 没用,X 的列表是虚拟化的,滚到底才会触发下一页)
        window.scrollTo(0, document.documentElement.scrollHeight);
        await sleep((1200 + Math.random() * 800) * PACE());
        let waited = 0;
        while (pkt.count === c0 && rlCount === r0 && waited < 6000 * PACE() && !auto.stop && ownerOf() === owner) { await sleep(300 * PACE()); waited += 300 * PACE(); }
        updateOverlay(size(), total(), kind, rate[opName] && rate[opName].remaining, rate[opName] && rate[opName].limit);
        scheduleRender();
        if (pkt.count === c0) {
          // 有响应但没有用户数据 = 列表到头了(最后一页是空的);连响应都没有 = 卡住了
          if (rlCount !== r0) { finished = true; break; }
          if (++stalls >= 3) break;
          continue;
        }
        stalls = 0;
        if (incremental && pkt.n > 0 && pkt.newCount / pkt.n < 0.1) { upToDate = true; break; }
        if (verified && pkt.n <= 3) { finished = true; break; }
        if (total() && size() >= total() * 0.995) { finished = true; break; }
      }
    } finally {
      clearTimeout(showTimer);
      window.removeEventListener("keydown", onKey, true);
      hideOverlay();
      auto.running = false;
      autoLast.set(owner + "|" + kind + "|" + (verified ? "v" : ""), Date.now());
      const n = size(), t = total(), rl = rate[opName];
      const base = incremental ? fansSess.startSize : startSize;   // 增量时,"新增"要从打开页面前已存的数量算起(第一页数据在开始前就记下了)
      const done = finished || upToDate || (t && n >= t * 0.97);
      const rec = store.get(owner);
      if (rec && !auto.cancelled && done && kind === "fans") { if (verified) rec.vfull = true; else rec.full = true; fansDirty = true; scheduleSave(); }
      if (!auto.msg) {
        auto.msg = ownerOf() !== owner ? ""
          : upToDate ? (n - base > 0 ? `已更新,新增 ${(n - base).toLocaleString()} 位` : "已是最新,没有新增")
          : done ? "加载完毕"
          : limited ? `已用满本时段额度,约 ${resetMin(rl)} 分钟后恢复(已统计 ${n.toLocaleString()}${t ? ` / ${t.toLocaleString()}` : ""})`
          : n >= AUTO_MAX ? `已到上限(${AUTO_MAX.toLocaleString()} 位)` : "停住了:列表到头了,或者 X 暂时限流,过一会儿再点一次";
      }
      if (ownerOf() === owner && !auto.cancelled) window.scrollTo(0, 0);
      if (auto.openPanel && !auto.cancelled && done && kind === "fans") setTimeout(() => { if (fansOwner() === owner) openFans(owner); }, 300);
      scheduleRender();
    }
  }
  const autoBtnLabel = (kind, owner) => {
    if (auto.running && auto.kind === kind && auto.owner === owner) return "停止";
    const rec = kind === "fans" ? fans.get(owner) : null;
    return rec && (onVerifiedPage() ? rec.vfull : rec.full) ? "检查新增" : "自动加载全部";
  };
  function wireAutoBtn(bar, kind, owner) {
    const b = bar.querySelector(".fl-auto-btn");
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); if (auto.running) { auto.stop = true; auto.cancelled = true; auto.msg = "已停止"; } else runAuto(kind, owner); });
  }
  function maybeAutoStart(kind, owner, enabled) {
    const verified = kind === "fans" && onVerifiedPage();
    const forced = autoPending && autoPending.owner === owner && autoPending.kind === kind && Date.now() - autoPending.at < 30000;
    if ((!enabled && !forced) || auto.running || !document.querySelector('[data-testid="UserCell"]')) return;
    const key = owner + "|" + kind + "|" + (verified ? "v" : "");
    if (!forced && Date.now() - (autoLast.get(key) || 0) < 10 * 60e3) return;   // 刚跑过(或刚被你取消),别自己又开始
    autoLast.set(key, Date.now());
    const openPanel = !!(forced && autoPending.openPanel);
    if (forced) autoPending = null;
    setTimeout(() => { if ((kind === "fans" ? fansOwner() : followsOwner()) === owner) runAuto(kind, owner, { openPanel }); }, 800);
  }
  const autoStatus = (kind, owner, n, total) => auto.running && auto.kind === kind && auto.owner === owner ? (auto.stop ? "正在停止…" : `⏳ 正在加载…已统计 ${n.toLocaleString()}${total ? ` / ${total.toLocaleString()}` : ""}`) : auto.owner === owner && auto.kind === kind && auto.msg ? auto.msg : "";

  function ensureFansBar() {
    const old = document.querySelector(".fl-fans-bar");
    const owner = settings.fansBar && settings.enabled ? fansOwner() : null;
    const tabs = owner && document.querySelector('[data-testid="primaryColumn"] [role="tablist"]');
    if (!tabs) { if (old) old.remove(); return; }
    if (!listsLoaded) { ensureLists(); return; }
    const rec = fans.get(owner), vpage = onVerifiedPage();
    let n = rec ? rec.rows.size : 0;
    if (vpage && rec) { n = 0; for (const v of rec.rows.values()) if (v[4]) n++; }
    const total = vpage ? 0 : fansTotal(owner);
    const st = autoStatus("fans", owner, n, total);
    const base = vpage ? (n ? `🔷 已统计认证粉丝 ${n.toLocaleString()} 位` : "🔷 这里是认证关注者,点「自动加载全部」统计认证粉丝") : (n ? `📊 已统计 ${n.toLocaleString()}${total ? ` / ${total.toLocaleString()}` : ""} 位粉丝` : "📊 点「自动加载全部」,把整份粉丝列表统计出来");
    const text = st && auto.running ? st : base + (st ? " · " + st : "");
    // X 的标签栏在一个 sticky 的头部里,在里面插东西会被列表盖住。放在这个头部后面,跟着列表一起滚
    let anchor = tabs;
    for (let n = tabs.parentElement, i = 0; n && i < 8 && n.getAttribute("data-testid") !== "primaryColumn"; n = n.parentElement, i++) {
      if (getComputedStyle(n).position === "sticky") { anchor = n; break; }
    }
    let bar = old;
    if (!bar || bar.dataset.o !== owner || bar.previousElementSibling !== anchor) {
      if (bar) bar.remove();
      bar = document.createElement("div");
      ownNode(bar); bar.className = "fl-fans-bar"; bar.dataset.o = owner;
      const t = document.createElement("span"); t.className = "fl-fans-t";
      const g = document.createElement("span"); g.className = "fl-bar-btns";
      const ab = document.createElement("button"); ab.type = "button"; ab.className = "fl-auto-btn";
      const b = document.createElement("button"); b.type = "button"; b.textContent = "查看粉丝构成";
      b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openFans(owner); });
      g.append(ab, b);
      bar.append(t, g);
      wireAutoBtn(bar, "fans", owner);
      anchor.insertAdjacentElement("afterend", bar);
    }
    const t = bar.firstElementChild;
    if (t.textContent !== text) t.textContent = text;
    const ab = bar.querySelector(".fl-auto-btn"), lab = autoBtnLabel("fans", owner);
    if (ab.textContent !== lab) ab.textContent = lab;
    maybeAutoStart("fans", owner, settings.fansAuto);
  }

  // Esc 关面板:全局只挂一次(以前每打开一次面板挂一个,用按钮关掉时不会摘掉,越攒越多)
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.getElementById("fl-fans-modal")) closeFans(); });
  function closeFans() { const m = document.getElementById("fl-fans-modal"); if (m) m.remove(); }
  function openFans(owner) {
    closeFans();
    const rec = fans.get(owner), rows = rec ? [...rec.rows.entries()] : [];
    const lines = P.parseFansLines(settings.fansLines);
    const now = Date.now();
    const sum = P.fansSummary(rows.map(([, r]) => r), lines, now), total = fansTotal(owner);
    const modal = document.createElement("div"); modal.id = "fl-fans-modal";
    const box = document.createElement("div"); box.className = "fl-fans-box";
    const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };
    box.append(h("div", "fl-fans-h", `<b>@${esc(owner)}</b> 的粉丝构成`));
    const cov = total ? Math.min(100, sum.n / total * 100) : null;
    box.append(h("div", "fl-fans-cov", sum.n ? `已统计 <b>${sum.n.toLocaleString()}</b>${total ? ` / ${total.toLocaleString()} 位粉丝(${cov.toFixed(cov >= 10 ? 0 : 1)}%)` : " 位粉丝"}。${rec && rec.full ? "这是一份完整统计:以后在粉丝页点「检查新增」只补新增的粉丝(已取关的人不会自动扣掉,可点下面的「重新完整分析」)。" : "还没统计完整:到粉丝页点「自动加载全部」,或点主页上的粉丝构成图标。X 对粉丝列表每 15 分钟只给 50 次请求(约 2,500 位),更大的账号一次拿不全。"}` : "还没有数据。点主页上的粉丝构成图标,或到粉丝页点「自动加载全部」。"));
    if (sum.n) {
      const vrows = rows.filter(([, r]) => r[4]);
      if (vrows.length) {
        const vv = (x) => vrows.filter(([, r]) => r[0] >= x).length;
        box.append(h("div", "fl-fans-verified", `🔷 认证粉丝 <b>${vrows.length.toLocaleString()}</b> 位${rec && rec.vfull ? "" : "(还没统计完整)"} · ≥ 3000:<b>${vv(3000)}</b> · ≥ 1 万:<b>${vv(10000)}</b> · ≥ 3 万:<b>${vv(30000)}</b>`));
      } else {
        box.append(h("div", "fl-fans-verified dim", "🔷 认证粉丝:还没统计。切到粉丝页的「认证关注者」标签,会自动加载(列表很小,几秒就完)。"));
      }
    }
    if (sum.n) {
      const key = h("div", "fl-fans-key");
      for (const [lab, n] of [["≥ 3000", sum.ge3k], ["≥ 1万", sum.ge10k], ["≥ 3万", sum.ge30k]]) key.append(h("div", "fl-fans-k", `<b>${n.toLocaleString()}</b><span>${lab}</span><i>${fmtPct(n, sum.n)}</i>`));
      box.append(key);
      const max = Math.max(...sum.counts, 1);
      const bands = h("div", "fl-fans-bands");
      const detail = h("div", "fl-fans-list");
      const showBand = (i) => {
        const lo = i === 0 ? 0 : lines[i - 1], hi = i < lines.length ? lines[i] : Infinity;
        const list = rows.filter(([, r]) => r[0] >= lo && r[0] < hi).sort((a, b) => b[1][0] - a[1][0]).slice(0, 60);
        detail.innerHTML = `<div class="fl-fans-lh">${esc(sum.names[i])} · 共 ${sum.counts[i].toLocaleString()} 位${sum.counts[i] > 60 ? ",显示粉丝最多的 60 位" : ""}</div>` +
          list.map(([hd, r]) => `<a href="https://x.com/${esc(hd)}" target="_blank" rel="noreferrer">@${esc(hd)}<span>${P.fmt(r[0])}</span></a>`).join("");
        bands.querySelectorAll(".fl-fans-band").forEach((el, k) => el.classList.toggle("on", k === i));
      };
      sum.names.forEach((name, i) => {
        const row = h("button", "fl-fans-band", `<span class="n">${esc(name)}</span><span class="b"><i style="width:${Math.max(sum.counts[i] ? 2 : 0, sum.counts[i] / max * 100)}%"></i></span><span class="c">${sum.counts[i].toLocaleString()}<em>${fmtPct(sum.counts[i], sum.n)}</em></span>`);
        row.type = "button"; row.addEventListener("click", () => showBand(i));
        bands.append(row);
      });
      box.append(bands);
      box.append(h("div", "fl-fans-extra", `疑似互粉号 <b>${fmtPct(sum.farm, sum.n)}</b> · 注册不到 90 天的新号 <b>${fmtPct(sum.fresh, sum.n)}</b>`));
      box.append(detail);
    }
    const foot = h("div", "fl-fans-foot");
    const mk = (txt, fn, cls) => { const b = h("button", cls || "", txt); b.type = "button"; b.addEventListener("click", fn); return b; };
    if (sum.n) {
      foot.append(mk("导出 CSV", () => {
        const csv = "\ufeffhandle,粉丝数,关注数,注册时间,认证\n" + rows.map(([hd, r]) => `${hd},${r[0]},${r[1]},${r[2] ? new Date(r[2]).toISOString().slice(0, 10) : ""},${r[4] ? "是" : ""}`).join("\n");
        const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = `fans-${owner}.csv`; document.body.append(a); a.click(); a.remove();
      }));
      foot.append(mk("清除这个账号的统计", () => { fans.delete(owner); dbCall({ type: "db-list-del", store: "fans", owner }); fansDirty = true; flushSaveNow(); closeFans(); scheduleRender(); }, "ghost"));
    }
    if (rec && rec.full && fansOwner() === owner && !onVerifiedPage()) foot.append(mk("重新完整分析", () => { rec.full = false; fansDirty = true; flushSaveNow(); closeFans(); runAuto("fans", owner, { openPanel: true }); }, "ghost"));
    foot.append(mk("关闭", closeFans, "ghost"));
    box.append(foot);
    modal.append(box);
    modal.addEventListener("click", (e) => { if (e.target === modal) closeFans(); });
    document.documentElement.append(modal);
  }
  // ---------- 关注列表分析 ----------
  function stickyAnchor(tabs) {
    for (let n = tabs.parentElement, i = 0; n && i < 8 && n.getAttribute("data-testid") !== "primaryColumn"; n = n.parentElement, i++) {
      if (getComputedStyle(n).position === "sticky") return n;
    }
    return tabs;
  }
  function ensureFollowsBar() {
    const old = document.querySelector(".fl-fol-bar");
    const owner = settings.followsBar && settings.enabled ? followsOwner() : null;
    const tabs = owner && document.querySelector('[data-testid="primaryColumn"] [role="tablist"]');
    if (!tabs) { if (old) old.remove(); return; }
    if (!listsLoaded) { ensureLists(); return; }
    const rec = follows.get(owner), n = rec ? rec.rows.size : 0, u = users.get(owner), total = u ? u.following : 0;
    const st = autoStatus("follows", owner, n, total);
    const text = st && auto.running ? st : (n ? `📋 已统计 ${n.toLocaleString()}${total ? ` / ${total.toLocaleString()}` : ""} 位关注的人` : "📋 往下滚动关注列表,边看边统计") + (st ? " · " + st : "");
    const anchor = stickyAnchor(tabs);
    let bar = old;
    if (!bar || bar.dataset.o !== owner || bar.previousElementSibling !== anchor) {
      if (bar) bar.remove();
      bar = document.createElement("div");
      ownNode(bar); bar.className = "fl-fol-bar"; bar.dataset.o = owner;
      const t = document.createElement("span");
      const g = document.createElement("span"); g.className = "fl-bar-btns";
      const ab = document.createElement("button"); ab.type = "button"; ab.className = "fl-auto-btn";
      const b = document.createElement("button"); b.type = "button"; b.textContent = "关注分析";
      b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openFollows(owner); });
      g.append(ab, b);
      bar.append(t, g);
      wireAutoBtn(bar, "follows", owner);
      anchor.insertAdjacentElement("afterend", bar);
    }
    const t = bar.firstElementChild;
    if (t.textContent !== text) t.textContent = text;
    const ab = bar.querySelector(".fl-auto-btn"), lab = autoBtnLabel("follows", owner);
    if (ab.textContent !== lab) ab.textContent = lab;
    maybeAutoStart("follows", owner, settings.followsAuto);
  }

  const csvCell = (v) => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;   // 推文开头是 = + - @ 时,Excel 会当公式执行;加个单引号让它只是文字
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  function downloadCsv(name, lines) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\n")], { type: "text/csv" }));
    a.download = name; document.body.append(a); a.click(); a.remove();
  }
  function modalShell(title) {
    closeFans();
    const modal = document.createElement("div"); modal.id = "fl-fans-modal";
    const box = document.createElement("div"); box.className = "fl-fans-box";
    const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };
    box.append(h("div", "fl-fans-h", title));
    modal.append(box);
    modal.addEventListener("click", (e) => { if (e.target === modal) closeFans(); });
    document.documentElement.append(modal);
    return { box, h };
  }

  function openFollows(owner) {
    const rec = follows.get(owner), rows = rec ? [...rec.rows.entries()] : [];
    const now = Date.now(), total = (users.get(owner) || {}).following || 0;
    const { box, h } = modalShell(`<b>@${esc(owner)}</b> 的关注分析`);
    const sum = P.followsSummary(rows.map(([, r]) => r), now);
    box.append(h("div", "fl-fans-cov", sum.n ? `已统计 <b>${sum.n.toLocaleString()}</b>${total ? ` / ${total.toLocaleString()} 位关注的人` : " 位"}。只统计你已经在列表里滚动加载过的。"没关注你"指的是这些人里目前没有关注你的(以你当前登录的账号为准)。` : "还没有数据。回到\"正在关注\"列表往下滚动,扩展会边看边统计。"));
    if (!sum.n) { const foot = h("div", "fl-fans-foot"); const b = h("button", "ghost", "关闭"); b.type = "button"; b.addEventListener("click", closeFans); foot.append(b); box.append(foot); return; }
    let filter = "all", sort = "fol";
    const chipsEl = h("div", "fl-fol-chips"), listEl = h("div", "fl-fol-list"), bar = h("div", "fl-fol-sort");
    const sel = h("select"); for (const k in P.FOLLOW_SORTS) { const o = h("option", "", P.FOLLOW_SORTS[k].name); o.value = k; sel.append(o); }
    sel.addEventListener("change", () => { sort = sel.value; paint(); });
    bar.append(h("span", "", "排序"), sel);
    const cur = () => rows.filter(([, r]) => P.FOLLOW_FILTERS[filter].fn(r, now)).sort(P.FOLLOW_SORTS[sort].cmp);
    const paint = () => {
      chipsEl.innerHTML = "";
      for (const k in P.FOLLOW_FILTERS) { const b = h("button", k === filter ? "on" : "", `${P.FOLLOW_FILTERS[k].name}<em>${sum[k]}</em>`); b.type = "button"; b.addEventListener("click", () => { filter = k; paint(); }); chipsEl.append(b); }
      const list = cur(), show = list.slice(0, 100);
      listEl.innerHTML = `<div class="fl-fans-lh">${esc(P.FOLLOW_FILTERS[filter].name)} · 共 ${list.length.toLocaleString()} 位${list.length > 100 ? ",显示前 100 位" : ""}</div>` +
        show.map(([hd, r]) => `<a href="https://x.com/${esc(hd)}" target="_blank" rel="noreferrer"><b>@${esc(hd)}</b><span>${P.fmt(r[0])} 粉</span><i>比 ${P.fmtRatio(r[0] / Math.max(1, r[1]))}</i><em class="${r[4] ? "ok" : "no"}">${r[4] ? "互关" : "没关注你"}</em></a>`).join("");
    };
    box.append(chipsEl, bar, listEl);
    paint();
    const foot = h("div", "fl-fans-foot");
    const mk = (txt, fn, cls) => { const b = h("button", cls || "", txt); b.type = "button"; b.addEventListener("click", fn); return b; };
    foot.append(mk("导出当前筛选 CSV", () => downloadCsv(`follows-${owner}.csv`, ["handle,粉丝数,关注数,注册时间,是否关注你", ...cur().map(([hd, r]) => [hd, r[0], r[1], r[2] ? new Date(r[2]).toISOString().slice(0, 10) : "", r[4] ? "是" : "否"].map(csvCell).join(","))])));
    foot.append(mk("清除这个账号的统计", () => { follows.delete(owner); dbCall({ type: "db-list-del", store: "follows", owner }); followsDirty = true; flushSaveNow(); closeFans(); scheduleRender(); }, "ghost"));
    foot.append(mk("关闭", closeFans, "ghost"));
    box.append(foot);
  }

  // ---------- 推文复盘:这个账号你刷到过的推文,哪几条最好、什么时段发得最好 ----------
  const REVIEW_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16"/><rect x="5" y="11" width="3.2" height="6" rx="1"/><rect x="10.4" y="6" width="3.2" height="11" rx="1"/><rect x="15.8" y="9" width="3.2" height="8" rx="1"/></svg>';
  function ensureReviewBtn() {
    const old = document.querySelector(".fl-rev-btn");
    const handle = settings.reviewBtn ? profileHandle() : null;
    const card = handle && document.querySelector(".fl-card-btn.in-row");
    const act = handle && document.querySelector('[data-testid="userActions"], [data-testid="editProfileButton"]');
    const row = act && act.parentElement && act.parentElement.getBoundingClientRect().height ? act.parentElement : null;
    // 名片图标开着就挨着它放;名片图标被关掉了,也要能单独出现在那排按钮的最左边
    if (!handle || !users.has(handle) || !(card || row)) { if (old) old.remove(); return; }
    if (old && old.dataset.h === handle && old.isConnected && (card ? old.previousElementSibling === card : row.firstElementChild === old)) return;
    if (old) old.remove();
    const b = document.createElement("button");
    ownNode(b); b.type = "button"; b.className = "fl-rev-btn in-row"; b.dataset.h = handle; b.setAttribute("aria-label", "推文复盘");
    b.innerHTML = REVIEW_ICON;
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); hideTip(); openReview(handle); });
    b.addEventListener("mouseenter", () => placeTip(b, '<div class="fl-tip-h">📈 推文复盘</div><div class="fl-tip-n">你刷到过的这个账号的推文:哪几条最好、什么时段发得最好</div>'));
    b.addEventListener("mouseleave", hideTip);
    if (card) card.insertAdjacentElement("afterend", b); else row.insertBefore(b, row.firstElementChild);
    if (act) { alignCardBtn(b, act); setTimeout(() => alignCardBtn(b, act), 800); setTimeout(() => alignCardBtn(b, act), 2500); }
  }

  // 主页上的第三个小图标「粉丝构成」:点一下跳到他的粉丝页,自动加载并在结束时弹出面板
  const FANS_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3.5 19c.6-3 2.7-4.6 5.5-4.6s4.9 1.6 5.5 4.6"/><path d="M16 5.2a3 3 0 0 1 0 5.6M18.5 14.6c1.4.7 2.2 2 2.5 4.4"/></svg>';
  function ensureFansBtn() {
    const old = document.querySelector(".fl-fansbtn");
    const handle = settings.fansBtn ? profileHandle() : null;
    const anchor = handle && (document.querySelector(".fl-rev-btn") || document.querySelector(".fl-card-btn.in-row"));
    if (!handle || !users.has(handle) || !anchor) { if (old) old.remove(); return; }
    if (old && old.dataset.h === handle && old.isConnected && old.previousElementSibling === anchor) return;
    if (old) old.remove();
    const b = document.createElement("button");
    ownNode(b); b.type = "button"; b.className = "fl-fansbtn in-row"; b.dataset.h = handle; b.setAttribute("aria-label", "粉丝构成");
    b.innerHTML = FANS_ICON;
    b.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation(); hideTip();
      autoPending = { owner: handle, kind: "fans", openPanel: true, at: Date.now() };
      const link = document.querySelector(`a[href="/${handle}/followers" i], a[href="/${handle}/verified_followers" i]`);
      if (link) link.click(); else location.assign(`/${handle}/followers`);
    });
    b.addEventListener("mouseenter", () => placeTip(b, '<div class="fl-tip-h">👥 粉丝构成</div><div class="fl-tip-n">自动加载他的粉丝列表,统计 ≥3000、≥1 万粉丝各有多少(需要一分钟左右,期间页面会锁定)</div>'));
    b.addEventListener("mouseleave", hideTip);
    anchor.insertAdjacentElement("afterend", b);
    const act = document.querySelector('[data-testid="userActions"], [data-testid="editProfileButton"]');
    if (act) { alignCardBtn(b, act); setTimeout(() => alignCardBtn(b, act), 800); setTimeout(() => alignCardBtn(b, act), 2500); }
  }

  function openReview(handle) {
    const ai = authorTweets.get(handle), items = ai ? [...ai.values()] : [], now = Date.now();
    const u = users.get(handle) || {};
    const { box, h } = modalShell(`<b>@${esc(handle)}</b> 的推文复盘`);
    const sum = P.tweetsSummary(items, now);
    box.append(h("div", "fl-fans-cov", sum.n ? `已统计 <b>${sum.n}</b> 条推文(只算你已经刷到、并且有浏览量的),其中发出一天以上的 ${sum.nMature} 条用来看发帖时段。在个人主页多往下滚几屏,统计会更完整。` : "还没有数据。到这个账号的个人主页往下滚动,扩展会边看边统计它的推文。"));
    if (sum.n) {
      const key = h("div", "fl-fans-key");
      key.append(h("div", "fl-fans-k", `<b>${Math.round(sum.median).toLocaleString()}</b><span>浏览量中位数</span><i>${u.followers ? "约粉丝量的 " + (sum.median / u.followers * 100).toFixed(sum.median / u.followers >= 0.1 ? 0 : 1) + "%" : ""}</i>`));
      key.append(h("div", "fl-fans-k", `<b>${sum.er === null ? "—" : (sum.er * 100).toFixed(2) + "%"}</b><span>平均互动率</span><i>点赞+转发+回复+引用 ÷ 浏览</i>`));
      key.append(h("div", "fl-fans-k", `<b>${sum.top[0].views.toLocaleString()}</b><span>最高浏览量</span><i>${esc(sum.top[0].text || "")}</i>`));
      box.append(key);
      box.append(h("div", "fl-rev-sec", "发帖时段(按发出一天以上的推文平均浏览量)"));
      const maxAvg = Math.max(...sum.blocks.map((b) => b.avg), 1);
      const bl = h("div", "fl-fans-bands");
      for (const b of sum.blocks) {
        const best = sum.best && sum.best.name === b.name;
        bl.append(h("div", "fl-fans-band" + (best ? " on" : ""), `<span class="n">${esc(b.name)}</span><span class="b"><i style="width:${b.n ? Math.max(2, b.avg / maxAvg * 100) : 0}%"></i></span><span class="c">${b.n ? Math.round(b.avg).toLocaleString() : "—"}<em>${b.n} 条${best ? " ★" : ""}</em></span>`));
      }
      box.append(bl);
      box.append(h("div", "fl-fans-extra", sum.best ? `平均浏览量最高的时段是 <b>${esc(sum.best.name)}</b>(样本不大,仅供参考)。` : "样本还不够下结论(至少要有两个时段,各有 2 条以上发出一天的推文)。"));
      box.append(h("div", "fl-rev-sec", "浏览量最高的 10 条"));
      const list = h("div", "fl-rev-list");
      list.innerHTML = sum.top.map((t, i) => {
        const f = P.flowOf({ views: t.views, createdAt: t.createdAt }, 0, now);
        const er = t.views ? (t.inter || 0) / t.views : 0;
        return `<a href="https://x.com/${esc(handle)}/status/${esc(t.id)}" target="_blank" rel="noreferrer"><b>${i + 1}</b><span class="t">${esc(t.text || "(没有文字)")}</span><span class="v">${t.views.toLocaleString()}</span><span class="m">${f ? f.emoji : ""} ${(er * 100).toFixed(1)}%</span></a>`;
      }).join("");
      box.append(list);
    }
    const foot = h("div", "fl-fans-foot");
    const mk = (txt, fn, cls) => { const b = h("button", cls || "", txt); b.type = "button"; b.addEventListener("click", fn); return b; };
    if (sum.n) foot.append(mk("导出 CSV", () => downloadCsv(`tweets-${handle}.csv`, ["id,发布时间,浏览量,互动数,互动率,开头", ...items.filter((x) => x.views >= 1).sort((a, b) => b.views - a.views).map((x) => [x.id, x.createdAt ? new Date(x.createdAt).toISOString() : "", x.views, x.inter || 0, x.views ? ((x.inter || 0) / x.views).toFixed(4) : "", x.text || ""].map(csvCell).join(","))])));
    foot.append(mk("关闭", closeFans, "ghost"));
    box.append(foot);
  }

  function flushSaveNow() { if (saveTimer) clearTimeout(saveTimer); saveTimer = null; doSave(true); }

  // ---------- 账号名片(个人主页上的「生成名片」)----------
  const RESERVED = new Set(["home", "explore", "notifications", "messages", "i", "settings", "search", "compose", "login", "signup", "tos", "privacy", "intent", "share", "hashtag", "jobs", "lists", "bookmarks", "communities", "premium", "verified-orgs-signup"]);
  function profileHandle() {
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/(?:with_replies|highlights|media|articles))?\/?$/);
    return m && !RESERVED.has(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
  }
  // 名片入口:一个小图标,放在个人主页头部右侧那排圆形按钮(更多、私信、编辑资料)的最左边,不占新的一行。
  // 找不到那排按钮(X 改版)时,退回放在用户名下面,仍然只是一个小图标
  const CARD_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="11" r="2"/><path d="M5.8 16.2c.7-1.5 1.9-2.2 3.2-2.2s2.5.7 3.2 2.2"/><path d="M14.5 10h3.5M14.5 14h2.5"/></svg>';
  function ensureCardBtn() {
    const old = document.querySelector(".fl-card-btn");
    const handle = settings.cardBtn ? profileHandle() : null;
    const un = handle && (document.querySelector('[data-testid="UserName"]') || document.querySelector('[data-testid="User-Name"]'));
    if (!un || !users.has(handle)) { if (old) old.remove(); return; }
    const act = document.querySelector('[data-testid="userActions"], [data-testid="editProfileButton"]');
    const row = act && act.parentElement && act.parentElement.getBoundingClientRect().height ? act.parentElement : null;
    if (old && old.dataset.h === handle && old.isConnected && (row ? old.parentElement === row && row.firstElementChild === old : old.previousElementSibling === un)) return;
    if (old) old.remove();
    const b = document.createElement("button");
    ownNode(b); b.type = "button"; b.className = "fl-card-btn" + (row ? " in-row" : ""); b.dataset.h = handle; b.setAttribute("aria-label", "生成账号名片");
    b.innerHTML = CARD_ICON;
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); hideTip(); openCard(handle); });
    b.addEventListener("mouseenter", () => placeTip(b, '<div class="fl-tip-h">🔍 生成账号名片</div><div class="fl-tip-n">一键生成这个账号的体检卡,可下载或复制</div>'));
    b.addEventListener("mouseleave", hideTip);
    if (row) {
      row.insertBefore(b, row.firstElementChild);
      alignCardBtn(b, act);
      setTimeout(() => alignCardBtn(b, act), 800);
      setTimeout(() => alignCardBtn(b, act), 2500);
    } else un.insertAdjacentElement("afterend", b);
  }
  // X 这一排按钮是底对齐(align-items:flex-end),每个按钮自带 margin-bottom:12px 才显得居中。
  // 照抄旁边按钮的上下外边距,再量一次中心,差多少补多少
  function alignCardBtn(b, act) {
    if (!b.isConnected || !act.isConnected) return;
    const cs = getComputedStyle(act);
    b.style.marginTop = cs.marginTop; b.style.marginBottom = cs.marginBottom;
    const ra = act.getBoundingClientRect(), rb = b.getBoundingClientRect();
    const dy = Math.round(ra.top + ra.height / 2 - (rb.top + rb.height / 2));
    if (Math.abs(dy) > 1 && Math.abs(dy) <= 24) { b.style.position = "relative"; b.style.top = `${(parseFloat(b.style.top) || 0) + dy}px`; }
  }

  function cardData(handle, avatar) {
    const u = users.get(handle), now = Date.now(), stat = stats.get(handle);
    const sc = P.qualityScore(u, stat, now);
    const doms = settings.tags.domain ? P.pickDomains(u.bio, (domScores.get(handle) || {}).s, settings.customDomains) : [];
    const all = Object.assign({}, settings, { tags: { relation: false, bigV: true, farm: true, newAcct: true, oldAcct: true, engaged: true, lowActive: true, domain: true } });
    const tags = P.tags(u, stat, now, all, { domain: doms[0] }).map((t) => t.text);
    if (doms[1]) tags.splice(1, 0, doms[1].name);
    const d = new Date(now);
    return {
      name: u.name, handle: u.handle, avatar, followers: u.followers.toLocaleString(), following: u.following.toLocaleString(),
      ratio: P.fmtRatio(P.ratioOf(u)), ageText: u.createdAt ? accountAge(u.createdAt, now).split(" · ")[1] || "—" : "—", score: sc, tags,
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
    };
  }

  // 头像:大图(400x400)在 X 的图片服务器上第一次请求要现场缩放,有时要好几秒。
  // 所以:只等大图 0.45 秒;还没到就先用页面上已经显示着的小图(浏览器里已缓存),立刻画出来;大图后面到了,再通过 onBetter 换上去重画
  function imgLoad(src, ms) {
    return new Promise((resolve) => {
      if (!src) return resolve(null);
      const img = new Image(); img.crossOrigin = "anonymous";
      const t = setTimeout(() => resolve(null), ms);
      img.onload = () => { clearTimeout(t); resolve(img); };
      img.onerror = () => { clearTimeout(t); resolve(null); };
      img.src = src;
    });
  }
  async function loadAvatar(handle, onBetter) {
    const u = users.get(handle);
    const cont = [...document.querySelectorAll('[data-testid^="UserAvatar-Container-"]')].find((e) => e.dataset.testid.slice(21).toLowerCase() === handle);
    const img0 = (cont && cont.querySelector("img")) || document.querySelector('a[href$="/photo"] img');
    const small = (img0 && img0.src) || (u && u.avatar) || "";
    const big = small && small.replace(/_(normal|bigger|200x200|reasonably_small|mini|x96)(\.[a-z]+)$/i, "_400x400$2");
    const bigSrc = (u && u.avatar && u.avatar.replace(/_(normal|bigger|200x200|reasonably_small|mini|x96)(\.[a-z]+)$/i, "_400x400$2")) || big;
    if (!bigSrc) return null;
    const bigP = imgLoad(bigSrc, 20000);
    const first = await Promise.race([bigP, new Promise((r) => setTimeout(() => r(null), 450))]);
    if (first) return first;
    const fallback = small && small !== bigSrc ? await imgLoad(small, 3000) : null;
    if (fallback) { bigP.then((b) => { if (b && onBetter) onBetter(b); }); return fallback; }
    return bigP;   // 小图也没有:继续等大图(最多 20 秒)
  }

  function closeCard() { const m = document.getElementById("fl-card-modal"); if (m) m.remove(); document.removeEventListener("keydown", onCardKey, true); }
  function onCardKey(e) { if (e.key === "Escape") { e.stopPropagation(); closeCard(); } }

  async function openCard(handle) {
    closeCard();
    const m = document.createElement("div"); m.id = "fl-card-modal";
    m.innerHTML = '<div class="fl-card-box"><canvas class="fl-card-cv"></canvas><div class="fl-card-themes"></div><div class="fl-card-bar"><button data-a="dl">⬇ 下载图片</button><button data-a="cp">📋 复制图片</button><button data-a="x" class="ghost">关闭</button></div><div class="fl-card-msg"></div></div>';
    m.addEventListener("click", (e) => { if (e.target === m) closeCard(); });
    document.documentElement.append(m);
    document.addEventListener("keydown", onCardKey, true);
    const cv = m.querySelector("canvas"), msg = m.querySelector(".fl-card-msg");
    msg.textContent = "生成中…";
    let upgrade = null;
    const avatar = await loadAvatar(handle, (b) => { if (upgrade) upgrade(b); });
    if (!users.has(handle) || !m.isConnected) return;
    const cd = cardData(handle, avatar);
    let theme = "bento";
    try { theme = localStorage.getItem("fl_card_theme") || "bento"; } catch (_) {}
    if (!window.FollowerLensCard.THEMES.some(([k]) => k === theme)) theme = "bento";   // 以前存的旧风格名(极光/暗夜/纸质/年度)已经没有了
    const paint = () => {
      window.FollowerLensCard.draw(cv, cd, theme);
      m.querySelectorAll(".fl-card-themes button").forEach((b) => b.classList.toggle("on", b.dataset.t === theme));
    };
    const tb = m.querySelector(".fl-card-themes");
    for (const [k, label] of window.FollowerLensCard.THEMES) { const b = document.createElement("button"); b.dataset.t = k; b.textContent = label; tb.append(b); }
    tb.addEventListener("click", (e) => { const k = e.target.dataset && e.target.dataset.t; if (!k) return; theme = k; try { localStorage.setItem("fl_card_theme", k); } catch (_) {} paint(); });
    paint();
    upgrade = (b) => { if (!m.isConnected) return; cd.avatar = b; paint(); };   // 大图后到了:换上去重画
    msg.textContent = avatar ? "" : "头像没取到,用首字代替(不影响其它内容)";
    const blob = () => new Promise((res) => cv.toBlob(res, "image/png"));
    m.querySelector(".fl-card-bar").addEventListener("click", async (e) => {
      const a = e.target.dataset && e.target.dataset.a; if (!a) return;
      if (a === "x") return closeCard();
      try {
        const b = await blob();
        if (a === "dl") { const l = document.createElement("a"); l.href = URL.createObjectURL(b); l.download = `X蓝V增长台-${handle}.png`; l.click(); setTimeout(() => URL.revokeObjectURL(l.href), 2000); msg.textContent = "已下载"; }
        else { await navigator.clipboard.write([new ClipboardItem({ "image/png": b })]); msg.textContent = "已复制,去 X 的发推框里直接粘贴"; }
      } catch (err) { msg.textContent = a === "cp" ? "复制失败,请用「下载图片」" : "保存失败:" + (err && err.message); }
    });
  }

  function cleanup() {
    const mine = (sel) => [...document.querySelectorAll(sel)].filter((n) => isMine(n));
    mine(".fl-card-btn").forEach((n) => n.remove()); closeCard();
    mine(".fl-ring, .fl-ring-badge, .fl-avx").forEach((r) => r.remove());
    mine(".fl-flow, .fl-grok-views").forEach((f) => f.remove());
    mine(".fl-line").forEach((l) => l.remove());
    mine(".fl-badge").forEach((b) => b.remove());
    document.querySelectorAll(".x-meta-row").forEach(pruneMetaRow);
    mine(".fl-fans-bar, .fl-fol-bar, .fl-rev-btn, .fl-fansbtn, .fl-notif-row").forEach((n) => n.remove()); closeFans();
    if (!hasOtherLens()) {
      document.documentElement.classList.remove("fl-hide-foreign");
      document.documentElement.classList.remove("fl-dark");
      document.querySelectorAll(".fl-dim").forEach((c) => c.classList.remove("fl-dim"));
      document.querySelectorAll(".fl-vip, .fl-dimreply, .fl-radar, .fl-edge-out, .fl-edge-pad, .fl-has-flow").forEach((c) => c.classList.remove("fl-vip", "fl-dimreply", "fl-radar", "fl-edge-out", "fl-edge-pad", "fl-has-flow"));
      document.querySelectorAll(".fl-notif-vip").forEach((c) => c.classList.remove("fl-notif-vip"));
    }
  }

  // 只给"屏幕附近"的推文做装饰。X 的时间线会把远处的推文也留在页面里,用户根本看不到,给它们加特效纯属浪费。
  // 用 IntersectionObserver 记下哪些推文在屏幕上下各 600px 以内;进入这个范围时再装饰。
  const near = new WeakSet();
  const watched = new WeakSet();
  const io = new IntersectionObserver((entries) => {
    let entered = false;
    for (const e of entries) {
      if (e.isIntersecting) { near.add(e.target); entered = true; }
      else { near.delete(e.target); if (!e.target.isConnected) { io.unobserve(e.target); ioVis.unobserve(e.target); } }
    }
    if (entered) scheduleRender();
  }, { rootMargin: "600px 600px 600px 600px" });   // 左右也留 600px:X Pro 是多栏横向排列,刚好在屏幕外的栏要提前装饰好

  // 第二个观察器:真正在屏幕上的才让动画跑,在屏幕外的(上下 600px 缓冲区里,已装饰好但看不到)暂停动画。
  // 用"暂停"类而不是"运行"类:这个类万一被 X 重绘冲掉,最坏结果只是多转一会儿,不会卡住不动
  const ioVis = new IntersectionObserver((entries) => {
    for (const e of entries) e.target.classList.toggle("fl-paused", !e.isIntersecting);
  });

  function markUntaggedPosts() {
    const scope = document.querySelector('[data-testid="primaryColumn"], main') || document.body;
    if (!scope) return;
    const NATIVE_ART = 'article';
    const distinctStatusCount = (root) => {
      const ids = new Set();
      for (const a of root.querySelectorAll('a[href*="/status/"]')) {
        if (a.closest(QUOTE_OR_CARD_SEL) || a.closest(POST_TEXT_SEL)) continue;
        const m = (a.getAttribute("href") || "").match(/\/status\/(\d+)/);
        if (m) ids.add(m[1]);
        if (ids.size > 1) return ids.size;
      }
      return ids.size;
    };
    if (scope.querySelector('[data-fl-post="1"]')) {
      for (const tagged of scope.querySelectorAll('[data-fl-post="1"]')) {
        if (tagged.querySelector(NATIVE_ART) || distinctStatusCount(tagged) !== 1) {
          tagged.removeAttribute("data-fl-post");
        }
      }
    }
    const isRealEngagementBar = (el) => {
      if (!el) return false;
      if (el.matches('[id$="-counts"], button.x-engagement-button, [data-testid="reply"]')) return true;
      return Boolean(el.querySelector('[data-engagement-action], button.x-engagement-button, [data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
    };
    const BAR_SEL = '[id$="-counts"], [role="group"], button.x-engagement-button, [data-testid="reply"]';
    for (const bar of scope.querySelectorAll(BAR_SEL)) {
      if (bar.closest(ARTICLE_SEL) || bar.closest(`${QUOTE_OR_CARD_SEL}, form, [role="dialog"], header, nav, [role="tablist"], [data-testid="toolBar"]`)) continue;
      if (!isRealEngagementBar(bar)) continue;
      let box = bar.closest('[data-testid="cellInnerDiv"], li');
      if (box && (box.matches(ARTICLE_SEL) || box.closest(ARTICLE_SEL) || box.querySelector(NATIVE_ART) || box.querySelector('[data-fl-post="1"]') || distinctStatusCount(box) !== 1)) {
        box = null;
      }
      if (!box) {
        let cur = bar.parentElement;
        let depth = 0;
        while (cur && cur !== scope && cur !== document.body && depth < 6) {
          if (cur.matches(ARTICLE_SEL) || cur.querySelector(NATIVE_ART) || cur.querySelector('[data-fl-post="1"]') || cur.querySelector('form, [role="tablist"], [data-testid="toolBar"]')) break;
          const cnt = distinctStatusCount(cur);
          if (cnt > 1) break;
          if (cnt === 1 && cur.querySelector('[id$="-author"], [data-testid="User-Name"], a[href*="/status/"]')) {
            box = cur;
            break;
          }
          cur = cur.parentElement;
          depth++;
        }
      }
      if (box && !box.matches(ARTICLE_SEL) && !box.closest(ARTICLE_SEL) && !box.querySelector(NATIVE_ART) && distinctStatusCount(box) === 1) {
        box.setAttribute("data-fl-post", "1");
      }
    }
  }

  function nearArticles() {
    markUntaggedPosts();
    const out = [];
    const vh = window.innerHeight || 900;
    for (const a of document.querySelectorAll(ARTICLE_SEL)) {
      if (!isTopPost(a)) continue;
      if (!watched.has(a)) {
        watched.add(a);
        io.observe(a);
        ioVis.observe(a);
        const r = a.getBoundingClientRect();
        if (r.height > 0 && r.bottom >= -600 && r.top <= vh + 600) near.add(a);
      }
      if (near.has(a)) out.push(a);
    }
    return out;
  }

  const artDomCache = new WeakMap();

  function getArtMeta(a) {
    let c = artDomCache.get(a);
    const unValid = c && c.un && c.un.isConnected && a.contains(c.un);
    const barValid = c && c.bar && c.bar.isConnected && a.contains(c.bar);
    const avValid = c && c.avatarContainer && c.avatarContainer.isConnected && a.contains(c.avatarContainer);
    const un = unValid ? c.un : findUserNameAnchor(a);
    const bar = barValid ? c.bar : findActionBar(a);
    if (bar && (!barStyleCache || barStyleCache.dark !== darkCache)) warmBarStyle(bar);
    const hasFlow = a.querySelector(".fl-flow");
    const rec = un && placed.get(un);
    const needHeader = Boolean(un && (!hasFlow || !rec || !rec.badge.isConnected || (rec.line && rec.line.dataset.xAlignVer !== String(alignVer))));
    const rowValid = c && c.row && c.row.isConnected && a.contains(c.row) && unValid;
    const row = needHeader ? (rowValid ? c.row : headerRow(un, a)) : (rowValid ? c.row : null);
    const slotValid = c && c.slotAnchor && c.slotAnchor.isConnected && a.contains(c.slotAnchor) && unValid;
    const slotAnchor = needHeader ? (slotValid ? c.slotAnchor : (row || verticalSlotAnchor(un, a))) : (slotValid ? c.slotAnchor : null);
    const avatarContainer = avValid ? c.avatarContainer : ([...a.querySelectorAll('[data-testid^="UserAvatar-Container-"], [data-post-avatar]')].find(
      (el) => el.closest(ARTICLE_SEL) === a && !inOwnSub(el, a, QUOTE_OR_CARD_SEL),
    ) || null);
    const existingRing = avatarContainer && avatarContainer.querySelector(":scope > .fl-ring");
    const avatarShape = avatarContainer && (!existingRing || existingRing.dataset.flShape === "?") ? roundness(avatarContainer) : undefined;
    c = { un, bar, row, slotAnchor, avatarContainer, avatarShape };
    artDomCache.set(a, c);
    return c;
  }

  function render() {
    lastRenderAt = performance.now();
    if (!extAlive()) { stopLens(); return; }
    if (!settings) return;
    if (!settings.enabled) { cleanup(); return; }
    applyHtml();
    const t0 = performance.now();
    perf.renders++;
    const arts = nearArticles();

    // 阶段 1（纯读）：复用稳态锚点缓存，只为新增推文读布局，避免逐条读写触发连锁重排
    const metas = new Map();
    for (const a of arts) metas.set(a, getArtMeta(a));

    // 阶段 2（纯写）：批量挂载浏览量、流速标、账号标签与头像光环
    renderCtx = { metaAligns: [], flowSnaps: [], viewStyles: [], stripeChecks: new Set() };
    try {
      for (const a of arts) {
        const m = metas.get(a);
        decorateGrokViews(a, m.bar);
        decorateFlow(a, m);
        if (m.un) decorateTweet(m.un, a, m.slotAnchor);
        decorateAvatar(a, m);
        decorateRadar(a);
      }
      document.querySelectorAll('[data-testid="UserCell"]').forEach((cell) => {
        const nameBlock = cell.querySelector('[dir="ltr"]')?.closest("div");
        decorateCell(cell, nameBlock && nameBlock.parentElement);
      });
      markReplies(arts);
      if (/^\/notifications/.test(location.pathname)) markNotifs();
      ensureCardBtn();
      ensureReviewBtn();
      ensureFansBtn();
      ensureFansBar();
      ensureFollowsBar();
      if (/^\/i\/jf\/creators\/original_content_rewards/.test(location.pathname)) captureReward();

      // 阶段 3（纯读）+ 阶段 4（纯写）：统一完成全部布局测量与样式落盘（整批仅 1 次浏览器回流）
      const ctx = renderCtx;
      renderCtx = null;
      if (ctx.viewStyles.length) {
        for (const [bar, chip] of ctx.viewStyles) syncViewStyleFromBar(bar, chip);
      }
      const stripeReads = [];
      for (const a of ctx.stripeChecks) {
        if (a.isConnected) stripeReads.push(readStripeEdge(a));
      }
      const metaWrites = [];
      for (const item of ctx.metaAligns) {
        const v = computeMetaRowMarginTop(item.row, item.un, item.slotAnchor);
        if (v !== null) metaWrites.push([item.row, v]);
      }
      const snapReads = [];
      const crowdedFixes = [];
      for (const item of ctx.flowSnaps) {
        if (item.mode === "header" && !settings.hideForeign && item.row) {
          avoidOverlays(item.chip, item.art, item.row, item.menu);
          continue;
        }
        if (item.checkFit && item.levels && item.un && crowded(item.un, item.chip)) {
          crowdedFixes.push(item);
        } else {
          const s = computeSnapRight(item.chip, item.art, item.un, item.row);
          if (s) snapReads.push(s);
        }
      }
      for (const r of stripeReads) applyStripeEdge(r.a, r);
      for (const [row, v] of metaWrites) {
        if (row.style.marginTop !== v) row.style.marginTop = v;
        row.dataset.xAlignVer = String(alignVer);
      }
      for (const s of snapReads) applySnapRight(s);
      for (const item of crowdedFixes) {
        let fitted = false;
        for (let i = 1; i < item.levels.length; i++) {
          setChip(item.chip, item.levels[i].t, item.disp.emoji);
          item.chip.dataset.flLevel = String(i);
          if (!crowded(item.un, item.chip)) { fitted = true; break; }
        }
        if (!fitted && item.cell) {
          item.chip.classList.remove("fl-flow-h");
          item.chip.dataset.flPlace = "b";
          item.cell.append(item.chip);
          const bLevels = flowLevels("b", item.disp, "");
          setChip(item.chip, bLevels[0].t, item.disp.emoji);
        } else {
          queueAlign(item.art);
        }
      }
    } finally {
      renderCtx = null;
    }
    updateHud();
    perf.renderMs += performance.now() - t0;
  }

  function scheduleRender() {
    if (timer || renderRaf || !extAlive()) return;
    const elapsed = performance.now() - lastRenderAt;
    if (elapsed >= 75) {
      renderRaf = requestAnimationFrame(() => { renderRaf = 0; render(); });
    } else {
      timer = setTimeout(() => { timer = null; render(); }, Math.max(16, Math.round(75 - elapsed)));
    }
  }

  // 只关心推文和用户行的变化。我们自己插入的东西、页面上无关区域的变动(计时器、悬停、视频进度……)一律忽略。
  const REL = 'article, [role="article"], [data-testid="tweet"], [data-testid="cellInnerDiv"], [data-testid="UserCell"], [data-testid="UserName"], [data-testid="User-Name"], [id$="-author"], [id$="-counts"], button.x-engagement-button, a[href*="/status/"]';
  function isOurs(n) { return n.nodeType === 1 && (n.id === "fl-tip" || n.id === "fl-hud" || n.id === "fl-card-modal" || (typeof n.className === "string" && (n.className.includes("fl-") || n.className.includes("x-meta-row") || n.className.includes("x-local-interactions") || n.className.includes("x-reply-counter")))); }
  const OURS_SEL = ".fl-badge, .x-meta-row, .x-local-interactions, .x-reply-counter, .fl-notif-row, .fl-fans-bar, .fl-fol-bar, .fl-rev-btn, .fl-fansbtn, #fl-auto-overlay, #fl-fans-modal, .fl-flow, .fl-grok-views, .fl-ring, .fl-ring-badge, .fl-line, .fl-avx, .fl-card-btn, #fl-card-modal, #fl-tip, #fl-hud";   // 明确的类名选择器,比 [class*="fl-"] 快得多
  mo = new MutationObserver((muts) => {
    if (!extAlive()) { stopLens(); return; }
    const t0 = performance.now();
    try { onMutations(muts); } finally { perf.mutMs += performance.now() - t0; perf.mutCalls++; }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });

  function onMutations(muts) {
    for (const m of muts) {
      const t = m.target;
      if (t.nodeType === 1 && t.closest && t.closest(OURS_SEL)) continue;   // 我们自己的元素里的变动
      let hit = false;
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || isOurs(n)) continue;
        if (n.matches(REL) || n.querySelector(REL)) { hit = true; break; }
      }
      // X 重绘推文时会把我们加的标/光环/徽标顺手删掉。只听"新增"就不知道,要等别的变动才补回来——表现就是"一会有一会没"
      if (!hit) for (const n of m.removedNodes) { if (isOurs(n) && t.isConnected) { hit = true; break; } }
      if (!hit && t.nodeType === 1 && t.closest && t.closest(REL) && [...m.addedNodes].some((n) => n.nodeType === 1 && !isOurs(n))) hit = true;   // 推文内部新长出的节点(操作栏、头像……)
      if (hit) { scheduleRender(); return; }
    }
  }

  // ---------- 调试条 ----------
  let hud = null;
  function applyDebug() {
    if (settings.debug && !hud) {
      hud = document.createElement("div");
      hud.id = "fl-hud";
      document.documentElement.append(hud);
    } else if (!settings.debug && hud) {
      hud.remove();
      hud = null;
    }
    updateHud();
  }
  function updateHud() {
    if (!hud) return;
    let ver = "?";
    try {
      if (extAlive() && chrome.runtime.getManifest) ver = chrome.runtime.getManifest().version || "?";
    } catch {}
    const shown = document.querySelectorAll(".fl-badge").length;
    const text = `FL v${ver} 数据包:${msgCount} 用户:${users.size} 已显示:${shown} 插件累计耗时:${Math.round(perf.handleMs + perf.renderMs + perf.mutMs)}ms`;
    if (hud.textContent !== text) hud.textContent = text;
  }

  // ---------- 悬停详情卡 ----------
  let tip = null;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function accountAge(createdAt, now) {
    const d = new Date(createdAt);
    if (isNaN(d)) return "";
    const months = Math.floor((now - d.getTime()) / (30.44 * 86400e3));
    const y = Math.floor(months / 12), m = months % 12;
    const span = y > 0 ? `${y} 年${m ? ` ${m} 个月` : ""}` : `${m} 个月`;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")} · ${span}`;
  }

  function tipHtml(handle) {
    const u = users.get(handle);
    if (!u) return "";
    const now = Date.now();
    const stat = stats.get(handle);
    const er = P.engagementOf(stat);
    const rows = [];
    rows.push(["粉丝", u.followers.toLocaleString()]);
    rows.push(["关注", u.following.toLocaleString()]);
    rows.push(["粉丝/关注比", P.fmtRatio(P.ratioOf(u))]);
    if (u.tweets !== null && u.tweets !== undefined) rows.push(["推文数", Number(u.tweets).toLocaleString()]);
    if (u.createdAt) rows.push(["注册", accountAge(u.createdAt, now)]);
    rows.push(["互动率", er === null ? `<span class="dim">样本不足(需浏览量合计 ≥ 2000)</span>` : `${(er * 100).toFixed(2)}%`]);
    if (settings.trackHistory) {
      const d = P.deltaFrom(histFor(handle), u.followers, now);
      if (d) {
        const sign = d.diff > 0 ? "+" : d.diff < 0 ? "" : "±";
        const cls = d.diff > 0 ? "up" : d.diff < 0 ? "down" : "";
        const pct = d.base > 0 ? ` (${sign}${((d.diff / d.base) * 100).toFixed(1)}%)` : "";
        rows.push([`近 ${d.days} 天`, `<span class="${cls}">${sign}${d.diff.toLocaleString()}${pct}</span>`]);
      } else {
        rows.push(["变化", `<span class="dim">已开始记录,明天起显示</span>`]);
      }
    }
    if (settings.tags.domain) {
      const doms = P.pickDomains(u.bio, (domScores.get(handle) || {}).s, settings.customDomains).slice(0, 2);
      rows.push(["内容方向", doms.length ? doms.map((x) => x.name).join(" · ") : `<span class="dim">还看不出来(多刷几条 TA 的推文)</span>`]);
    }
    const rel = u.followedBy && u.iFollow ? "互相关注" : u.followedBy ? "TA 关注了你" : u.iFollow ? "你关注了 TA" : "";
    if (rel) rows.push(["关系", rel]);
    const st = P.statusOf(u);
    const stLines = st.items.map((i) => `<div class="fl-tip-st l${i.level}">${i.icon} ${esc(i.text)}</div>`).join("");
    const stBlock = `<div class="fl-tip-sec">账号状态</div>` + (st.risk >= 1 ? "" : `<div class="fl-tip-st dim">没发现风险标记</div>`) + stLines;
    return `<div class="fl-tip-h">@${esc(handle)}</div>` +
      rows.map(([k, v]) => `<div class="fl-tip-r"><span>${k}</span><b>${v}</b></div>`).join("") + stBlock;
  }

  function placeTip(anchor, html) {
    if (!tip) {
      tip = document.createElement("div");
      tip.id = "fl-tip";
      document.documentElement.append(tip);
    }
    tip.innerHTML = html;
    tip.dataset.theme = isDarkBg() ? "dark" : "light";
    tip.style.display = "block";
    const r = anchor.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - tw - 8);
    let top = r.bottom + 6;
    if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 6);
    tip.style.left = left + "px";
    tip.style.top = top + "px";
  }

  let tipBadge = null;
  function showTip(badge) {
    tipBadge = badge;
    if (!settings || !settings.hoverCard) return;
    placeTip(badge, tipHtml(badge.dataset.flHandle));
  }
  function hideTip() { if (tip) tip.style.display = "none"; }

  window.addEventListener("scroll", hideTip, { passive: true });
  window.addEventListener("resize", () => { alignVer++; barStyleCache = null; scheduleRender(); }, { passive: true });

  init();
})();
