// 從環境變數讀取設定。不在 import 時讀取,讓 index.js 有機會先載入 .env。

const list = (value, fallback = '') =>
  String(value ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const int = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const bool = (value, fallback = false) =>
  value == null || value === '' ? fallback : /^(1|true|yes|on)$/i.test(String(value));

function proxyHops(value) {
  if (value == null || value === '') return 0;
  if (/^\d+$/.test(value)) return Number(value);
  return bool(value) ? 1 : 0;
}

export function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    publicUrl: String(env.PUBLIC_URL || '').replace(/\/+$/, ''),
    trustProxy: proxyHops(env.TRUST_PROXY),
    forceHttps: bool(env.FORCE_HTTPS),
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    httpsKeyFile: env.HTTPS_KEY_FILE || '',
    httpsCertFile: env.HTTPS_CERT_FILE || '',

    stunUrls: list(env.STUN_URLS, 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478'),
    turnUrls: list(env.TURN_URLS),
    turnSecret: env.TURN_SECRET || '',
    turnTtlSec: int(env.TURN_TTL_SECONDS, 3600),
    turnUsername: env.TURN_USERNAME || '',
    turnCredential: env.TURN_CREDENTIAL || '',

    codeTtlSec: int(env.CODE_TTL_SECONDS, 300),
    joinMaxFailures: int(env.JOIN_MAX_FAILURES, 10),
    joinFailureWindowSec: int(env.JOIN_FAILURE_WINDOW_SECONDS, 600),

    // 第三階段:多人房間與斷線重連
    roomMaxMembers: Math.min(10, Math.max(2, int(env.ROOM_MAX_MEMBERS, 6))),
    memberGraceSec: int(env.MEMBER_GRACE_SECONDS, 120),
  };
}
