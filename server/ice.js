import crypto from 'node:crypto';

/**
 * 產生要交給瀏覽器 RTCPeerConnection 的 iceServers。
 *
 * TURN 帳密有兩種來源:
 * 1. TURN_SECRET:coturn 的 "TURN REST API"(use-auth-secret)。
 *    username = "<到期 Unix 秒數>:<隨機字串>"
 *    credential = base64(HMAC-SHA1(secret, username))
 *    每次配對都產生新的、會過期的帳密,外洩也只能用一段時間。
 * 2. TURN_USERNAME / TURN_CREDENTIAL:固定帳密(例如 Metered 這類服務)。
 *
 * 這些資訊只在 WebSocket 配對成功(房主按下同意)後才送給兩台裝置,
 * 不提供公開的 HTTP 端點,避免 TURN 額度被陌生人拿去用。
 */
export function buildIceServers(config, now = Date.now()) {
  const iceServers = [];
  if (config.stunUrls.length) iceServers.push({ urls: config.stunUrls });

  let turnConfigured = false;
  if (config.turnUrls.length) {
    if (config.turnSecret) {
      const expiry = Math.floor(now / 1000) + config.turnTtlSec;
      const username = `${expiry}:${crypto.randomBytes(6).toString('hex')}`;
      const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
      iceServers.push({ urls: config.turnUrls, username, credential });
      turnConfigured = true;
    } else if (config.turnUsername && config.turnCredential) {
      iceServers.push({
        urls: config.turnUrls,
        username: config.turnUsername,
        credential: config.turnCredential,
      });
      turnConfigured = true;
    }
  }
  return { iceServers, turnConfigured };
}

export function isTurnConfigured(config) {
  return Boolean(config.turnUrls.length && (config.turnSecret || (config.turnUsername && config.turnCredential)));
}
