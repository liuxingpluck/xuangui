/**
 * 玄圭 AI 前端实时界面感知、零权限截图与真实键鼠事件执行桥接客户端（PC 与手机 /m/ 双端共用）。
 * 1. 通过带鉴权头的 `fetch` 流式订阅 `/api/ui/events`（兼容本机回环与远端反代 `/V100/` `/V100/m/`）；
 * 2. 响应后端下发的 `inspect` / `screenshot` / `click` / `mouse` / `type` / `key` 指令并经 `/api/ui/reply` 回传；
 * 3. `screenshot` 优先用同源样式 + SVG foreignObject 光栅化当前视口为 PNG，异常时自动降级 2D Canvas 布局快照。
 */
import * as httpBase from './HttpBase.ts';
import * as logger from './Logger.ts';


// ======================================= 1. 常量、引用表与轻量请求助手 =======================================

const INSPECT_SELECTOR = 'button, a, input, textarea, select, [role="button"], [role="tab"],'
  + ' [contenteditable="true"], [data-ui-id]';
const MAX_INSPECT_ELEMENTS = 120;
const RECONNECT_DELAY_MS = 3_000;
const refMap = new Map<string, HTMLElement>();

function authHeaders(isJson: boolean): Record<string, string> {
  const headers: Record<string, string> = { 'x-jimubots-ui': '1' };
  if (isJson) headers['content-type'] = 'application/json';
  const token = httpBase.getSavedAuthToken();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function postBridge(path: string, body: Record<string, unknown>): Promise<void> {
  try {
    await fetch(logger.resolveApiRequestPath(path), {
      method: 'POST', headers: authHeaders(true), body: JSON.stringify(body),
    });
  } catch { /* 网络闪断由重连机制兜底 */ }
}

function getViewportInfo(): { width: number; height: number; scrollX: number; scrollY: number } {
  return {
    width: window.innerWidth, height: window.innerHeight,
    scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY),
  };
}


// ======================================= 2. DOM 扫描、元素定位与零权限截图 =======================================

function isVisibleEl(el: HTMLElement): DOMRect | null {
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) return null;
  const st = window.getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) <= 0.01) return null;
  return rect;
}

function inspectCurrentPage(platform: 'pc' | 'mobile'): Record<string, unknown> {
  refMap.clear();
  const elements: Record<string, unknown>[] = [];
  const nodes = document.querySelectorAll<HTMLElement>(INSPECT_SELECTOR);
  for (const el of nodes) {
    if (elements.length >= MAX_INSPECT_ELEMENTS) break;
    const rect = isVisibleEl(el);
    if (!rect) continue;
    const ref = `e${String(elements.length + 1)}`;
    refMap.set(ref, el);
    const tag = el.tagName.toLowerCase();
    const rawText = (el.getAttribute('aria-label') || el.innerText || el.textContent || '')
      .replace(/\s+/gu, ' ').trim();
    const inputEl = el as HTMLInputElement;
    let val = '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') val = (inputEl.value ?? '').slice(0, 80);
    elements.push({
      ref, tag, role: el.getAttribute('role') || '', type: inputEl.type || '',
      text: rawText.slice(0, 60), placeholder: (inputEl.placeholder || '').slice(0, 40),
      value: val, disabled: Boolean(inputEl.disabled), checked: Boolean(inputEl.checked),
      rect: {
        x: Math.round(rect.left), y: Math.round(rect.top),
        w: Math.round(rect.width), h: Math.round(rect.height),
      },
    });
  }
  const headings = [...document.querySelectorAll<HTMLElement>('h1, h2, h3, [role="heading"]')]
    .map((h) => (h.innerText || '').trim()).filter(Boolean).slice(0, 12);
  let active = '';
  if (document.activeElement instanceof HTMLElement) active = document.activeElement.tagName.toLowerCase();
  return {
    platform, title: document.title, urlPath: window.location.pathname + window.location.search,
    viewport: getViewportInfo(), activeElement: active, headings,
    elementCount: elements.length, elements,
  };
}

function resolveTargetEl(cmd: Record<string, unknown>): HTMLElement | null {
  const ref = httpBase.asTrim(cmd.ref);
  if (ref && refMap.has(ref)) {
    const el = refMap.get(ref);
    if (el && el.isConnected) return el;
  }
  const sel = httpBase.asTrim(cmd.selector);
  if (sel) {
    const found = document.querySelector<HTMLElement>(sel);
    if (found) return found;
  }
  if (typeof cmd.x === 'number' && typeof cmd.y === 'number') {
    const hit = document.elementFromPoint(cmd.x, cmd.y);
    if (hit instanceof HTMLElement) return hit;
  }
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function collectSameOriginCss(): string {
  const chunks: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | undefined;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const r of Array.from(rules)) {
      if (!/url\s*\(\s*['"]?https?:/iu.test(r.cssText)) chunks.push(r.cssText);
    }
  }
  return chunks.join('\n');
}

function syncLiveFormValues(cloneRoot: HTMLElement): void {
  const origInputs = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  const cloneInputs = cloneRoot.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  origInputs.forEach((src, idx) => {
    const dst = cloneInputs[idx];
    if (!dst) return;
    if (dst instanceof HTMLTextAreaElement) dst.textContent = src.value;
    else {
      dst.setAttribute('value', src.value);
      if (src instanceof HTMLInputElement && (src.type === 'checkbox' || src.type === 'radio')) {
        if (src.checked) dst.setAttribute('checked', 'checked');
        else dst.removeAttribute('checked');
      }
    }
  });
  cloneRoot.querySelectorAll('script, iframe').forEach((n) => n.remove());
  cloneRoot.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
    const s = img.getAttribute('src') || '';
    if (s.startsWith('http://') || s.startsWith('https://')) img.removeAttribute('src');
  });
}

function drawFallbackCanvas(width: number, height: number, scale: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.scale(scale, scale);
  const bodyBg = window.getComputedStyle(document.body).backgroundColor || '#10141c';
  ctx.fillStyle = bodyBg;
  ctx.fillRect(0, 0, width, height);
  const fallbackSel = 'header, nav, aside, main, section, button, input, textarea, h1, h2, h3';
  const items = document.querySelectorAll<HTMLElement>(fallbackSel);
  let drawn = 0;
  for (const el of items) {
    if (drawn >= 160) break;
    const rect = isVisibleEl(el);
    if (!rect) continue;
    drawn += 1;
    const st = window.getComputedStyle(el);
    if (st.backgroundColor && st.backgroundColor !== 'rgba(0, 0, 0, 0)') {
      ctx.fillStyle = st.backgroundColor;
      ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
    }
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.strokeRect(rect.left, rect.top, rect.width, rect.height);
    const label = (el.innerText || (el as HTMLInputElement).placeholder || '').replace(/\s+/gu, ' ').trim();
    if (label && rect.height <= 90) {
      ctx.fillStyle = st.color || '#e2e8f0';
      ctx.font = '12px sans-serif';
      ctx.fillText(label.slice(0, 48), rect.left + 6, rect.top + Math.min(rect.height - 4, 18));
    }
  }
  return canvas.toDataURL('image/png');
}

async function captureViewportPng(): Promise<{ dataUrl: string; width: number; height: number; mode: string }> {
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  const scale = Math.min(1, 1440 / Math.max(width, height));
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  try {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    syncLiveFormValues(clone);
    const styleTag = document.createElement('style');
    styleTag.textContent = collectSameOriginCss();
    const head = clone.querySelector('head') || clone;
    head.appendChild(styleTag);
    const xhtml = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}">`
      + `<foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('svg_decode_failed'));
        el.src = blobUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no_2d_context');
      ctx.drawImage(img, 0, 0, outW, outH);
      return { dataUrl: canvas.toDataURL('image/png'), width: outW, height: outH, mode: 'svg-foreignObject' };
    } finally { URL.revokeObjectURL(blobUrl); }
  } catch {
    return { dataUrl: drawFallbackCanvas(width, height, scale), width: outW, height: outH, mode: 'canvas-fallback' };
  }
}


// ======================================= 3. 真实键鼠事件触发与 SSE 桥接主循环 =======================================

function executeDomInputAction(action: string, cmd: Record<string, unknown>): Record<string, unknown> {
  const el = resolveTargetEl(cmd);
  if (!el) throw new Error('未定位到目标元素（请先调用 inspect 获取有效 ref 或提供 selector/x/y）');
  const rect = el.getBoundingClientRect();
  const cx = typeof cmd.x === 'number' ? cmd.x : Math.round(rect.left + rect.width / 2);
  const cy = typeof cmd.y === 'number' ? cmd.y : Math.round(rect.top + rect.height / 2);
  const mouseBtn = httpBase.asTrim(cmd.button) === 'right' ? 2 : 0;

  if (action === 'click') {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: mouseBtn };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.focus();
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if (mouseBtn === 2) el.dispatchEvent(new MouseEvent('contextmenu', opts));
    else if (cmd.doubleClick === true) el.dispatchEvent(new MouseEvent('dblclick', opts));
    else el.click();
    return { clicked: el.tagName.toLowerCase(), x: cx, y: cy };
  }
  if (action === 'mouse') {
    const kind = httpBase.asTrim(cmd.mouseAction) || 'move';
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: mouseBtn };
    if (kind === 'wheel') {
      const dx = httpBase.asNum(cmd.deltaX, 0);
      const dy = httpBase.asNum(cmd.deltaY, 240);
      el.dispatchEvent(new WheelEvent('wheel', { ...opts, deltaX: dx, deltaY: dy }));
      el.scrollBy({ left: dx, top: dy });
      return { mouseAction: kind, deltaX: dx, deltaY: dy, x: cx, y: cy };
    }
    const evMap: Record<string, string> = { move: 'mousemove', down: 'mousedown', up: 'mouseup', hover: 'mouseover' };
    el.dispatchEvent(new MouseEvent(evMap[kind] || 'mousemove', opts));
    return { mouseAction: kind, x: cx, y: cy };
  }
  if (action === 'type') {
    const text = httpBase.asStr(cmd.text);
    el.focus();
    const isClear = cmd.clear === true;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      let proto: object = HTMLInputElement.prototype;
      if (el instanceof HTMLTextAreaElement) proto = HTMLTextAreaElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      const nextVal = isClear ? text : `${el.value}${text}`;
      const rawSet = desc ? Reflect.get(desc, 'set') : undefined;
      if (typeof rawSet === 'function') Reflect.apply(rawSet, el, [nextVal]);
      else el.value = nextVal;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = isClear ? text : `${el.textContent || ''}${text}`;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
    } else throw new Error(`目标元素 <${el.tagName.toLowerCase()}> 不支持文本输入`);
    if (cmd.submit === true) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
    return { typed: text.length, tag: el.tagName.toLowerCase(), submit: cmd.submit === true };
  }
  const key = httpBase.asTrim(cmd.key);
  if (!key) throw new Error('key 动作必须指定按键名（如 Enter / Escape / Tab）');
  const mods = new Set(httpBase.asStrArr(cmd.modifiers).map((m) => m.toLowerCase()));
  const kOpts = {
    key, bubbles: true, cancelable: true,
    ctrlKey: mods.has('ctrl'), shiftKey: mods.has('shift'), altKey: mods.has('alt'), metaKey: mods.has('meta'),
  };
  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', kOpts));
  el.dispatchEvent(new KeyboardEvent('keyup', kOpts));
  return { key, tag: el.tagName.toLowerCase() };
}

async function handleBridgeCommand(platform: 'pc' | 'mobile', cmd: Record<string, unknown>): Promise<void> {
  const requestId = httpBase.asTrim(cmd.requestId);
  if (!requestId) return;
  const action = httpBase.asTrim(cmd.action).toLowerCase();
  try {
    if (action === 'inspect') {
      await postBridge('./api/ui/reply', { requestId, ok: true, result: inspectCurrentPage(platform) });
      return;
    }
    if (action === 'screenshot') {
      const shot = await captureViewportPng();
      await postBridge('./api/ui/reply', {
        requestId, ok: true, screenshotDataUrl: shot.dataUrl,
        result: { platform, width: shot.width, height: shot.height, mode: shot.mode },
      });
      return;
    }
    const res = executeDomInputAction(action, cmd);
    await postBridge('./api/ui/reply', { requestId, ok: true, result: { platform, ...res } });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await postBridge('./api/ui/reply', { requestId, ok: false, error: msg });
  }
}

function dispatchSseFrame(platform: 'pc' | 'mobile', frame: string): void {
  const lines = frame.split('\n');
  const evLine = lines.find((l) => l.startsWith('event:'));
  const dataLine = lines.find((l) => l.startsWith('data:'));
  if (!evLine || !dataLine || evLine.slice(6).trim() !== 'ui_cmd') return;
  try {
    const parsed = httpBase.asRec(JSON.parse(dataLine.slice(5).trim()) as unknown);
    void handleBridgeCommand(platform, parsed);
  } catch { /* 忽略格式异常帧 */ }
}

/** 启动当前标签页的玄圭实时界面桥接（自动随鉴权态连接并在卸载时清理）。 */
export function startUiBridge(input: { readonly platform: 'pc' | 'mobile' }): () => void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return () => { /* noop */ };
  const clientId = `${input.platform}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let stopped = false;
  let ctrl: AbortController | null = null;
  let retryTimer: number | undefined;

  const syncMeta = (): void => {
    void postBridge('./api/ui/sync', {
      clientId, title: document.title, urlPath: window.location.pathname + window.location.search,
      viewport: getViewportInfo(),
    });
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    ctrl = new AbortController();
    const qs = `clientId=${encodeURIComponent(clientId)}&platform=${input.platform}`;
    try {
      const resp = await fetch(logger.resolveApiRequestPath(`./api/ui/events?${qs}`), {
        method: 'GET', headers: authHeaders(false), signal: ctrl.signal,
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${String(resp.status)}`);
      syncMeta();
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done || stopped) break;
        buf += decoder.decode(chunk.value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const frame of frames) dispatchSseFrame(input.platform, frame);
      }
    } catch { /* 断线后静默重连 */ }
    if (!stopped) retryTimer = window.setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
  };

  window.addEventListener('resize', syncMeta);
  window.addEventListener('popstate', syncMeta);
  void connect();
  return () => {
    stopped = true;
    window.removeEventListener('resize', syncMeta);
    window.removeEventListener('popstate', syncMeta);
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    ctrl?.abort();
    refMap.clear();
  };
}
