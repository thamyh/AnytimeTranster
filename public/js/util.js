// 共用小工具(不依賴任何框架)

export const $ = (id) => document.getElementById(id);

export const CODE_LENGTH = 8;

/** 不使用 crypto.randomUUID:它只在 HTTPS 下可用,區域網路用 http 測試時會壞掉。 */
export function randomId(bytes = 8) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class Emitter {
  constructor() {
    this._handlers = new Map();
  }
  on(type, fn) {
    if (!this._handlers.has(type)) this._handlers.set(type, []);
    this._handlers.get(type).push(fn);
    return this;
  }
  emit(type, ...args) {
    for (const fn of this._handlers.get(type) ?? []) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[${type}] handler error`, err);
      }
    }
  }
}

export function normalizeCode(s) {
  return String(s ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, CODE_LENGTH);
}

export function formatCode(code) {
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

export function utf8Length(s) {
  return new TextEncoder().encode(s).length;
}

export function describeDevice(ua = navigator.userAgent) {
  let os = '未知系統';
  const touchMac = /Macintosh/.test(ua) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1;
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua) || touchMac) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';

  let browser = '瀏覽器';
  if (/Line\//i.test(ua)) browser = 'LINE 內建瀏覽器';
  else if (/FBAN|FBAV|Instagram/.test(ua)) browser = 'App 內建瀏覽器';
  else if (/Edg(A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/Firefox|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/Chrome|CriOS/.test(ua)) browser = 'Chrome';
  else if (/Safari/.test(ua)) browser = 'Safari';
  return `${os} · ${browser}`;
}

export const NAME_MAX = 20;

/**
 * 使用者自己取的名字:去掉控制字元、雙向文字控制字元(U+202E 等可以讓文字反過來顯示)與零寬空白,
 * 合併連續空白,最多 NAME_MAX 個字。重複套用結果不變:名字會算進房間驗證碼,
 * 自己算的(本機名字)和別人算的(收到的名字)必須是同一個字串。伺服器端 sanitizeName 用同樣的規則。
 */
export function cleanName(value) {
  const s = String(value ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, NAME_MAX).join('').trim();
}

export function isInAppBrowser(ua = navigator.userAgent) {
  return /Line\/|FBAN|FBAV|Instagram/i.test(ua);
}

export function formatClock(date = new Date()) {
  return date.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function fmtMs(v) {
  return v == null || !Number.isFinite(v) ? '—' : `${Math.round(v)} ms`;
}

export function formatBytes(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

// ---------- 網址偵測 ----------
// 只認 ASCII 網址字元:中文句子常常沒有空白,例如「看這個https://a.com。謝謝」
const URL_RE = /(?:https?:\/\/|www\.)[\w\-.~:/?#[\]@!$&()*+,;=%]+/gi;
const TRAILING = '.,;:!?)]}';

function trimUrl(u) {
  let s = u;
  for (;;) {
    const last = s.at(-1);
    if (last === ')') {
      const open = (s.match(/\(/g) || []).length;
      const close = (s.match(/\)/g) || []).length;
      if (close > open) {
        s = s.slice(0, -1);
        continue;
      }
      break;
    }
    if (TRAILING.includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

/** 只允許 http/https,其他協定(javascript:、data: 等)一律不變成連結。 */
export function toHref(raw) {
  const href = /^www\./i.test(raw) ? `https://${raw}` : raw;
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** 把文字安全地放進 container,其中的網址變成可點的連結(不使用 innerHTML)。 */
export function appendLinkified(container, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const raw = trimUrl(m[0]);
    const start = m.index;
    if (start > last) container.append(document.createTextNode(text.slice(last, start)));
    const href = toHref(raw);
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = raw;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      container.append(a);
    } else {
      container.append(document.createTextNode(raw));
    }
    last = start + raw.length;
  }
  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
}

/** 整則訊息就是一個網址時,回傳可開啟的 href。 */
export function singleUrl(text) {
  const t = text.trim();
  if (!t || /\s/.test(t) || !/^(?:https?:\/\/|www\.)/i.test(t)) return null;
  return toHref(t);
}

// ---------- 剪貼簿 / 提示 ----------

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.className = 'clipboard-proxy';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function toast(message, kind = 'info', ms = 3200) {
  const box = document.getElementById('toasts');
  if (!box) return;
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = message;
  box.append(t);
  setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 300);
  }, ms);
}
