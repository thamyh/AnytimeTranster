// npm run tunnel:用 Cloudflare 快速通道(Quick Tunnel)讓不同網路的裝置也能連到這台電腦上的伺服器。
//
// 1. 啟動 cloudflared,等它印出 https://xxxx.trycloudflare.com;
// 2. 用這個網址當 PUBLIC_URL 啟動信令伺服器,並且
//    - HOST=127.0.0.1:伺服器只接受本機連線,外部只能經過通道進來(區網的裝置不能直接連、也不能偽造 X-Forwarded-For);
//    - TRUST_PROXY=1:從 Cloudflare 加上的 X-Forwarded-For 讀出真實 IP,猜錯次數才會照 IP 分開計算;
// 3. 確認對外網址連得到後印出使用方式。按 Ctrl+C 會同時關閉伺服器與通道,網址隨即失效。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const URL_TIMEOUT_MS = 45_000;
const READY_TIMEOUT_MS = 60_000;
const TUNNEL_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;

/**
 * 從 cloudflared 的輸出找出快速通道的網址。
 * 快速通道的網址是幾個英文字用連字號串起來(例如 nirvana-eagles-served-reunion.trycloudflare.com);
 * 錯誤訊息裡的 https://api.trycloudflare.com/tunnel 是 cloudflared 要連的 API,不是通道網址。
 */
export function parseTunnelUrl(text) {
  const m = String(text).match(/https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com(?=[\s|/"]|$)/im);
  return m ? m[0].toLowerCase() : null;
}

/** 找 cloudflared:CLOUDFLARED_PATH → PATH → 常見的安裝位置(winget 裝完後,已開著的終端機 PATH 還沒更新)。 */
export function findCloudflared(env = process.env, exists = fs.existsSync) {
  if (env.CLOUDFLARED_PATH) return exists(env.CLOUDFLARED_PATH) ? env.CLOUDFLARED_PATH : null;
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'cloudflared.exe' : 'cloudflared';
  const dirs = String(env.PATH || env.Path || '')
    .split(path.delimiter)
    .filter(Boolean);
  if (isWin) {
    for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles]) {
      if (base) dirs.push(path.join(base, 'cloudflared'));
    }
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin');
  }
  for (const dir of dirs) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), exe);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

async function main() {
  try {
    process.loadEnvFile(path.join(ROOT, '.env'));
  } catch {
    // 沒有 .env 就用預設值
  }
  const port = Number.parseInt(process.env.PORT, 10) || 3000;

  if (await portInUse(port)) {
    fail(
      `連接埠 ${port} 已經有程式在用(多半是另一個終端機還開著 npm start)。\n` +
        '  請先到那個終端機按 Ctrl+C 關掉,再執行 npm run tunnel。',
    );
  }

  const bin = findCloudflared();
  if (!bin) {
    fail(
      '找不到 cloudflared。請先安裝:\n\n' +
        '    winget install --id Cloudflare.cloudflared\n\n' +
        '  裝好後重新開一個終端機再執行 npm run tunnel(或在 .env 設 CLOUDFLARED_PATH 指到 cloudflared.exe)。',
    );
  }

  console.log('\n  正在建立 Cloudflare 通道…');

  let tunnel = null;
  let tunnelLog = [];
  let server = null;
  let stopping = false;

  const stopAll = (code = 0) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = code; // 子程序都已結束時,事件迴圈會在下面的計時器之前自然結束
    if (server && server.exitCode === null) server.kill();
    if (tunnel && tunnel.exitCode === null) tunnel.kill();
    setTimeout(() => process.exit(code), 500).unref();
  };
  process.on('SIGINT', () => stopAll(0));
  process.on('SIGTERM', () => stopAll(0));

  // 剛切換網路(例如改連手機熱點)時 DNS 可能還沒好,cloudflared 會立刻失敗,所以自動重試幾次
  let url = null;
  for (let attempt = 1; attempt <= TUNNEL_ATTEMPTS && !url && !stopping; attempt++) {
    if (attempt > 1) {
      console.log(`  沒有成功,${RETRY_DELAY_MS / 1000} 秒後重試(第 ${attempt} / ${TUNNEL_ATTEMPTS} 次)…`);
      await sleep(RETRY_DELAY_MS);
      if (stopping) break;
    }
    ({ proc: tunnel, url, log: tunnelLog } = await startTunnel(bin, port));
    if (!url && tunnel.exitCode === null) tunnel.kill(); // 逾時:這一次放棄
  }

  if (stopping) return;
  if (!url) {
    console.error('\n  沒有拿到通道網址。cloudflared 最後的輸出:\n');
    for (const line of tunnelLog.slice(-15)) console.error(`    ${line}`);
    console.error(
      '\n  請確認這台電腦連得上網際網路。剛切換網路時等幾秒再試;' +
        '學校或公司網路可能擋住 Cloudflare 通道,可以改用手機熱點。\n',
    );
    stopAll(1);
    return;
  }

  // cloudflared 之後的輸出只留在記憶體,通道斷掉時才印出來
  tunnel.on('exit', (code) => {
    if (stopping) return;
    console.error(`\n  Cloudflare 通道已中斷(代碼 ${code})。最後的輸出:\n`);
    for (const line of tunnelLog.slice(-15)) console.error(`    ${line}`);
    console.error('');
    stopAll(1);
  });

  server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, HOST: '127.0.0.1', TRUST_PROXY: '1', PUBLIC_URL: url },
  });
  server.on('exit', (code) => {
    if (!stopping) stopAll(code ?? 1);
  });

  const ready = await waitUntilReachable(`${url}/api/health`);

  console.log('  ──────────────────────────────────────────────');
  console.log(`  Cloudflare 通道${ready ? '已就緒' : '已建立(還在等 DNS 生效,手機若打不開請等一下再試)'}`);
  console.log(`  對外網址:  ${url}`);
  console.log('');
  console.log(`  這台電腦:  開 http://localhost:${port} 建立房間,QR Code 會自動使用對外網址`);
  console.log('  其他裝置:  不論在哪個網路,掃 QR Code 或直接開對外網址');
  console.log('');
  console.log('  伺服器只接受本機與通道的連線,區域網路 IP 在這個模式下不能用。');
  console.log('  網址每次啟動都不一樣;按 Ctrl+C 會關閉伺服器與通道,網址隨即失效。');
  console.log('  ──────────────────────────────────────────────\n');
}

/** 啟動一次 cloudflared,等它印出通道網址。失敗(結束或逾時)時 url 為 null;log 在之後仍會持續累積。 */
function startTunnel(bin, port) {
  // 用 127.0.0.1 而不是 localhost:Windows 上 localhost 可能先解析成 ::1,而伺服器只聽 IPv4
  const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = [];
  return new Promise((resolve) => {
    const done = (url) => {
      clearTimeout(timer);
      resolve({ proc, url, log });
    };
    const timer = setTimeout(() => done(null), URL_TIMEOUT_MS);
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) if (line.trim()) log.push(line);
      if (log.length > 40) log.splice(0, log.length - 40);
      const found = parseTunnelUrl(text);
      if (found) done(found);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (err) => {
      log.push(String(err));
      done(null);
    });
    proc.on('exit', () => done(null));
  });
}

async function waitUntilReachable(healthUrl) {
  // 新的 trycloudflare 網址要幾秒才查得到 DNS;太早查會讓本機 DNS 快取「查無此網域」,所以先等一下
  await sleep(3000);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return true;
    } catch {
      // 還沒好
    }
    await sleep(2000);
  }
  return false;
}

/** 有程式接受 127.0.0.1:port 的連線就算被占用(Windows 上同一個埠可以再綁特定位址,所以不能只靠試綁)。 */
function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(1000);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => resolve(false));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => fail(String(err?.stack || err)));
}
