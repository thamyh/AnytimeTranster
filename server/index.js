import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { buildIceServers, isTurnConfigured } from './ice.js';
import { CODE_LENGTH, SignalingHub, codeEntropyBits } from './signaling.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 沒有 .env 就用預設值 / 平台設定的環境變數
}

const config = loadConfig();
const startedAt = Date.now();
const PUBLIC_ORIGIN = originOf(config.publicUrl);

const hub = new SignalingHub({
  codeTtlSec: config.codeTtlSec,
  joinMaxFailures: config.joinMaxFailures,
  joinFailureWindowSec: config.joinFailureWindowSec,
  maxMembers: config.roomMaxMembers,
  memberGraceSec: config.memberGraceSec,
  iceProvider: () => buildIceServers(config),
});

// ---------------------------------------------------------------------------
// HTTP:靜態網頁 + 少量 API
// ---------------------------------------------------------------------------

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

app.use((req, res, next) => {
  if (config.forceHttps && !req.secure) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return res.redirect(308, `https://${req.headers.host}${req.originalUrl}`);
    }
    return res.status(403).send('HTTPS required');
  }
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

app.get('/api/config', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    codeLength: CODE_LENGTH,
    codeTtlSec: config.codeTtlSec,
    maxMembers: config.roomMaxMembers,
    memberGraceSec: config.memberGraceSec,
    publicUrl: config.publicUrl || null,
    // 只有從本機(localhost)開啟時才需要區域網路位址來產生 QR Code;
    // 經過 tunnel / 反向代理進來的請求雖然也來自 127.0.0.1,但帶有 X-Forwarded-For,不給
    lanUrls: isLoopback(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] ? lanUrls() : [],
    turnConfigured: isTurnConfigured(config),
  });
});

app.get('/api/qr', async (req, res) => {
  const text = typeof req.query.text === 'string' ? req.query.text : '';
  if (text.length > 512 || !/^https?:\/\/\S+$/i.test(text)) return res.status(400).json({ error: 'bad_text' });
  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#111111', light: '#ffffff' },
    });
    res.set('Cache-Control', 'no-store').type('image/svg+xml').send(svg);
  } catch {
    res.status(500).end();
  }
});

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    ok: true,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    ...hub.publicStats(),
  });
});

app.use(
  express.static(PUBLIC_DIR, {
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }),
);

app.use((req, res) => res.status(404).send('Not found'));

// ---------------------------------------------------------------------------
// HTTP(S) server
// ---------------------------------------------------------------------------

const useTls = Boolean(config.httpsKeyFile && config.httpsCertFile);
const server = useTls
  ? https.createServer(
      { key: fs.readFileSync(config.httpsKeyFile), cert: fs.readFileSync(config.httpsCertFile) },
      app,
    )
  : http.createServer(app);

// ---------------------------------------------------------------------------
// WebSocket 信令(路徑 /ws)
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname !== '/ws') return rejectUpgrade(socket, 404);
  if (!originAllowed(req)) return rejectUpgrade(socket, 403);
  if (config.forceHttps && requestProto(req) !== 'https') return rejectUpgrade(socket, 403);
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const client = hub.addClient({
    id: crypto.randomUUID(),
    ip: clientIp(req),
    send: (obj) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    },
  });

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // 每條連線的訊息速率限制(token bucket:容量 60,每秒補 20)
  const bucket = { tokens: 60, last: Date.now() };

  ws.on('message', (raw, isBinary) => {
    const now = Date.now();
    bucket.tokens = Math.min(60, bucket.tokens + ((now - bucket.last) / 1000) * 20);
    bucket.last = now;
    if (bucket.tokens < 1) return client.send({ type: 'error', reason: 'rate_limited' });
    bucket.tokens -= 1;

    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return client.send({ type: 'error', reason: 'bad_json' });
    }
    hub.handleMessage(client.id, msg);
  });

  ws.on('close', () => hub.removeClient(client.id));
  ws.on('error', () => {});

  client.send({ type: 'welcome', clientId: client.id, codeLength: CODE_LENGTH, codeTtlSec: config.codeTtlSec });
});

// 心跳:30 秒沒回應 pong 的連線視為斷線(手機切到背景、網路切換等)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      // ignore
    }
  }
}, 30_000);

const sweeper = setInterval(() => hub.sweep(), 5_000);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function rejectUpgrade(socket, status) {
  socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非瀏覽器的客戶端(例如測試腳本)沒有 Origin
  if (config.allowedOrigins.includes(origin)) return true;
  if (PUBLIC_ORIGIN && origin === PUBLIC_ORIGIN) return true; // 經過通道 / 反向代理時 Host 標頭不一定是對外網域
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function originOf(url) {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

function requestProto(req) {
  if (config.trustProxy > 0 && req.headers['x-forwarded-proto']) {
    return String(req.headers['x-forwarded-proto']).split(',')[0].trim();
  }
  return useTls ? 'https' : 'http';
}

function clientIp(req) {
  if (config.trustProxy > 0) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (xff.length) return xff[Math.max(0, xff.length - config.trustProxy)];
  }
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function isLoopback(addr = '') {
  const a = addr.replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

function lanUrls() {
  // 只聽本機(例如 npm run tunnel)時,區域網路 IP 連不進來,不要放進 QR Code
  if (isLoopback(config.host) || config.host === 'localhost') return [];
  const proto = useTls ? 'https' : 'http';
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) ips.push(ni.address);
    }
  }
  return ips.sort((a, b) => rank(a) - rank(b)).map((ip) => `${proto}://${ip}:${config.port}`);
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

server.listen(config.port, config.host, () => {
  const proto = useTls ? 'https' : 'http';
  const turn = isTurnConfigured(config)
    ? `已設定(${config.turnSecret ? 'coturn 時效帳密' : '固定帳密'})`
    : '未設定:P2P 直連失敗時無法改走轉送';
  console.log('');
  console.log('  隨傳 信令伺服器已啟動');
  console.log(`  本機:      ${proto}://localhost:${config.port}`);
  for (const url of lanUrls()) console.log(`  區域網路:  ${url}`);
  if (config.publicUrl) console.log(`  對外網址:  ${config.publicUrl}`);
  console.log(`  STUN:      ${config.stunUrls.join(', ') || '(無)'}`);
  console.log(`  TURN:      ${turn}`);
  console.log(
    `  配對碼:    ${CODE_LENGTH} 字元(約 ${codeEntropyBits().toFixed(1)} bits),${config.codeTtlSec} 秒後失效,` +
      `每個 IP 每 ${config.joinFailureWindowSec} 秒最多猜錯 ${config.joinMaxFailures} 次`,
  );
  console.log(`  房間:      最多 ${config.roomMaxMembers} 台裝置,斷線後保留 ${config.memberGraceSec} 秒等待重連`);
  console.log('');
});

function shutdown() {
  clearInterval(heartbeat);
  clearInterval(sweeper);
  for (const ws of wss.clients) ws.terminate();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
