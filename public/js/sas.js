import { sha256 } from './sha256.js';

/*
 * 短驗證碼(SAS, Short Authentication String)
 *
 * WebRTC 的 DataChannel 一定走 DTLS 加密,而 SDP 中的 a=fingerprint 是對方 DTLS 憑證的雜湊。
 * 瀏覽器在 DTLS 握手時會檢查對方憑證是否符合 SDP 裡的 fingerprint。
 *
 * 如果信令伺服器(或任何中間人)把 SDP 換掉,兩台裝置看到的 fingerprint 組合就會不同:
 *   A 看到 (A, M1)、B 看到 (M2, B)
 * 把「自己的 + 對方的」fingerprint 排序後做 SHA-256,取 6 位數字顯示在畫面上。
 * 兩邊數字相同 = 雙方 DTLS 的另一端確實是彼此,中間沒有人。
 *
 * 第三階段:如果兩邊都啟用了應用層端對端加密(e2e.js),把雙方的 ECDH 公鑰也算進去(v2),
 * 這樣同一組驗證碼同時保證「DTLS 對端」與「加密金鑰」都沒有被換掉。
 * 整個網頁共用同一張 DTLS 憑證與同一組 ECDH 金鑰,所以斷線重連後驗證碼不會改變;
 * 對方重新整理網頁(憑證與金鑰都換新)時驗證碼才會改變,需要重新核對。
 *
 * 多人房間改用「房間驗證碼」(computeRoomSas):n 台裝置只要對同一組數字,
 * 不必每一對各對一次(原本每個人要核對 n−1 次)。
 */

export function extractFingerprint(sdp) {
  const m = /^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)/m.exec(sdp || '');
  return m ? `${m[1].toLowerCase()} ${m[2].toUpperCase()}` : null;
}

async function digest(bytes) {
  if (globalThis.crypto?.subtle) {
    try {
      return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    } catch {
      // 非安全環境會丟錯,改用純 JS 版本
    }
  }
  return sha256(bytes);
}

/** 雜湊的前 32 bits 取 6 位數,顯示成「123 456」 */
async function sixDigits(input) {
  const h = await digest(new TextEncoder().encode(input));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const digits = String(n % 1_000_000).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** 一對裝置之間的驗證碼(瀏覽器無法共用 DTLS 憑證時的備援做法) */
export async function computeSas(localSdp, remoteSdp, localKey = null, remoteKey = null) {
  const a = extractFingerprint(localSdp);
  const b = extractFingerprint(remoteSdp);
  if (!a || !b) return null;
  const fps = [a, b].sort().join('|');
  const input =
    localKey && remoteKey
      ? `suichuan-sas-v2|${fps}|${[localKey, remoteKey].sort().join('|')}`
      : `suichuan-sas-v1|${fps}`;
  return {
    code: await sixDigits(input),
    localFingerprint: a,
    remoteFingerprint: b,
    coversKeys: Boolean(localKey && remoteKey),
  };
}

/**
 * 房間驗證碼:整個房間只有一組數字,每個人只要核對一次(而不是和每一台各核對一次)。
 *
 * entries 是房間裡每台裝置一筆 { fingerprint, key, name },包含自己:
 *   自己那筆:自己的 DTLS 憑證指紋、自己的 ECDH 公鑰、自己的名字;
 *   其他裝置:「我這條連線實際看到的」對方指紋(對方 SDP,DTLS 握手時瀏覽器驗證過)、
 *             對方在 DataChannel 的 hello 裡送來的公鑰與名字。
 * 每台裝置的 DTLS 憑證與公鑰在整個網頁共用,所以「某台裝置的指紋」對所有人都是同一個值。
 *
 * 如果某條連線被中間人換掉,例如 A–B 之間:A 看到的 B 是 M₁,但 B 自己那筆一定是真的 B,
 * 所以 A 和 B 算出來的數字不同。任何一條連線被換掉,至少有一台裝置的數字和其他人不同,
 * 因此「所有人的數字都相同」就代表沒有任何一條連線被攔截。
 * 欄位之間用 |、裝置之間用換行分隔:指紋與公鑰不含 |,名字不含換行(cleanName 去掉了),不會混淆。
 */
export async function computeRoomSas(entries) {
  if (!entries?.length) return null;
  const lines = entries.map((e) => `${e.fingerprint}|${e.key || '-'}|${e.name || ''}`).sort();
  return {
    code: await sixDigits(`suichuan-room-sas-v1\n${lines.join('\n')}`),
    lines,
  };
}
