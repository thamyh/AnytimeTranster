import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { findCloudflared, parseTunnelUrl } from '../scripts/tunnel.js';

test('從 cloudflared 的輸出找出快速通道網址', () => {
  const log = [
    '2026-12-08T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
    '2026-12-08T10:00:02Z INF +--------------------------------------------------------------------------------------------+',
    '2026-12-08T10:00:02Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
    '2026-12-08T10:00:02Z INF |  https://quiet-river-sample-words.trycloudflare.com                                         |',
  ].join('\n');
  assert.equal(parseTunnelUrl(log), 'https://quiet-river-sample-words.trycloudflare.com');
  // 說明文字裡的 trycloudflare.com 不是網址
  assert.equal(parseTunnelUrl('INF Requesting new quick Tunnel on trycloudflare.com...'), null);
  assert.equal(parseTunnelUrl('https://api.trycloudflare.com.evil.example/'), null);
});

test('cloudflared 失敗訊息裡的 API 網址不能當成通道網址', () => {
  const log =
    '2026-12-08T05:42:20Z INF Requesting new quick Tunnel on trycloudflare.com...\n' +
    'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host';
  assert.equal(parseTunnelUrl(log), null);
});

test('找 cloudflared:CLOUDFLARED_PATH 優先,其次 PATH', () => {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const inPath = path.join('/opt/tools', exe);
  const exists = (p) => p === inPath || p === '/custom/cf';

  assert.equal(findCloudflared({ CLOUDFLARED_PATH: '/custom/cf', PATH: '/opt/tools' }, exists), '/custom/cf');
  assert.equal(findCloudflared({ CLOUDFLARED_PATH: '/missing/cf', PATH: '/opt/tools' }, exists), null);
  assert.equal(findCloudflared({ PATH: '/opt/tools' }, exists), inPath);
  assert.equal(findCloudflared({ PATH: '/elsewhere' }, () => false), null);
});
