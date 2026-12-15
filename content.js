(() => {
  const REPLY_EDITOR = 'textarea[aria-label*="reply" i], textarea[aria-label*="回复"], textarea[aria-label*="回覆"], div[role="textbox"][contenteditable="true"][aria-label*="reply" i], div[role="textbox"][contenteditable="true"][aria-label*="回复"], div[role="textbox"][contenteditable="true"][aria-label*="回覆"]';
  const EDITOR = `[data-testid="tweetTextarea_0"], ${REPLY_EDITOR}`;
  const ARTICLE = 'article, [data-xrc-post="1"]';
  const SUBMIT = '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]';
  const REPLY = '[data-testid="reply"]';
  const REPLY_LABEL = /^(?:reply|回复|回覆)$/i;
  const POST_LABEL = /^(?:post|发帖|發帖|發布|发布)$/i;
  const POST_TEXT = '[data-testid="tweetText"], div.whitespace-pre-wrap.wrap-anywhere.text-primary';
  const TOAST = '[data-testid="toast"], [data-sonner-toast], section[aria-label$="alt+T" i] li';
  const PROFILE = '[data-testid="AppTabBar_Profile_Link"], nav a:is([aria-label="Profile" i], [aria-label="个人资料"], [aria-label="個人資料"], [aria-label="個人檔案"])';
  const ACCOUNT_MENU = '[data-testid="SideNav_AccountSwitcher_Button"], button:is([aria-label*="Account menu" i], [aria-label*="账号菜单"], [aria-label*="帳號選單"], [aria-label*="Switch account" i], [aria-label*="切换账号"])';
  const USER_NAME = '[data-testid="User-Name"]';
  const QUOTE_OR_CARD = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], [id$="-attachments"]';
  const MEDIA_OR_BODY = `${POST_TEXT}, ${QUOTE_OR_CARD}, [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="toolBar"], [id$="-text"], [id$="-counts"]`;
  const REPLY_CONTEXT = /^(?:(?:replying to)\s+|(?:正在回复|回复给|回复|正在回覆|回覆給|回覆)\s*)@([a-z0-9_]{1,15})\b/i;
  const CONVERSATION = /^(?:timeline:\s*)?conversation$|^(?:(?:时间线|時間軸|時間線)[：:]\s*)?(?:对话|對話|會話)$/i;
  const THREAD_UP = '.r-1bimlpy.r-ipm5af.r-zchlnj';
  const THREAD_DOWN = '.r-1bimlpy.r-14gqq1x.r-16y2uox';
  const dialogs = new WeakMap();
  const interactionBadges = new Map();
  const seenToasts = new Set();
  const seenNotices = new WeakSet();
  const pendingReplies = [];
  const unlinkedReplies = [];
  const lifecycle = new AbortController();
  const observer = new MutationObserver(queueRefresh);
  let lastReplyClick;
  let lastDetectedAccount = null;
  let storedViewerHandle = null;
  let masterEnabled = true;
  let interactionBadgeEnabled = true;
  let refreshQueued = false;
  let interactions;

  function pruneMetaRow(row) {
    if (row && row.classList.contains("x-meta-row") && !row.children.length) row.remove();
  }

  function clearBadges() {
    for (const badge of interactionBadges.values()) {
      const parent = badge.parentElement;
      badge.remove();
      pruneMetaRow(parent);
    }
    interactionBadges.clear();
  }

  function stopContentScript() {
    observer.disconnect();
    lifecycle.abort();
    clearBadges();
  }

  function extAlive() {
    try {
      return !lifecycle.signal.aborted && typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  async function send(message) {
    if (!extAlive()) {
      stopContentScript();
      return null;
    }
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      let alive = false;
      try { alive = Boolean(chrome.runtime?.id); } catch {}
      if (alive && !/extension context invalidated/i.test(error?.message || "")) throw error;
      stopContentScript();
      return null;
    }
  }

  function readPost(article) {
    const text = [...article.querySelectorAll(POST_TEXT)].find((node) => node.closest(ARTICLE) === article
      && !node.closest('form, [aria-hidden="true"], [data-testid="quoteTweet"], [data-testid="card.wrapper"]'));
    return text?.innerText.trim().slice(0, 4000) || "";
  }

  function statusId(path) {
    return path.match(/\/status\/(\d+)(?:\/|$)/)?.[1];
  }

  function inOwnSub(el, article, sel) {
    if (!el || !el.closest) return false;
    const hit = el.closest(sel);
    return Boolean(hit && hit !== article && (!article || article.contains(hit)));
  }

  function isRetweetShell(art) {
    if (!art) return false;
    const inner = [...art.querySelectorAll(ARTICLE)].find(
      (child) => child !== art && child.parentElement?.closest(ARTICLE) === art,
    );
    if (!inner) return false;
    const hasOwnStatus = [...art.querySelectorAll('a[href*="/status/"]')].some(
      (link) => link.closest(ARTICLE) === art,
    );
    const hasOwnBar = [...art.querySelectorAll('[id$="-counts"], [role="group"], button.x-engagement-button, [data-testid="reply"]')].some(
      (b) => b.closest(ARTICLE) === art,
    );
    return !hasOwnStatus && !hasOwnBar;
  }

  function isTopPost(a) {
    if (!a || isRetweetShell(a)) return false;
    const parentArt = a.parentElement && a.parentElement.closest(ARTICLE);
    if (!parentArt) return true;
    return isRetweetShell(parentArt);
  }

  function owningLinks(article) {
    return [...article.querySelectorAll('a[href*="/status/"]')].filter((link) => link.origin === location.origin
      && link.closest(ARTICLE) === article
      && !inOwnSub(link, article, `${QUOTE_OR_CARD}, ${POST_TEXT}`)
      && /^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/\d+(?:\/(?:photo|video)\/\d+|\/(?:analytics|history))?\/?$/i.test(link.pathname));
  }

  function canonicalStatusPathname(link) {
    const match = link?.pathname.match(/^(\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/\d+)/i);
    return match ? match[1] : "";
  }

  function articleLink(article) {
    const links = owningLinks(article);
    const exact = links.filter((link) => /^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/\d+\/?$/i.test(link.pathname));
    const direct = exact.find((link) => link.matches('[id$="-time"], .x-link.inline-flex.w-fit') || link.querySelector("time"))
      || links.find((link) => link.matches('[id$="-time"]') || link.querySelector("time"));
    if (direct) return direct;
    if (new Set(exact.map((link) => link.pathname.replace(/\/$/, ""))).size === 1) return exact[0];
    const canonical = links.map((link) => ({ link, path: canonicalStatusPathname(link) })).filter((item) => item.path);
    return new Set(canonical.map((item) => item.path.toLowerCase())).size === 1 ? canonical[0].link : null;
  }

  function articleId(article) {
    return statusId(articleLink(article)?.pathname || "");
  }

  function profileHandle(link) {
    if (link?.origin !== location.origin) return null;
    return link.pathname.match(/^\/([a-z0-9_]{1,15})\/?$/i)?.[1]?.toLowerCase() || null;
  }

  function postIdentity(article) {
    const link = articleLink(article);
    const id = statusId(link?.pathname || "");
    const rawHandle = link?.pathname.match(/^\/([a-z0-9_]{1,15})\/status\//i)?.[1]?.toLowerCase();
    const handle = rawHandle && rawHandle !== "i" ? rawHandle : null;
    if (id && handle) return { id, handle };
    if (id) {
      const authorEl = article.querySelector(`${USER_NAME}, [id$="-author"]`);
      const authorHref = [...(authorEl?.querySelectorAll('a[href]') || article.querySelectorAll('a[href]'))]
        .filter((a) => a.closest(ARTICLE) === article && !a.closest(`${QUOTE_OR_CARD}, ${POST_TEXT}, [data-testid="replyingTo"]`))
        .map(profileHandle)
        .find((h) => h && !["home", "explore", "notifications", "messages", "i", "settings", "search"].includes(h));
      if (authorHref) return { id, handle: authorHref };
    }
    if (!owningLinks(article).length && isTopPost(article)) {
      const m = location.pathname.match(/^\/([a-z0-9_]{1,15})\/status\/(\d+)/i);
      if (m && m[1].toLowerCase() !== "i" && badgeAnchor(article, m[1].toLowerCase())) {
        return { id: m[2], handle: m[1].toLowerCase() };
      }
    }
    return null;
  }

  function findDetail() {
    const id = statusId(location.pathname);
    if (!id) return null;
    const root = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector("main") || document;
    const articles = [...root.querySelectorAll(ARTICLE)].filter((article) => article.getClientRects().length);
    const article = articles.find((item) => articleId(item) === id)
      || articles.find((item) => owningLinks(item).some((link) => statusId(link.pathname) === id));
    return article ? { id, post: readPost(article), article, author: postIdentity(article)?.handle } : null;
  }

  function targetFromArticle(article) {
    if (!article) return null;
    const ident = postIdentity(article);
    const id = ident?.id || articleId(article) || statusId(location.pathname);
    return id ? { id, author: ident?.handle } : null;
  }

  function replyTarget(editor) {
    const dialog = editor.closest('[role="dialog"]');
    if (dialog) {
      if (!dialogs.has(dialog) && lastReplyClick && performance.now() - lastReplyClick.time < 10000) {
        const visiblePost = dialog.querySelector(ARTICLE);
        const visibleId = visiblePost && articleId(visiblePost);
        if (!visibleId || !lastReplyClick.id || visibleId === lastReplyClick.id) {
          dialogs.set(dialog, lastReplyClick);
          lastReplyClick = null;
        }
      }
      if (dialogs.has(dialog)) return dialogs.get(dialog);
      const visiblePost = [...dialog.querySelectorAll(ARTICLE)].find((item) => !item.contains(editor));
      if (visiblePost) return targetFromArticle(visiblePost);
      return findDetail();
    }

    if (!editor.closest('[data-testid="primaryColumn"], main')) return null;
    const target = findDetail();
    const owner = editor.closest(ARTICLE);
    if (!owner) return target;
    if (target?.article && owner === target.article) return target;
    return targetFromArticle(owner);
  }

  function actualEditor(outer) {
    return outer.matches('textarea, [contenteditable="true"]') ? outer : outer.querySelector('[contenteditable="true"]');
  }

  function findSubmit(editor) {
    const isSubmitBtn = (button) => {
      const text = button.innerText?.trim() || button.getAttribute("aria-label")?.trim() || "";
      return (REPLY_LABEL.test(text) || POST_LABEL.test(text)) && button.getClientRects().length;
    };
    const form = editor.closest("form");
    if (form && form.querySelectorAll(EDITOR).length <= 1) {
      const formSubmit = form.querySelector(SUBMIT)
        || [...form.querySelectorAll('button, [role="button"]')].find(isSubmitBtn);
      if (formSubmit) return formSubmit;
    }
    for (let parent = editor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const editors = parent.querySelectorAll(EDITOR);
      if (editors.length > 1) return null;
      const submit = parent.querySelector(SUBMIT)
        || [...parent.querySelectorAll('button, button.x-button, button[type="submit"]')].find(isSubmitBtn);
      if (submit) return submit;
      if (parent.matches('[role="dialog"], [data-testid="primaryColumn"], main')) return null;
    }
    return null;
  }

  function editorText(editor) {
    return (editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText)?.trim() || "";
  }

  function detectAccountHandle() {
    if (document.querySelector('[data-testid="loginButton"]')) {
      lastDetectedAccount = null;
      return null;
    }
    const profile = profileHandle(document.querySelector(PROFILE))
      || profileHandle([...document.querySelectorAll('nav a[href]')].find((a) => /^(?:profile|个人资料|個人資料|個人檔案)$/i.test(a.textContent.trim() || a.querySelector('[data-label]')?.getAttribute('data-label') || '')));
    if (profile) {
      lastDetectedAccount = profile;
      return profile;
    }
    const switcher = document.querySelector(ACCOUNT_MENU)
      || (document.querySelector('nav') && [...document.querySelectorAll('div.sticky button, aside button')].find((b) => /@[a-z0-9_]{1,15}\b/i.test(b.textContent || '')));
    const switcherMatch = switcher?.textContent.match(/@([a-z0-9_]{1,15})\b/i)?.[1]?.toLowerCase();
    if (switcherMatch) {
      lastDetectedAccount = switcherMatch;
      return switcherMatch;
    }
    return lastDetectedAccount || storedViewerHandle || null;
  }

  function interactionState() {
    const account = detectAccountHandle();
    if (interactions?.account === account) return interactions;
    clearBadges();
    interactions = account ? {
      account,
      roots: new Set(),
      known: new Set(),
      waiting: new Map(),
      visibleProfiles: new Map(),
      sentProfiles: new Map(),
      counts: null,
      loading: false,
    } : null;
    return interactions;
  }

  function readTextWithAlt(node) {
    if (!node) return "";
    let out = "";
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue || "";
      } else if (child instanceof Element) {
        if (child.matches('svg, [aria-hidden="true"]')) continue;
        if (child instanceof HTMLImageElement) out += child.alt || "";
        else out += readTextWithAlt(child);
      }
    }
    return out.replace(/\s+/g, " ").trim();
  }

  function validAvatarSrc(src) {
    return typeof src === "string" && /^https:\/\/(?:pbs|abs)\.twimg\.com\/(?:profile_images|sticky\/default_profile_images)\//i.test(src)
      ? src : null;
  }

  function rememberProfile(state, handle, name, avatar) {
    if (!state || !handle || (!name && !avatar)) return;
    const prev = state.visibleProfiles.get(handle);
    const next = {
      name: name || prev?.name || null,
      avatar: avatar || prev?.avatar || null,
    };
    if (!next.name && !next.avatar) return;
    if (prev && prev.name === next.name && prev.avatar === next.avatar) return;
    state.visibleProfiles.delete(handle);
    state.visibleProfiles.set(handle, next);
    if (state.visibleProfiles.size > 300) {
      const oldest = state.visibleProfiles.keys().next().value;
      if (oldest) state.visibleProfiles.delete(oldest);
    }
  }

  function extractArticleProfile(article, handle) {
    const insideCard = (el) => el.closest('[data-testid="quoteTweet"], [data-testid="card.wrapper"], [data-testid="socialContext"], [id$="-attachments"]');
    let avatar = null;
    for (const img of article.querySelectorAll('img[src]')) {
      if (img.closest(ARTICLE) !== article || insideCard(img)) continue;
      const src = validAvatarSrc(img.src);
      if (!src) continue;
      const link = img.closest('a[href]');
      const container = img.closest('[data-testid^="UserAvatar-Container-"]');
      const matchesContainer = container?.getAttribute('data-testid')?.toLowerCase() === `useravatar-container-${handle}`;
      const inTweetAvatar = Boolean(img.closest('[data-testid="Tweet-User-Avatar"], [data-post-avatar]'));
      if ((link && profileHandle(link) === handle) || matchesContainer || inTweetAvatar) {
        avatar = src;
        break;
      }
    }

    let name = null;
    const anchor = badgeAnchor(article, handle);
    if (anchor) {
      for (const link of anchor.querySelectorAll('a[href]')) {
        if (link.closest(ARTICLE) !== article || insideCard(link)) continue;
        if (profileHandle(link) !== handle || link.querySelector('img[src*="profile_images"]')) continue;
        const text = readTextWithAlt(link);
        if (text && text.toLowerCase() !== `@${handle}`) {
          name = text.slice(0, 80);
          break;
        }
      }
    }
    if (!name) {
      for (const link of article.querySelectorAll('a[href]')) {
        if (link.closest(ARTICLE) !== article || insideCard(link)) continue;
        if (profileHandle(link) !== handle || link.querySelector('img[src*="profile_images"]')) continue;
        const text = readTextWithAlt(link);
        if (text && text.toLowerCase() !== `@${handle}` && !text.startsWith("@")) {
          name = text.slice(0, 80);
          break;
        }
      }
    }
    return { name, avatar };
  }

  function collectProfileHeader(state) {
    const match = location.pathname.match(/^\/([a-z0-9_]{1,15})(?:\/(?:with_replies|highlights|media|likes|articles))?\/?$/i);
    const handle = match?.[1]?.toLowerCase();
    if (!handle || ["home", "explore", "notifications", "messages", "i", "search", "settings", "compose"].includes(handle)) return;
    if (handle !== state.account && !state.counts?.[handle]) return;

    const userName = document.querySelector('[data-testid="UserName"]');
    let name = null;
    if (userName) {
      for (const line of (userName.innerText || "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && trimmed.toLowerCase() !== `@${handle}` && !trimmed.startsWith("@")) {
          name = trimmed.slice(0, 80);
          break;
        }
      }
    }
    const avatarImg = document.querySelector(`[data-testid="UserAvatar-Container-${handle}" i] img[src]`)
      || document.querySelector(`a[href="/${handle}/photo" i] img[src]`);
    const avatar = validAvatarSrc(avatarImg?.src);
    rememberProfile(state, handle, name, avatar);
  }

  function collectPendingProfiles(state) {
    const pendingPeers = new Set();
    for (const item of state.waiting.values()) pendingPeers.add(item.peer);
    const profiles = {};
    for (const [handle, prof] of state.visibleProfiles) {
      if (handle !== state.account && !state.counts?.[handle] && !pendingPeers.has(handle)) continue;
      const sig = `${prof.name || ""}\0${prof.avatar || ""}`;
      if (state.sentProfiles.get(handle) === sig) continue;
      profiles[handle] = prof;
    }
    return profiles;
  }

  function observeInteraction(state, id, parentId, peer, direction) {
    if (state && id && parentId && id !== parentId && peer && peer !== state.account
        && !state.known.has(id) && !state.waiting.has(id)) {
      state.waiting.set(id, { id, parentId, peer, direction });
    }
  }

  function explicitReplyOwner(article) {
    const marker = article.querySelector('[data-testid="replyingTo"]');
    if (marker?.closest(ARTICLE) === article) {
      const owner = profileHandle(marker.querySelector('a[href]'));
      if (owner) return owner;
    }
    for (const node of article.querySelectorAll('div, span, button')) {
      const label = node.textContent.trim();
      if (label.length > 120) continue;
      const handle = label.match(REPLY_CONTEXT)?.[1]?.toLowerCase();
      if (!handle || node.closest(ARTICLE) !== article
          || node.closest(`${POST_TEXT}, form, blockquote, [data-testid="quoteTweet"], [data-testid="card.wrapper"], [aria-hidden="true"]`)) continue;
      if (node.querySelector(`${ARTICLE}, ${POST_TEXT}, form`)) continue;
      return handle;
    }
    return null;
  }

  function conversationRows(article) {
    const legacy = article.closest('[data-testid="cellInnerDiv"]');
    if (legacy) {
      const list = legacy.parentElement;
      return CONVERSATION.test(list?.parentElement?.getAttribute('aria-label')?.trim() || '') ? { row: legacy, list, legacy: true } : null;
    }
    const section = article.closest('section');
    const title = section?.getAttribute('aria-label') || section?.querySelector('h2')?.textContent || '';
    const list = article.closest('li')?.parentElement;
    if (!CONVERSATION.test(title.trim()) || !list?.matches('ul, ol, [role="list"]')) return null;
    if (list.parentElement.closest('li, article')) return null;
    return { row: article.closest('li'), list, legacy: false };
  }

  function postInRow(row) {
    const articles = row && [...row.querySelectorAll(ARTICLE)].filter((article) =>
      isTopPost(article) && (!row.matches('li') || article.closest('li') === row));
    return articles?.length === 1 ? articles[0] : null;
  }

  function atConversationStart(row, legacy) {
    if (row !== row.parentElement?.firstElementChild) return false;
    // A legacy conversation virtualizes cells. A first rendered cell below offset zero may have hidden ancestors.
    return !legacy || /^translateY\(0(?:\.0+)?px\)$/.test(row.style.transform);
  }

  function rootPostInConversation(state, detail, context) {
    const root = postInRow(context.list.firstElementChild);
    const post = root && postIdentity(root);
    if (!post || !atConversationStart(context.list.firstElementChild, context.legacy)
        || explicitReplyOwner(root) || root.querySelector(THREAD_UP)) return null;
    if (root !== detail.article && !context.legacy) return null;
    state.roots.add(post.id);
    return { ...post, article: root };
  }

  function previousPost(row) {
    for (let previous = row.previousElementSibling; previous; previous = previous.previousElementSibling) {
      const post = postInRow(previous);
      if (post || previous.textContent.trim() || previous.querySelector(ARTICLE)) return post;
    }
    return null;
  }

  function collectConversationReplies(state) {
    const detail = findDetail();
    const context = detail && conversationRows(detail.article);
    if (!context) return;
    if (detail.article.querySelector(THREAD_UP) || explicitReplyOwner(detail.article)) state.roots.delete(detail.id);
    const root = rootPostInConversation(state, detail, context);
    if (!root) return;

    if (detail.article !== root.article) {
      state.roots.delete(detail.id);
      if (context.legacy && previousPost(context.row) === root.article
          && root.article.querySelector(THREAD_DOWN) && detail.article.querySelector(THREAD_UP)) {
        collectDirectReply(state, detail.article, root);
      }
      return;
    }

    for (let row = context.row.nextElementSibling; row; row = row.nextElementSibling) {
      const article = postInRow(row);
      if (!article) {
        if (row.textContent.trim() || row.querySelector(ARTICLE)) break;
        continue;
      }
      if (article.querySelector(THREAD_UP)) continue;
      collectDirectReply(state, article, root);
    }
  }

  function collectDirectReply(state, article, root) {
    const reply = postIdentity(article);
    if (!reply || state.known.has(reply.id) || state.waiting.has(reply.id)) return;
    const recipient = explicitReplyOwner(article);
    if (recipient && recipient !== root.handle) return;
    if (reply.handle === state.account) observeInteraction(state, reply.id, root.id, root.handle, "sent");
    else if (root.handle === state.account) observeInteraction(state, reply.id, root.id, reply.handle, "received");
  }

  function badgeAnchor(article, handle) {
    const legacyName = [...article.querySelectorAll(`${USER_NAME}, [id$="-author"]`)]
      .find((el) => el.closest(ARTICLE) === article && !el.closest('[data-testid="socialContext"]') && !inOwnSub(el, article, QUOTE_OR_CARD));
    if (legacyName && (!handle || [...legacyName.querySelectorAll('a[href]')].some((a) => profileHandle(a) === handle) || legacyName.textContent.toLowerCase().includes('@' + handle))) {
      return legacyName;
    }
    const links = [...article.querySelectorAll('a[href]')].filter((link) => link.closest(ARTICLE) === article
      && profileHandle(link) === handle
      && !link.closest('[data-testid="replyingTo"], [data-testid="socialContext"]')
      && !inOwnSub(link, article, `${QUOTE_OR_CARD}, ${POST_TEXT}`));
    const username = links.find((link) => link.textContent.trim().toLowerCase() === "@" + handle)
      || links.find((link) => link.textContent.trim().toLowerCase().includes("@" + handle))
      || links.find((link) => !link.querySelector('img[src*="profile_images"]') && readTextWithAlt(link));
    const bui = username?.closest('div[id^="base-ui-"]');
    return (bui && !bui.querySelector('[data-testid="socialContext"]')) ? bui : username?.parentElement;
  }

  function verticalInsertionAnchor(anchor, article) {
    if (anchor.matches('[id$="-author"], [data-testid="User-Name"]')) {
      let cur = anchor.parentElement;
      for (let depth = 1; cur && cur !== article && depth < 6; depth++) {
        const rs = getComputedStyle(cur);
        const isRow = (rs.display.includes("flex") && rs.flexDirection.startsWith("row")) || rs.display.includes("grid");
        if (isRow && !cur.querySelector(MEDIA_OR_BODY)) {
          const hasOuterButton = [...cur.querySelectorAll('button, [role="button"], [aria-label*="Grok" i], a[href*="grok"], [data-testid="caret"]')].some(
            (b) => !anchor.contains(b) && !b.closest('a[href*="/status/"]'),
          );
          if (hasOuterButton) return cur;
        }
        const parent = cur.parentElement;
        if (!parent || parent === article || parent.querySelector(MEDIA_OR_BODY)) break;
        cur = parent;
      }
    }
    let node = anchor;
    while (node && node !== article) {
      const parent = node.parentElement;
      if (!parent) break;
      const style = getComputedStyle(parent);
      const isRow = style.display.includes("flex") && style.flexDirection.startsWith("row");
      if (!isRow) return node;
      if (parent === article || parent.querySelector(MEDIA_OR_BODY)) return node;
      node = parent;
    }
    return anchor;
  }

  function alignMetaRow(row, anchor, slotAnchor) {
    if (!row || !slotAnchor) return;
    const sr = slotAnchor.getBoundingClientRect();
    if (!sr.height) return;
    let textTop = Infinity;
    let textBottom = sr.top;
    for (const n of slotAnchor.querySelectorAll("a, span, time")) {
      if (n.closest('button, [role="button"], .fl-badge, .fl-rd, .fl-flow, .x-local-interactions, .x-reply-counter')) continue;
      if (!n.textContent || !n.textContent.trim()) continue;
      const r = n.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.height <= 42 && r.bottom <= sr.bottom + 2) {
        if (r.top < textTop) textTop = r.top;
        if (r.bottom > textBottom) textBottom = r.bottom;
      }
    }
    if (textBottom <= sr.top && anchor) {
      const ar = anchor.getBoundingClientRect();
      textTop = ar.top;
      textBottom = ar.bottom;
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
    const v = `${mt}px`;
    if (row.style.marginTop !== v) row.style.marginTop = v;
  }

  function ensureMetaRow(slotAnchor) {
    if (!slotAnchor || !slotAnchor.parentElement) return null;
    const next = slotAnchor.nextElementSibling;
    if (next && next.classList.contains("x-meta-row")) return next;
    const row = document.createElement("div");
    row.className = "x-meta-row";
    slotAnchor.after(row);
    return row;
  }

  function renderInteraction(article, anchor, counts) {
    const slotAnchor = verticalInsertionAnchor(anchor, article);
    const row = ensureMetaRow(slotAnchor);
    if (!row) return;
    let badge = interactionBadges.get(article);
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "x-reply-counter";
      badge.title = "只统计直接留在对方原帖下的一级评论。打开原帖评论区可补记。";
      badge.append(document.createElement("span"), document.createElement("span"));
      interactionBadges.set(article, badge);
    }
    const labels = [`回我 ${counts?.received || 0}`, `我回 ${counts?.sent || 0}`];
    for (const [index, label] of labels.entries()) {
      if (badge.children[index].textContent !== label) badge.children[index].textContent = label;
    }
    const oldParent = badge.parentElement;
    const primary = row.querySelector(".x-local-interactions");
    if (primary) {
      if (primary.nextElementSibling !== badge) primary.after(badge);
    } else if (row.firstElementChild !== badge) {
      row.prepend(badge);
    }
    if (oldParent && oldParent !== row) pruneMetaRow(oldParent);
    alignMetaRow(row, anchor, slotAnchor);
  }

  function syncInteractions(state) {
    const profiles = collectPendingProfiles(state);
    const profileEntries = Object.entries(profiles);
    if (state.loading || (state.counts && !state.waiting.size && !profileEntries.length)) return;
    state.loading = true;
    const observations = [...state.waiting.values()].slice(0, 200);
    send({ type: "reply-interactions", account: state.account, observations, profiles }).then((result) => {
      if (state !== interactions || !result?.counts) return;
      state.counts = result.counts;
      for (const { id } of observations) {
        state.waiting.delete(id);
        state.known.add(id);
      }
      for (const [handle, prof] of profileEntries) {
        state.sentProfiles.set(handle, `${prof.name || ""}\0${prof.avatar || ""}`);
      }
      queueRefresh();
    }).catch(() => {}).finally(() => { state.loading = false; });
  }

  function markUntaggedPosts(timeline) {
    if (!timeline) return;
    const NATIVE_ART = 'article';
    const distinctStatusCount = (root) => {
      const ids = new Set();
      for (const a of root.querySelectorAll('a[href*="/status/"]')) {
        if (a.closest(QUOTE_OR_CARD) || a.closest(POST_TEXT)) continue;
        const m = (a.getAttribute("href") || "").match(/\/status\/(\d+)/);
        if (m) ids.add(m[1]);
        if (ids.size > 1) return ids.size;
      }
      return ids.size;
    };
    for (const tagged of timeline.querySelectorAll('[data-xrc-post="1"]')) {
      if (tagged.querySelector(NATIVE_ART) || distinctStatusCount(tagged) !== 1) {
        tagged.removeAttribute("data-xrc-post");
      }
    }
    const isRealEngagementBar = (el) => {
      if (!el) return false;
      if (el.matches('[id$="-counts"], button.x-engagement-button, [data-testid="reply"]')) return true;
      return Boolean(el.querySelector('[data-engagement-action], button.x-engagement-button, [data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
    };
    for (const bar of timeline.querySelectorAll('[id$="-counts"], [role="group"], button.x-engagement-button, [data-testid="reply"]')) {
      if (!isRealEngagementBar(bar)) continue;
      if (bar.closest(ARTICLE) || bar.closest(`${QUOTE_OR_CARD}, form, [role="dialog"], header, nav, [role="tablist"], [data-testid="toolBar"]`)) continue;
      let box = bar.closest('[data-testid="cellInnerDiv"], li');
      if (box && (box.matches(ARTICLE) || box.closest(ARTICLE) || box.querySelector(NATIVE_ART) || box.querySelector('[data-xrc-post="1"]') || distinctStatusCount(box) !== 1)) {
        box = null;
      }
      if (!box) {
        let cur = bar.parentElement;
        let depth = 0;
        while (cur && cur !== timeline && cur !== document.body && depth < 6) {
          if (cur.matches(ARTICLE) || cur.querySelector(NATIVE_ART) || cur.querySelector('[data-xrc-post="1"]') || cur.querySelector('form, [role="tablist"], [data-testid="toolBar"]')) break;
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
      if (box && !box.matches(ARTICLE) && !box.closest(ARTICLE) && !box.querySelector(NATIVE_ART) && distinctStatusCount(box) === 1) {
        box.setAttribute("data-xrc-post", "1");
      }
    }
  }

  function refreshInteractions() {
    const state = interactionState();
    if (!state) return;
    const timeline = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector("main") || document;
    markUntaggedPosts(timeline);
    const articles = [...timeline.querySelectorAll(ARTICLE)].filter((article) => isTopPost(article)
      && article.getClientRects().length);
    const visible = new Set();
    collectConversationReplies(state);
    collectProfileHeader(state);
    for (const article of articles) {
      const post = postIdentity(article);
      if (!post) continue;
      const prof = extractArticleProfile(article, post.handle);
      rememberProfile(state, post.handle, prof.name, prof.avatar);
      if (interactionBadgeEnabled && post.handle !== state.account && state.counts) {
        const anchor = badgeAnchor(article, post.handle);
        if (anchor) {
          visible.add(article);
          renderInteraction(article, anchor, state.counts[post.handle]);
        }
      }
    }
    for (const [article, badge] of interactionBadges) {
      if (!visible.has(article)) {
        const parent = badge.parentElement;
        badge.remove();
        pruneMetaRow(parent);
        interactionBadges.delete(article);
      }
    }
    for (let index = unlinkedReplies.length - 1; index >= 0; index--) {
      const pending = unlinkedReplies[index];
      const expired = Date.now() - pending.time > 15000 || pending.account !== state.account;
      if (expired || matchUnlinkedReply(state, pending, articles)) unlinkedReplies.splice(index, 1);
    }
    syncInteractions(state);
  }

  function normalizedText(text) {
    return text.trim().replace(/\s+/g, " ");
  }

  function matchUnlinkedReply(state, pending, articles) {
    const candidates = articles.map((article) => ({ article, post: postIdentity(article) }))
      .filter(({ article, post }) => post?.handle === state.account && !pending.before.has(post.id)
        && normalizedText(readPost(article)) === pending.text);
    if (candidates.length !== 1) return false;
    observeInteraction(state, candidates[0].post.id, pending.parentId, pending.author, "sent");
    return true;
  }

  function watchSubmit(submit) {
    if (submit.matches(':disabled, [aria-disabled="true"]')) return;
    readSuccessToasts();
    const replyEditor = [...document.querySelectorAll(EDITOR)].map(actualEditor).find((editor) => {
      return editor && findSubmit(editor) === submit && replyTarget(editor);
    });
    if (!replyEditor) {
      pendingReplies.length = 0;
      return;
    }
    const time = Date.now();
    if (time - (pendingReplies.at(-1)?.time || 0) <= 600) return;
    const state = interactionState();
    const account = state?.account;
    if (state) collectConversationReplies(state);
    const target = replyTarget(replyEditor);
    const author = target?.author;
    const parentId = state?.roots.has(target?.id) ? target.id : null;
    const text = normalizedText(editorText(replyEditor).slice(0, 4000));
    const before = new Set();
    if (parentId && account && author && account !== author && text) {
      for (const article of document.querySelectorAll(ARTICLE)) {
        const post = postIdentity(article);
        if (post?.handle === account) before.add(post.id);
      }
    }
    pendingReplies.push({ time, account, author, parentId, text, before });
  }

  function readSuccessToasts() {
    const now = Date.now();
    while (pendingReplies.length && now - pendingReplies[0].time > 45000) pendingReplies.shift();
    for (const toast of document.querySelectorAll(TOAST)) {
      if (seenNotices.has(toast)) continue;
      const sent = /(?:your (?:post|reply) was sent|(?:post|reply) (?:sent|published)|已发送|已發送|已发布|已發佈|已發表)/i.test(toast.innerText);
      const link = [...toast.querySelectorAll("a[href]")].find((a) => a.origin === location.origin && statusId(a.pathname));
      const view = (element) => /^(?:view|view (?:post|reply)|查看|检视|檢視|檢視貼文|查看(?:帖子|回复|貼文|回覆))$/i.test(element.innerText.trim());
      const id = link ? statusId(link.pathname) : null;
      if (id) {
        if (!(sent || view(link)) || seenToasts.has(id)) continue;
        seenToasts.add(id);
      } else {
        if (!sent || ![...toast.querySelectorAll('button')].some(view)) continue;
        seenNotices.add(toast);
      }
      if (pendingReplies.length) {
        const pending = pendingReplies.shift();
        send({ type: "reply-sent", id: id || `notice-${crypto.randomUUID()}` }).catch(() => {});
        const state = interactionState();
        if (state && pending.account === state.account && pending.parentId && pending.author && pending.author !== state.account) {
          if (id) observeInteraction(state, id, pending.parentId, pending.author, "sent");
          else if (pending.text) unlinkedReplies.push({ ...pending, time: now });
        }
      }
    }
  }

  function refresh() {
    refreshQueued = false;
    if (!chrome.runtime?.id) {
      stopContentScript();
      return;
    }
    if (!masterEnabled) {
      clearBadges();
      return;
    }
    readSuccessToasts();
    if (lifecycle.signal.aborted) return;
    refreshInteractions();
  }

  function queueRefresh() {
    if (refreshQueued || lifecycle.signal.aborted) return;
    refreshQueued = true;
    requestAnimationFrame(refresh);
  }

  document.addEventListener("click", (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const formButton = event.target.closest('form button.x-button');
    const label = formButton?.innerText.trim() || '';
    const submit = event.target.closest(SUBMIT) || ((REPLY_LABEL.test(label) || POST_LABEL.test(label)) && formButton);
    if (submit) watchSubmit(submit);
    const engagement = event.target.closest('button.x-engagement-button[aria-label], [data-engagement-action="reply"] button, [data-engagement-action="reply"]');
    const engagementLabel = engagement?.getAttribute('aria-label')?.split(/[.。!！]/).at(-1).trim() || '';
    const isReplyBtn = Boolean(event.target.closest(REPLY) || event.target.closest('[data-engagement-action="reply"]') || REPLY_LABEL.test(engagementLabel));
    const article = (isReplyBtn ? (engagement || event.target) : null)?.closest(ARTICLE);
    if (article) {
      const post = postIdentity(article);
      lastReplyClick = { id: post?.id || articleId(article), author: post?.handle, time: performance.now() };
      queueRefresh();
    } else if (!event.target.closest('[role="dialog"]')) {
      lastReplyClick = null;
    }
  }, { capture: true, signal: lifecycle.signal });

  document.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.isComposing || event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    const editor = event.target instanceof Element && event.target.closest(EDITOR);
    const submit = editor && findSubmit(actualEditor(editor) || editor);
    if (submit) watchSubmit(submit);
  }, { capture: true, signal: lifecycle.signal });

  const TOGGLE_DEFAULTS = {
    fl_settings: null,
    counterEnabled: true,
    interactionBadgeEnabled: true,
    fl_me: "",
    lastActiveAccount: "",
  };

  function applyToggleState(stored) {
    masterEnabled = stored.fl_settings?.enabled !== false && stored.counterEnabled !== false;
    interactionBadgeEnabled = stored.interactionBadgeEnabled !== false;
    const viewer = (typeof stored.fl_me === "string" && stored.fl_me) || (typeof stored.lastActiveAccount === "string" && stored.lastActiveAccount) || "";
    if (viewer) {
      storedViewerHandle = viewer.toLowerCase();
    }
    if (!masterEnabled || !interactionBadgeEnabled) clearBadges();
    if (masterEnabled) queueRefresh();
  }

  function fetchToggleState() {
    send({ type: "fl-store-get", keys: TOGGLE_DEFAULTS })
      .then((stored) => {
        if (stored && typeof stored === "object") applyToggleState(stored);
        else refresh();
      })
      .catch(() => refresh());
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (lifecycle.signal.aborted) return false;
    if (message?.type === "fl-storage-changed" && message.changes) {
      const ch = message.changes;
      if ("fl_settings" in ch || "counterEnabled" in ch || "interactionBadgeEnabled" in ch || "fl_me" in ch || "lastActiveAccount" in ch) {
        fetchToggleState();
      }
      return false;
    }
    if (message?.type === "xrc-storage-changed" && message.changes && "counterEnabled" in message.changes) {
      fetchToggleState();
    }
    return false;
  });

  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("popstate", queueRefresh, { signal: lifecycle.signal });
  window.addEventListener("focus", () => {
    const state = interactionState();
    if (state) state.counts = null;
    queueRefresh();
  }, { signal: lifecycle.signal });
  fetchToggleState();
})();
