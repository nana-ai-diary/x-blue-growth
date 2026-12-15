(() => {
  const POST_EDITOR = [
    '[data-testid="tweetTextarea_0"][contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'textarea[aria-label*="What is happening" i]',
    'textarea[aria-label*="What’s happening" i]',
    'textarea[aria-label*="What\'s happening" i]',
    'textarea[aria-label*="有什么新鲜事"]',
    'textarea[aria-label*="有什麼新鮮事"]',
    'textarea[placeholder*="What is happening" i]',
    'textarea[placeholder*="What’s happening" i]',
    'textarea[placeholder*="What\'s happening" i]',
    'textarea[placeholder*="有什么新鲜事"]',
    'textarea[placeholder*="有什麼新鮮事"]',
  ].join(', ');
  const POST_LABEL = /^(?:post|tweet|发帖|發帖|发布|發布|發佈|发布帖子|發佈貼文|发推|發推)$/i;
  const REPLY_LABEL = /^(?:reply|回复|回覆)$/i;
  const BOLD = 1;
  const ITALIC = 2;
  const fonts = [[65, 97], [0x1d5d4, 0x1d5ee], [0x1d608, 0x1d622], [0x1d63c, 0x1d656]];
  const letters = new Map();
  const digits = 0x1d7ec;
  for (const [style, bases] of fonts.entries()) {
    for (const [letterCase, base] of bases.entries()) {
      for (let index = 0; index < 26; index++) {
        letters.set(String.fromCodePoint(base + index), { style, index, letterCase });
      }
    }
  }
  for (let index = 0; index < 10; index++) {
    letters.set(String(index), { style: 0, index });
    letters.set(String.fromCodePoint(digits + index), { style: BOLD, index });
  }

  function postEditor(element) {
    const editor = element?.closest?.(POST_EDITOR);
    if (!editor || editor.closest('article')) return null;
    const aria = (editor.getAttribute('aria-label') || editor.getAttribute('placeholder') || '').trim();
    if (/reply|回复|回覆/i.test(aria)) return null;
    for (let parent = editor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.querySelectorAll(POST_EDITOR).length > 1) break;
      const buttons = parent.querySelectorAll('button, [role="button"]');
      const labels = Array.from(buttons, (button) => (button.innerText || button.getAttribute('aria-label') || '').trim());
      if (labels.some((label) => POST_LABEL.test(label))) return editor;
      if (labels.some((label) => REPLY_LABEL.test(label)) || parent.matches('form, [role="dialog"], main')) break;
    }
    return null;
  }

  function selectionFor(editor) {
    if (editor instanceof HTMLTextAreaElement) {
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      return start < end ? { editor, start, end } : null;
    }
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    return editor.contains(range.startContainer) && editor.contains(range.endContainer)
      ? { editor, range: range.cloneRange() } : null;
  }

  function selectionRect({ editor, range, start, end }) {
    if (range) return firstLine(range);
    // Native textareas have no DOM text range. Mirror their typography and scroll to locate the selection.
    const bounds = editor.getBoundingClientRect();
    const css = getComputedStyle(editor);
    const mirror = document.createElement('div');
    for (const name of [
      'boxSizing', 'font', 'fontKerning', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent',
      'textAlign', 'direction', 'padding', 'border', 'overflowWrap', 'wordBreak', 'tabSize',
    ]) mirror.style[name] = css[name];
    Object.assign(mirror.style, {
      position: 'fixed', visibility: 'hidden', pointerEvents: 'none', overflow: 'scroll',
      scrollbarWidth: 'none', whiteSpace: editor.wrap === 'off' ? 'pre' : 'pre-wrap',
      left: bounds.left + 'px', top: bounds.top + 'px', width: bounds.width + 'px', height: bounds.height + 'px',
    });
    const text = document.createTextNode(editor.value + '\u200b');
    mirror.append(text);
    document.body.append(mirror);
    mirror.scrollTop = editor.scrollTop;
    mirror.scrollLeft = editor.scrollLeft;
    const mirrorRange = document.createRange();
    mirrorRange.setStart(text, start);
    mirrorRange.setEnd(text, end);
    const rect = firstLine(mirrorRange);
    mirror.remove();
    return rect && rect.bottom > bounds.top && rect.top < bounds.bottom ? rect : null;
  }

  function firstLine(range) {
    return [...range.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
  }

  function formatText({ editor, start, end }, flag) {
    const protectedTokens = [...editor.value.matchAll(/(?:https?:\/\/|www\.|[@#＃＠])[^\s]+/giu)];
    let offset = start;
    const selection = Array.from(editor.value.slice(start, end), (character) => {
      const protectedToken = protectedTokens.some((token) => offset >= token.index && offset < token.index + token[0].length);
      offset += character.length;
      const glyph = protectedToken ? null : letters.get(character);
      return { character, glyph: glyph?.letterCase === undefined && flag === ITALIC ? null : glyph };
    });
    const applicable = selection.filter(({ glyph }) => glyph);
    const removeStyle = applicable.length > 0 && applicable.every(({ glyph }) => glyph.style & flag);
    return selection.map(({ character, glyph }) => {
      if (!glyph) return character;
      const style = removeStyle ? glyph.style & ~flag : glyph.style | flag;
      const base = glyph.letterCase === undefined ? (style === BOLD ? digits : 48) : fonts[style][glyph.letterCase];
      return String.fromCodePoint(base + glyph.index);
    }).join('');
  }

  function formatTextarea(selection, flag) {
    const { editor, start, end } = selection;
    const replacement = formatText(selection, flag);
    if (replacement === editor.value.slice(start, end)) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(start, end);
    if (!document.execCommand('insertText', false, replacement)) {
      const next = editor.value.slice(0, start) + replacement + editor.value.slice(end);
      const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      set.call(editor, next);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: replacement, inputType: 'insertReplacementText' }));
    }
    editor.setSelectionRange(start, start + replacement.length);
  }

  function formatRichText({ editor, range }, key) {
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return;
    if (document.activeElement !== editor) {
      editor.focus({ preventScroll: true });
      document.getSelection().removeAllRanges();
      document.getSelection().addRange(range);
    }
    const onMac = /Mac/i.test(navigator.platform);
    const keyCode = key.toUpperCase().charCodeAt(0);
    const event = new KeyboardEvent('keydown', {
      key, code: 'Key' + key.toUpperCase(), ctrlKey: !onMac, metaKey: onMac,
      bubbles: true, cancelable: true, composed: true, keyCode, which: keyCode,
    });
    // X's Draft.js editor reads the same shortcut the user can press.
    editor.dispatchEvent(event);
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'x-post-format';
  toolbar.setAttribute('popover', 'manual');
  toolbar.setAttribute('role', 'group');
  toolbar.setAttribute('aria-label', '帖子文字格式');
  const actions = [
    { label: '加粗', flag: BOLD, key: 'b' },
    { label: '斜体', flag: ITALIC, key: 'i' },
  ];
  let current = null;
  let frame = 0;
  let masterEnabled = true;
  const listeners = new AbortController();

  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    toolbar.append(button);
    action.button = button;
    button.addEventListener('click', (event) => {
      if (!event.isTrusted || !current || !postEditor(current.editor)) return;
      event.stopPropagation();
      const selection = document.activeElement === current.editor ? selectionFor(current.editor) : current;
      if (!selection) return;
      if (selection.range) formatRichText(selection, action.key);
      else formatTextarea(selection, action.flag);
      queue();
    });
  }

  toolbar.addEventListener('mousedown', (event) => event.preventDefault());

  function hide() {
    current = null;
    if (toolbar.matches(':popover-open')) toolbar.hidePopover();
  }

  function hasOtherOpenPopover() {
    for (const el of document.querySelectorAll('.x-post-format, .x-local-post-format')) {
      if (el !== toolbar && el.matches(':popover-open')) return true;
    }
    return false;
  }

  function refresh() {
    frame = 0;
    if (!chrome.runtime?.id) {
      toolbar.remove();
      listeners.abort();
      return;
    }
    if (!masterEnabled) return hide();
    const active = document.activeElement;
    if (!toolbar.contains(active)) {
      const editor = postEditor(active);
      current = editor && selectionFor(editor);
    }
    if (!current?.editor.isConnected) return hide();
    if (hasOtherOpenPopover()) return hide();
    const rect = selectionRect(current);
    if (!rect || rect.bottom < 0 || rect.top > innerHeight) return hide();

    for (const { button, flag } of actions) {
      const selected = current.range ? '' : current.editor.value.slice(current.start, current.end);
      button.disabled = !current.range && formatText(current, flag) === selected;
      button.title = button.disabled ? '此编辑器的排版支持英文字母，加粗也支持数字' : '';
    }
    if (!toolbar.isConnected) document.body.append(toolbar);
    if (!toolbar.matches(':popover-open')) toolbar.showPopover();
    const width = toolbar.offsetWidth;
    const height = toolbar.offsetHeight;
    const left = Math.max(8, Math.min(rect.left + (rect.width - width) / 2, innerWidth - width - 8));
    const top = rect.top >= height + 8 ? rect.top - height - 6 : rect.bottom + 6;
    toolbar.style.left = left + 'px';
    toolbar.style.top = Math.min(top, innerHeight - height - 4) + 'px';
  }

  function queue() {
    if (!frame) frame = requestAnimationFrame(refresh);
  }

  const options = { capture: true, signal: listeners.signal };
  for (const event of ['selectionchange', 'select', 'pointerup', 'keyup', 'focusin', 'focusout', 'input', 'scroll']) {
    document.addEventListener(event, queue, options);
  }
  window.addEventListener('resize', queue, options);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !current) return;
    if (current.range) document.getSelection()?.collapseToEnd();
    else current.editor.setSelectionRange(current.end, current.end);
    hide();
    event.preventDefault();
    event.stopPropagation();
  }, options);

  function extAlive() {
    try {
      return !listeners.signal.aborted && typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function syncEnabledState() {
    if (!extAlive()) return;
    try {
      chrome.runtime.sendMessage({ type: 'fl-store-get', keys: { fl_settings: null, counterEnabled: true } }, (res) => {
        try {
          void chrome.runtime?.lastError;
          if (!res || typeof res !== 'object') return;
          masterEnabled = res.fl_settings?.enabled !== false && res.counterEnabled !== false;
          if (!masterEnabled) hide();
        } catch {}
      });
    } catch {}
  }

  if (extAlive() && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (listeners.signal.aborted) return false;
      if (message?.type === 'fl-storage-changed' && message.changes) {
        const ch = message.changes;
        if ('fl_settings' in ch || 'counterEnabled' in ch) syncEnabledState();
      } else if (message?.type === 'xrc-storage-changed' && message.changes && 'counterEnabled' in message.changes) {
        syncEnabledState();
      }
      return false;
    });
  }

  syncEnabledState();
})();
