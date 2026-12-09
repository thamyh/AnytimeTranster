import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildIceServers } from '../server/ice.js';
import { loadConfig } from '../server/config.js';
import { sha256 } from '../public/js/sha256.js';
import { computeSas, extractFingerprint } from '../public/js/sas.js';
import { csvEscape, toCSV } from '../public/js/metrics.js';

const hex = (u8) => Buffer.from(u8).toString('hex');

test('純 JS SHA-256 與 Node crypto 結果一致', () => {
  const lengths = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 4097];
  for (const n of lengths) {
    const data = crypto.randomBytes(n);
    assert.equal(hex(sha256(new Uint8Array(data))), crypto.createHash('sha256').update(data).digest('hex'), `length ${n}`);
  }
  assert.equal(
    hex(sha256(new TextEncoder().encode('abc'))),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

const sdpA = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:01\r\na=setup:actpass\r\n';
const sdpB = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 dd:ee:ff:02\r\na=setup:active\r\n';
const sdpM = 'v=0\r\na=fingerprint:sha-256 99:99:99:99\r\n';

test('SAS:兩邊算出相同的驗證碼;被換掉 fingerprint 時不同', async () => {
  assert.equal(extractFingerprint(sdpA), 'sha-256 AA:BB:CC:01');
  assert.equal(extractFingerprint(sdpB), 'sha-256 DD:EE:FF:02');

  const atA = await computeSas(sdpA, sdpB);
  const atB = await computeSas(sdpB, sdpA);
  assert.match(atA.code, /^\d{3} \d{3}$/);
  assert.equal(atA.code, atB.code);

  // 中間人:A 以為對方是 M,B 以為對方是 M
  const aWithMitm = await computeSas(sdpA, sdpM);
  const bWithMitm = await computeSas(sdpM, sdpB);
  assert.notEqual(aWithMitm.code, bWithMitm.code);
  assert.equal(await computeSas('', sdpB), null);
});

test('CSV:跳脫逗號 / 引號 / 換行,並防止公式注入', () => {
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape('=1+1'), "'=1+1");
  assert.equal(csvEscape(-5), '-5');
  assert.equal(csvEscape(12.34567), '12.346');
  assert.equal(csvEscape(null), '');
  const csv = toCSV([{ a: 1, b: 'x' }], ['a', 'b']);
  assert.equal(csv, '﻿a,b\r\n1,x\r\n');
});

test('TURN:coturn REST 時效帳密', () => {
  const config = loadConfig({
    TURN_URLS: 'turn:turn.example.org:3478',
    TURN_SECRET: 's3cret',
    TURN_TTL_SECONDS: '600',
    STUN_URLS: 'stun:stun.example.org:3478',
  });
  const now = 1_700_000_000_000;
  const { iceServers, turnConfigured } = buildIceServers(config, now);
  assert.ok(turnConfigured);
  assert.deepEqual(iceServers[0], { urls: ['stun:stun.example.org:3478'] });
  const turn = iceServers[1];
  const [expiry] = turn.username.split(':');
  assert.equal(Number(expiry), now / 1000 + 600);
  assert.equal(turn.credential, crypto.createHmac('sha1', 's3cret').update(turn.username).digest('base64'));

  const none = buildIceServers(loadConfig({}));
  assert.equal(none.turnConfigured, false);
  assert.equal(none.iceServers.length, 1);
});

// ---------------------------------------------------------------------------
// 第三階段
// ---------------------------------------------------------------------------

test('SAS v2:涵蓋加密公鑰;公鑰被換掉時兩邊數字不同', async () => {
  const kA = 'BAAA-key-A';
  const kB = 'BAAA-key-B';
  const kM = 'BAAA-key-M';
  const atA = await computeSas(sdpA, sdpB, kA, kB);
  const atB = await computeSas(sdpB, sdpA, kB, kA);
  assert.equal(atA.code, atB.code);
  assert.ok(atA.coversKeys);
  // DTLS 指紋相同,但加密公鑰被中間人換掉
  const aSeesM = await computeSas(sdpA, sdpB, kA, kM);
  const bSeesM = await computeSas(sdpB, sdpA, kB, kM);
  assert.notEqual(aSeesM.code, bSeesM.code);
  // 有一邊沒有公鑰 → 退回 v1(只看 DTLS 指紋)
  const v1 = await computeSas(sdpA, sdpB);
  assert.equal((await computeSas(sdpA, sdpB, kA, null)).code, v1.code);
  assert.equal(v1.coversKeys, false);
});

test('端對端加密:ECDH + HKDF + AES-GCM,方向、房間、竄改都會被擋下', async () => {
  globalThis.isSecureContext = true; // Node 沒有這個屬性,測試時假裝是 HTTPS
  const { createIdentity, deriveChannelKeys, seal, unseal } = await import('../public/js/e2e.js');
  const a = await createIdentity();
  const b = await createIdentity();
  assert.ok(a && b);
  assert.notEqual(a.publicB64, b.publicB64);

  const ctxA = { sessionId: 's1', localId: 'A', remoteId: 'B' };
  const ctxB = { sessionId: 's1', localId: 'B', remoteId: 'A' };
  const keysA = await deriveChannelKeys(a, b.publicB64, ctxA);
  const keysB = await deriveChannelKeys(b, a.publicB64, ctxB);

  const msg = { t: 'text', id: 'x1', body: '你好 https://example.org' };
  const wire = await seal(keysA, msg);
  assert.equal(wire.t, 'enc');
  assert.ok(!JSON.stringify(wire).includes('example.org')); // 密文裡看不到明文
  assert.deepEqual(await unseal(keysB, wire), msg);
  // 反方向也可以
  assert.deepEqual(await unseal(keysA, await seal(keysB, { t: 'text', id: 'y', body: 'ok' })), { t: 'text', id: 'y', body: 'ok' });

  // 自己的訊息被反射回來 → 解不開(兩個方向用不同金鑰)
  await assert.rejects(unseal(keysA, wire));
  // 竄改一個位元 → GCM 驗證失敗
  const bytes = Buffer.from(wire.ct, 'base64');
  bytes[0] ^= 1;
  await assert.rejects(unseal(keysB, { ...wire, ct: bytes.toString('base64') }));
  // 換到別的房間(AAD 不同)→ 解不開
  const otherRoom = await deriveChannelKeys(b, a.publicB64, { ...ctxB, sessionId: 's2' });
  await assert.rejects(unseal(otherRoom, wire));
  // 中間人用自己的金鑰 → 解不開
  const m = await createIdentity();
  const keysM = await deriveChannelKeys(m, a.publicB64, ctxB);
  await assert.rejects(unseal(keysM, wire));
  // 拿自己的公鑰當對方的 → 拒絕
  await assert.rejects(deriveChannelKeys(a, a.publicB64, ctxA));
});

test('隱私模式:SDP 只留 relay candidate', async () => {
  const { stripNonRelayCandidates } = await import('../public/js/peer.js');
  const sdp = [
    'v=0',
    'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host generation 0',
    'a=candidate:2 1 udp 1686052607 60.249.1.2 50000 typ srflx raddr 192.168.1.5 rport 50000',
    'a=candidate:3 1 udp 41885439 203.0.113.9 3478 typ relay raddr 60.249.1.2 rport 50000',
    'a=fingerprint:sha-256 AA:BB',
  ].join('\r\n');
  const out = stripNonRelayCandidates(sdp);
  assert.ok(!out.includes('192.168.1.5 50000 typ host'));
  assert.ok(!out.includes('typ srflx'));
  assert.ok(out.includes('typ relay'));
  assert.ok(out.includes('a=fingerprint'));
});

test('紀錄摘要:首次連線與自動重連分開統計', async () => {
  const { summarize } = await import('../public/js/metrics.js');
  const sum = summarize([
    { event: 'connection', success: 1, connection_type: 'direct', setup_ms: 100 }, // 第一階段的舊紀錄
    { event: 'connection', attempt: 1, success: 0 },
    { event: 'connection', attempt: 2, is_reconnect: 0, success: 1, connection_type: 'relay', setup_ms: 300 },
    { event: 'connection', attempt: 3, is_reconnect: 1, success: 1, connection_type: 'direct', outage_ms: 4000 },
    { event: 'connection', attempt: 4, is_reconnect: 1, success: 0 },
    { event: 'text', direction: 'send', success: 1 },
  ]);
  assert.equal(sum.succeeded, 1);
  assert.equal(sum.failed, 1);
  assert.equal(sum.reconnects, 2);
  assert.equal(sum.reconnectOk, 1);
  assert.equal(sum.avgOutageMs, 4000);
  assert.equal(sum.direct, 2);
  assert.equal(sum.relay, 1);
});
