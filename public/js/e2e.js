/*
 * 應用層端對端加密(第三階段)
 *
 * WebRTC 的 DataChannel 本來就有 DTLS 加密,TURN 伺服器轉送時也讀不到內容。
 * 這一層是「再加一層」:就算 DTLS 的另一端被換掉(信令伺服器竄改 SDP 的中間人攻擊),
 * 只要使用者核對過驗證碼,內容仍然只有真正的對方解得開。
 *
 *   金鑰交換:每個網頁產生一組 ECDH P-256 金鑰(私鑰不可匯出),公鑰放在 hello 訊息裡交換
 *   金鑰推導:ECDH 共享秘密 → HKDF-SHA-256 → 兩把 AES-256-GCM 金鑰(兩個方向各一把)
 *   加密:   每則訊息隨機 96-bit IV;AAD 綁定 session 與「誰傳給誰」
 *   驗證:   雙方公鑰也算進驗證碼(sas.js),中間人換掉公鑰的話兩邊數字會不同
 *
 * 限制:Web Crypto(crypto.subtle)只在安全環境(HTTPS 或 localhost)可用。
 * 用 http://區網IP 開啟時這一層會停用,只剩 DTLS 加密,畫面上會標示出來。
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const INFO = 'suichuan-e2e-v1';

export function e2eSupported() {
  return Boolean(globalThis.isSecureContext && globalThis.crypto?.subtle);
}

export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** 產生這個網頁的金鑰組。不支援時回傳 null。 */
export async function createIdentity() {
  if (!e2eSupported()) return null;
  try {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return { privateKey: pair.privateKey, publicB64: toB64(raw) };
  } catch (err) {
    console.warn('無法產生端對端加密金鑰', err);
    return null;
  }
}

/**
 * 用自己的私鑰與對方公鑰推導出這條連線的加解密金鑰。
 * context:{ sessionId, localId, remoteId }(寫進 AAD,訊息無法被搬到別的房間或別的方向)
 */
export async function deriveChannelKeys(identity, remoteB64, { sessionId, localId, remoteId }) {
  if (remoteB64 === identity.publicB64) throw new Error('reflected_key');
  const remoteRaw = fromB64(remoteB64);
  if (remoteRaw.length !== 65 || remoteRaw[0] !== 4) throw new Error('bad_public_key');
  const remotePub = await crypto.subtle.importKey('raw', remoteRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: remotePub }, identity.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = enc.encode([identity.publicB64, remoteB64].sort().join('|'));
  const derive = (from) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(`${INFO}|from:${from}`) },
      hkdf,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  const [sendKey, recvKey] = await Promise.all([derive(identity.publicB64), derive(remoteB64)]);
  return {
    sendKey,
    recvKey,
    sendAad: enc.encode(`${INFO}|${sessionId}|${localId}>${remoteId}`),
    recvAad: enc.encode(`${INFO}|${sessionId}|${remoteId}>${localId}`),
  };
}

/** 加密一個 JSON 物件,回傳要放上 DataChannel 的訊息 */
export async function seal(keys, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: keys.sendAad },
    keys.sendKey,
    enc.encode(JSON.stringify(obj)),
  );
  return { t: 'enc', iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

/** 解密;被竄改、金鑰不對、方向不對都會丟出錯誤 */
export async function unseal(keys, msg) {
  if (typeof msg.iv !== 'string' || typeof msg.ct !== 'string' || msg.ct.length > 200_000) throw new Error('bad_enc');
  const iv = fromB64(msg.iv);
  if (iv.length !== 12) throw new Error('bad_iv');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: keys.recvAad },
    keys.recvKey,
    fromB64(msg.ct),
  );
  const obj = JSON.parse(dec.decode(pt));
  if (!obj || typeof obj !== 'object') throw new Error('bad_plaintext');
  return obj;
}

// ---------- 二進位(檔案區塊,第二階段) ----------

export const SEAL_OVERHEAD = 12 + 16; // IV + GCM 驗證標籤

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 加密一段位元組,回傳 IV(12 bytes)+ 密文(含 16 bytes 驗證標籤)。
 * extraAad:額外綁定的資料(檔案區塊用 frame header:傳輸 id + 區塊編號),
 * 區塊被調換順序、搬到別的檔案,或 header 被改過,解密都會失敗。
 */
export async function sealBytes(keys, bytes, extraAad = new Uint8Array(0)) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: concat(keys.sendAad, extraAad) },
    keys.sendKey,
    bytes,
  );
  return concat(iv, new Uint8Array(ct));
}

export async function unsealBytes(keys, data, extraAad = new Uint8Array(0)) {
  if (data.length < SEAL_OVERHEAD) throw new Error('bad_enc');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: concat(keys.recvAad, extraAad) },
    keys.recvKey,
    data.subarray(12),
  );
  return new Uint8Array(pt);
}
