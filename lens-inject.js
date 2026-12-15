// 运行在页面主世界:只读 X 自己发出的 GraphQL 响应,不主动发任何请求。
// 对 X 自己的请求尽量不添乱:
//   1. 只给"可能带粉丝数"的接口挂钩(时间线、推文、搜索、关注列表、用户资料……),通知数、私信设置这类直接放过
//   2. fetch 不包成 async 函数(那会让 X 的每个请求多等一个微任务),直接把原来的 Promise 还给 X
//   3. 响应里没有粉丝数就丢掉,不传给内容脚本(原生字符串查找,很快)
(() => {
  if (window.__xLocalLensInjected) return;
  window.__xLocalLensInjected = true;
  const SOURCE = "x-local-lens";
  const isGraphql = (url) => typeof url === "string" && url.includes("/graphql/");
  const isApi = (url) => typeof url === "string" && (url.includes("/graphql/") || url.includes("/i/api/") || url.includes("api.x.com/"));
  const relevant = (text) => typeof text === "string" && (
    text.includes('"relationship_counts"')
    || text.includes('"followers_count"')
    || text.includes('"favorite_count"')
    || text.includes('"ext_views"')
    || text.includes('"created_at_ms"')
    || text.includes('"ViewCountInfo"')
    || text.includes('"globalObjects"')
    || text.includes('"view_count"')
    || text.includes('"retweeted_status"')
    || text.includes('"retweeted_tweet"')
    || (text.includes('"views"') && text.includes('"rest_id"'))
    || (text.includes('"viewer_v2"') && text.includes('"screen_name"'))
  );
  const wanted = (url) => isApi(url) && !/\.(?:png|jpe?g|gif|webp|css|js)(?:\?|$)/i.test(url) && !/\/(?:client_event|ces\/|jot|badge_count|live_pipeline)/i.test(url);

  // 接口名(URL 里 /graphql/<哈希>/<接口名>)一起传过去:内容脚本靠它认出"粉丝列表"这种响应
  const opOf = (url) => { const m = /\/graphql\/[^/]+\/([A-Za-z0-9_]+)/.exec(String(url || "")); return m ? m[1] : ""; };
  const recentEmits = new Set();
  const sigOfText = (text) => `${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`;
  const rememberEmit = (text) => {
    const sig = sigOfText(text);
    recentEmits.add(sig);
    if (recentEmits.size > 120) {
      let n = recentEmits.size - 80;
      for (const k of recentEmits) {
        if (n-- <= 0) break;
        recentEmits.delete(k);
      }
    }
    return sig;
  };
  const emit = (text, url) => {
    if (typeof text !== "string" || text.length < 40) return;
    // 你自己发出的回复(CreateTweet)不一定带粉丝数,也要转给内容脚本:回复复盘要用
    if (relevant(text) || opOf(url) === "CreateTweet") {
      rememberEmit(text);
      window.postMessage({ source: SOURCE, body: text, op: opOf(url) }, "*");
    }
  };

  // 列表接口(粉丝 / 认证粉丝 / 正在关注)的限流信息:X 每 15 分钟只给 50 次。内容脚本靠它知道还剩几次、什么时候恢复,不会把额度烧光。
  // 只传四个数字(上限、剩余、恢复时间、状态码)
  const isListOp = (url) => /\/graphql\/[^/]+\/(?:BlueVerifiedFollowers|Followers|Following)(?:\?|$)/.test(url);
  const emitRl = (url, status, hdr) => {
    try {
      const rem = hdr("x-rate-limit-remaining");
      if (rem === null || rem === undefined) return;
      window.postMessage({ source: SOURCE, rl: { op: opOf(url), status, limit: Number(hdr("x-rate-limit-limit")), remaining: Number(rem), reset: Number(hdr("x-rate-limit-reset")) } }, "*");
    } catch (_) {}
  };

  // 实验:只在「原创内容奖励」页和「账号分析」页上,把和曝光/奖励有关的响应原样发给内容脚本,存在本地,供排查(这两页用的是 X 的另一套接口)
  const onDiagPage = () => /^\/i\/(?:jf\/creators|account_analytics)/.test(location.pathname);
  const diagUrl = (url) => typeof url === "string" && (url.includes("/i/api/") || url.includes("api.x.com/")) && !/\.(?:png|jpe?g|gif|webp|css|js)(?:\?|$)/.test(url);
  const emitDiag = (text, url, status) => {
    if (typeof text !== "string" || text.length < 80 || text.length > 4e6) return;
    if (!/impression|reward|creator|monetiz|eligib|verified_home|analytics|revenue/i.test(text)) return;
    window.postMessage({ source: SOURCE, dx: { url: String(url).replace(/\?.*$/, "").slice(0, 160), status, body: text.slice(0, 60000), at: Date.now() } }, "*");
  };

  // 账号分析页的「每日曝光」查询:整体曝光、蓝 V 曝光都在里面。只认这一个接口,响应里有 current_time_series 才转发
  const urlOf = (input) => (typeof input === "string" ? input : input && (input.url || input.href) ? String(input.url || input.href) : "");
  const isAO = (url) => typeof url === "string" && /\/graphql\/[^/]+\/accountOverview(?:Daily)?Query(?:\?|$)/i.test(url);
  const emitAO = (t) => { if (typeof t === "string" && t.includes("current_time_series") && t.length < 8e6) window.postMessage({ source: SOURCE, ao: t }, "*"); };

  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);               // X 拿到的就是它自己的 Promise,不多等任何东西
    try {
      const url = urlOf(args[0]);
      if (isAO(url)) p.then((res) => { try { res.clone().text().then(emitAO).catch(() => {}); } catch (_) {} }, () => {});
      if (onDiagPage() && diagUrl(url)) p.then((res) => {
        try {
          res.clone().text().then((t) => {
            emitDiag(t, url, res.status);
            if (!isAO(url) && t.includes("current_time_series")) emitAO(t);
          }).catch(() => {});
        } catch (_) {}
      }, () => {});
      if (wanted(url)) p.then((res) => {
        try { res.clone().text().then((t) => emit(t, url)).catch(() => {}); } catch (_) {}
        if (isListOp(url)) emitRl(url, res.status, (k) => res.headers.get(k));
      }, () => {});
    } catch (_) {}
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    const u = urlOf(url);
    const readXhrText = () => {
      if (this.responseType === "" || this.responseType === "text") return this.responseText;
      if (this.responseType === "json" && this.response) return JSON.stringify(this.response);
      return "";
    };
    if (isAO(u)) this.addEventListener("load", () => { try { const t = readXhrText(); if (t) emitAO(t); } catch (_) {} });
    if (onDiagPage() && diagUrl(u)) this.addEventListener("load", () => {
      try {
        const t = readXhrText();
        if (t) {
          emitDiag(t, u, this.status);
          if (!isAO(u) && t.includes("current_time_series")) emitAO(t);
        }
      } catch (_) {}
    });
    if (wanted(u)) {
      this.addEventListener("load", () => {
        try { const t = readXhrText(); if (t) emit(t, u); } catch (_) {}
        if (isListOp(u)) emitRl(u, this.status, (k) => this.getResponseHeader(k));
      });
    }
    return origOpen.call(this, method, url, ...rest);
  };

  // X 新版 x-web 首屏数据通过 SSR 流式反序列化走 JSON.parse 注入，不触发 fetch/XHR。
  // 延迟到微任务队列后再按签名去重：优先保留 fetch/XHR 带出的精确 op（如 Followers），只补抓 SSR 注入的包。
  const origJsonParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    if (typeof text === "string" && text.length >= 160 && reviver === undefined) {
      if (text.includes('"current_time_series"')) {
        setTimeout(() => emitAO(text), 0);
      }
      if (relevant(text)) {
        const sig = sigOfText(text);
        setTimeout(() => {
          if (!recentEmits.has(sig)) emit(text, "");
        }, 0);
      }
    }
    return origJsonParse.call(this, text, reviver);
  };
})();
