import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createIdentity, deriveChannelKeys, sealBytes, unsealBytes } from '../public/js/e2e.js';
import {
  FLAG_ENC,
  FLAG_PLAIN,
  FileSession,
  SpeedMeter,
  chooseChunkSize,
  decodeFrame,
  encodeFrame,
  frameHeader,
  safeMime,
  sanitizeFileName,
} from '../public/js/transfer.js';
import { isFileAbort, summarize } from '../public/js/metrics.js';

globalThis.isSecureContext = true; // Node 不是瀏覽器,手動標示為安全環境才能用 Web Crypto

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

test('區塊大小依 SCTP 訊息上限決定', () => {
  assert.equal(chooseChunkSize(262144), 64 * 1024); // Chrome
  assert.equal(chooseChunkSize(1073741823), 64 * 1024); // Firefox
  assert.equal(chooseChunkSize(Infinity), 64 * 1024);
  assert.equal(chooseChunkSize(65536), 63 * 1024); // 要留 header + 加密的空間
  assert.equal(chooseChunkSize(null), 16 * 1024); // 不知道就用保守值
  assert.equal(chooseChunkSize(undefined), 16 * 1024);
  assert.equal(chooseChunkSize(2000), 1024);
});

test('frame 編碼 / 解碼', () => {
  const id = '0123456789abcdef';
  const payload = crypto.randomBytes(1000);
  const header = frameHeader(FLAG_PLAIN, id, 70000);
  const frame = encodeFrame(header, payload);
  assert.equal(frame.length, 13 + 1000);
  const f = decodeFrame(frame.buffer);
  assert.equal(f.flag, FLAG_PLAIN);
  assert.equal(f.id, id);
  assert.equal(f.index, 70000);
  assert.deepEqual(Buffer.from(f.payload), payload);
  assert.equal(decodeFrame(new ArrayBuffer(5)), null);
  const bad = encodeFrame(frameHeader(FLAG_ENC, id, 1), payload);
  bad[0] = 9;
  assert.equal(decodeFrame(bad.buffer), null);
});

test('對方傳來的檔名與 MIME 會被清理', () => {
  const traversal = sanitizeFileName('../../etc/passwd');
  assert.ok(!traversal.includes('/') && !traversal.startsWith('.'), traversal);
  assert.equal(sanitizeFileName('evil‮gpj.exe'), 'evilgpj.exe'); // 雙向文字偽裝副檔名
  assert.equal(sanitizeFileName('con<>:"|?*.txt'), 'con_______.txt');
  assert.equal(sanitizeFileName('report.pdf  '), 'report.pdf');
  assert.equal(sanitizeFileName('a\u0000b\nc.txt'), 'abc.txt');
  assert.equal(sanitizeFileName(''), 'file');
  assert.equal(sanitizeFileName('   ...'), 'file');
  assert.equal(sanitizeFileName(null), 'file');
  const long = sanitizeFileName(`${'檔'.repeat(300)}.docx`);
  assert.equal([...long].length, 200);
  assert.ok(long.endsWith('.docx'));

  assert.equal(safeMime('image/PNG'), 'image/png');
  assert.equal(safeMime('text/html; charset=utf-8'), '');
  assert.equal(safeMime('<script>'), '');
  assert.equal(safeMime(undefined), '');
});

test('速度計:最近 2 秒的平均', () => {
  const m = new SpeedMeter(2000);
  assert.equal(m.rate(), null);
  for (let t = 0; t <= 3000; t += 10) m.sample(t, t * 1000); // 1 MB/s
  assert.ok(Math.abs(m.rate() - 1_000_000) < 1);
  assert.ok(m.samples.length <= 60, `samples: ${m.samples.length}`); // 樣本數有上限
});

async function keyPair(sessionId = 'sess') {
  const [a, b] = await Promise.all([createIdentity(), createIdentity()]);
  const ka = await deriveChannelKeys(a, b.publicB64, { sessionId, localId: 'A', remoteId: 'B' });
  const kb = await deriveChannelKeys(b, a.publicB64, { sessionId, localId: 'B', remoteId: 'A' });
  return [ka, kb];
}

test('區塊加密:header 綁進 AAD,換區塊編號或竄改都解不開', async () => {
  const [ka, kb] = await keyPair();
  const id = 'aaaaaaaaaaaaaaaa';
  const data = crypto.randomBytes(4096);
  const h5 = frameHeader(FLAG_ENC, id, 5);
  const sealed = await sealBytes(ka, data, h5);
  assert.equal(sealed.length, data.length + 28);
  assert.deepEqual(Buffer.from(await unsealBytes(kb, sealed, h5)), data);

  await assert.rejects(unsealBytes(kb, sealed, frameHeader(FLAG_ENC, id, 6))); // 區塊被調換
  await assert.rejects(unsealBytes(kb, sealed, frameHeader(FLAG_ENC, 'bbbbbbbbbbbbbbbb', 5))); // 搬到別的檔案
  const tampered = sealed.slice();
  tampered[100] ^= 1;
  await assert.rejects(unsealBytes(kb, tampered, h5));
  await assert.rejects(unsealBytes(ka, sealed, h5)); // 反射回傳送者
  await assert.rejects(unsealBytes(kb, sealed.subarray(0, 20), h5));
});

// ---------------------------------------------------------------------------
// 兩個 FileSession 透過假的通道互傳
// ---------------------------------------------------------------------------

/** 模擬檔案 DataChannel:send 之後資料留在 bufferedAmount,下一輪事件迴圈才送達 */
class FakeChannel extends EventTarget {
  constructor(net) {
    super();
    this.net = net;
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 1024 * 1024;
    this.maxBuffered = 0;
  }

  send(data) {
    if (this.readyState !== 'open') throw new Error('InvalidStateError');
    const buf = new Uint8Array(data).buffer; // 複製
    const conn = this.net.conn;
    this.bufferedAmount += buf.byteLength;
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
    setImmediate(() => {
      const before = this.bufferedAmount;
      this.bufferedAmount -= buf.byteLength;
      const low = this.bufferedAmountLowThreshold;
      if (before > low && this.bufferedAmount <= low) this.dispatchEvent(new Event('bufferedamountlow'));
      if (this.net.conn === conn) this.net.onChunk(this.to, buf); // 連線斷了的話,在途資料遺失
    });
  }
}

function fakeLink(net, name) {
  return {
    device: name,
    label: name,
    ready: false,
    keys: null,
    ch: null,
    other: null,
    recorder: {
      logs: [],
      logFile(r) {
        this.logs.push(r);
      },
    },
    dataChannel() {
      return this.ready && this.ch?.readyState === 'open' ? this.ch : null;
    },
    maxMessageSize() {
      return 262144;
    },
    // 控制訊息走另一條通道:同一條通道內依序送達,但比資料晚一點(跨通道不保證順序)
    sendContent(obj) {
      if (!this.ready) return false;
      const conn = net.conn;
      const msg = JSON.parse(JSON.stringify(obj));
      const to = this.other;
      setTimeout(() => {
        if (net.conn === conn && to.ready) to.files.onControl(msg);
      }, 1);
      return true;
    },
  };
}

async function makePair({ e2e = false } = {}) {
  const net = { conn: 0, onChunk: (link, buf) => link.files.onChunk(buf) };
  const a = fakeLink(net, 'A');
  const b = fakeLink(net, 'B');
  a.other = b;
  b.other = a;
  a.files = new FileSession(a);
  b.files = new FileSession(b);
  if (e2e) [a.keys, b.keys] = await keyPair();
  return { net, a, b };
}

function connect(net, a, b) {
  net.conn++;
  a.ch = new FakeChannel(net);
  b.ch = new FakeChannel(net);
  a.ch.to = b;
  b.ch.to = a;
  a.ready = true;
  b.ready = true;
  a.files.onReady();
  b.files.onReady();
}

function disconnect(net, a, b) {
  net.conn++;
  for (const l of [a, b]) {
    l.ready = false;
    if (l.ch) {
      l.ch.readyState = 'closed';
      l.ch.dispatchEvent(new Event('close'));
    }
    l.files.onDown();
  }
}

function until(session, pred, ms = 15000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new Error('timeout'));
    }, ms);
    session.on('update', (t) => {
      if (done || !pred(t)) return;
      done = true;
      clearTimeout(timer);
      resolve(t);
    });
  });
}

/** 第 n 個區塊送達 link 時 resolve(在下一個區塊送達之前) */
function onNthChunk(net, link, n) {
  return new Promise((resolve) => {
    let count = 0;
    const prev = net.onChunk;
    net.onChunk = (to, buf) => {
      prev(to, buf);
      if (to === link && ++count === n) {
        net.onChunk = prev;
        resolve();
      }
    };
  });
}

const randomFile = (size, name = 'test.bin') => {
  const bytes = crypto.randomBytes(size);
  return { bytes, file: new File([bytes], name, { type: 'application/octet-stream' }) };
};

const blobBytes = async (blob) => Buffer.from(await blob.arrayBuffer());

test('傳檔:詢問 → 接受 → 收齊,內容一致,兩邊都有紀錄', async () => {
  const { net, a, b } = await makePair();
  connect(net, a, b);
  b.files.on('incoming', (t) => {
    assert.equal(t.name, 'test.bin');
    assert.equal(t.size, 10 * 1024 * 1024 + 123);
    b.files.accept(t.id);
  });
  const { bytes, file } = randomFile(10 * 1024 * 1024 + 123);
  const sent = a.files.offer(file);
  const [ta, tb] = await Promise.all([
    until(a.files, (t) => t.state === 'done'),
    until(b.files, (t) => t.state === 'done'),
  ]);
  assert.equal(ta, sent);
  assert.equal(ta.chunk, 64 * 1024);
  assert.ok((await blobBytes(tb.blob)).equals(bytes));
  assert.equal(tb.blob.type, 'application/octet-stream');
  // 流量控制:緩衝區不會無限長大
  assert.ok(a.ch.maxBuffered <= 4 * 1024 * 1024 + 70 * 1024, `max buffered ${a.ch.maxBuffered}`);

  const [ls] = a.recorder.logs;
  const [lr] = b.recorder.logs;
  assert.equal(ls.direction, 'send');
  assert.equal(ls.success, true);
  assert.equal(ls.bytes, file.size);
  assert.equal(ls.chunkBytes, 64 * 1024);
  assert.equal(ls.retries, 0);
  assert.ok(ls.durationMs > 0 && ls.waitMs >= 0);
  assert.ok(ls.maxStallMs >= 0 && ls.maxStallMs < ls.durationMs);
  assert.equal(lr.direction, 'receive');
  assert.equal(lr.success, true);
});

test('斷點續傳(E2E 加密):傳到一半斷線,重連後從中斷的區塊接續', async () => {
  const { net, a, b } = await makePair({ e2e: true });
  connect(net, a, b);
  b.files.on('incoming', (t) => b.files.accept(t.id));
  const { bytes, file } = randomFile(6 * 1024 * 1024);

  let cut = false;
  onNthChunk(net, b, 30).then(() => {
    cut = true;
    disconnect(net, a, b);
    const [ta] = a.files.outgoing.values();
    const [tb] = b.files.incoming.values();
    assert.equal(ta.state, 'paused');
    assert.equal(tb.state, 'paused');
    setTimeout(() => connect(net, a, b), 30);
  });

  a.files.offer(file);
  const [ta, tb] = await Promise.all([
    until(a.files, (t) => t.state === 'done'),
    until(b.files, (t) => t.state === 'done'),
  ]);
  assert.ok(cut);
  assert.ok((await blobBytes(tb.blob)).equals(bytes));
  assert.equal(ta.resumes, 1);
  assert.equal(tb.resumes, 1);
  assert.ok(ta.outageMs >= 20, `outage ${ta.outageMs}`);
  const ls = a.recorder.logs[0];
  assert.equal(ls.success, true);
  assert.equal(ls.retries, 1);
  assert.ok(ls.outageMs >= 20);
});

test('接收端拒絕、傳送端取消', async () => {
  const { net, a, b } = await makePair();
  connect(net, a, b);
  b.files.on('incoming', (t) => (t.name === 'no.txt' ? b.files.reject(t.id) : b.files.accept(t.id)));

  a.files.offer(randomFile(1000, 'no.txt').file);
  const rejected = await until(a.files, (t) => t.state === 'rejected');
  assert.equal(rejected.failReason, 'rejected');
  assert.equal(a.recorder.logs.at(-1).failureReason, 'rejected');
  assert.ok(isFileAbort('rejected'));

  // 傳送到一半取消
  const reached = onNthChunk(net, b, 6);
  const big = a.files.offer(randomFile(8 * 1024 * 1024, 'big.bin').file);
  await reached;
  a.files.cancel(big.id);
  const tb = await until(b.files, (t) => t.state === 'cancelled');
  assert.equal(tb.cancelledBy, 'remote');
  assert.equal(tb.parts.length + tb.pending.length, 0); // 收到一半的資料已釋放
  assert.equal(big.state, 'cancelled');
  assert.equal(b.recorder.logs.at(-1).failureReason, 'cancelled_remote');
});

test('斷線時取消:連線恢復後才通知對方', async () => {
  const { net, a, b } = await makePair();
  connect(net, a, b);
  b.files.on('incoming', (t) => b.files.accept(t.id));
  const reached = onNthChunk(net, b, 4);
  const t = a.files.offer(randomFile(8 * 1024 * 1024).file);
  await reached;
  disconnect(net, a, b);
  a.files.cancel(t.id);
  assert.equal(t.notifyCancel, true);
  connect(net, a, b);
  const tb = await until(b.files, (x) => x.state === 'cancelled');
  assert.equal(tb.cancelledBy, 'remote');
});

test('對方重新整理網頁:傳送中的檔案重新詢問並從頭傳;接收中的檔案失敗', async () => {
  const { net, a, b } = await makePair();
  connect(net, a, b);
  b.files.on('incoming', (t) => b.files.accept(t.id));
  const { bytes, file } = randomFile(4 * 1024 * 1024);
  const reached = onNthChunk(net, b, 11);
  const ta = a.files.offer(file);
  await reached;

  // B 重新整理:記憶體裡的狀態全部消失
  disconnect(net, a, b);
  b.files = new FileSession(b);
  a.files.onPeerRestarted();
  assert.equal(ta.state, 'offered');
  let prompts = 0;
  b.files.on('incoming', (t) => {
    prompts++;
    b.files.accept(t.id);
  });
  connect(net, a, b);
  const tb = await until(b.files, (t) => t.state === 'done');
  await until(a.files, (t) => t.state === 'done');
  assert.equal(prompts, 1);
  assert.ok((await blobBytes(tb.blob)).equals(bytes));
  assert.equal(ta.restarts, 1);

  // A(傳送端)重新整理:B 這邊收到一半的檔案失敗
  const reached2 = onNthChunk(net, b, 4);
  const t2 = a.files.offer(randomFile(8 * 1024 * 1024).file);
  await reached2;
  const tb2 = b.files.incoming.get(t2.id);
  disconnect(net, a, b);
  b.files.onPeerRestarted();
  assert.equal(tb2.state, 'failed');
  assert.equal(tb2.failReason, 'sender_reloaded');
});

test('竄改加密區塊:接收端停止並發出安全警告,傳送端收到取消', async () => {
  const { net, a, b } = await makePair({ e2e: true });
  connect(net, a, b);
  b.files.on('incoming', (t) => b.files.accept(t.id));
  const notices = [];
  b.files.on('notice', (n) => notices.push(n));
  let n = 0;
  net.onChunk = (link, buf) => {
    if (link === b && ++n === 4) new Uint8Array(buf)[200] ^= 0xff; // 中間人改掉第 4 個區塊
    link.files.onChunk(buf);
  };
  const ta = a.files.offer(randomFile(2 * 1024 * 1024).file);
  const tb = await until(b.files, (t) => t.state === 'failed');
  assert.equal(tb.failReason, 'decrypt_failed');
  assert.equal(tb.received, 3);
  assert.equal(notices[0]?.kind, 'error');
  await until(a.files, (t) => t === ta && t.state === 'cancelled');
});

test('雙方有金鑰時拒收明文區塊(防降級)', async () => {
  const { net, a, b } = await makePair({ e2e: true });
  connect(net, a, b);
  a.keys = null; // 傳送端被改成不加密
  b.files.on('incoming', (t) => b.files.accept(t.id));
  a.files.offer(randomFile(100_000).file);
  const tb = await until(b.files, (t) => t.state === 'failed');
  assert.equal(tb.failReason, 'plaintext_rejected');
});

test('空檔案、尚未連線時送出的檔案', async () => {
  const { net, a, b } = await makePair();
  b.files.on('incoming', (t) => b.files.accept(t.id));
  const t0 = a.files.offer(new File([], 'empty.txt'));
  assert.equal(t0.state, 'offered'); // 還沒連線:先排著
  connect(net, a, b);
  const tb = await until(b.files, (t) => t.state === 'done');
  await until(a.files, (t) => t.state === 'done');
  assert.equal(tb.blob.size, 0);
});

test('實驗紀錄摘要:檔案成功 / 失敗與平均速度(拒絕、取消不算失敗)', () => {
  const rec = (o) => ({ event: 'file', direction: 'send', ...o });
  const sum = summarize([
    rec({ success: 1, payload_bytes: 10_000_000, duration_ms: 1000, avg_speed_mbps: 80 }),
    rec({ success: 1, payload_bytes: 30_000_000, duration_ms: 1000, avg_speed_mbps: 240, retries: 1 }),
    rec({ success: 0, failure_reason: 'rejected' }),
    rec({ success: 0, failure_reason: 'cancelled_local' }),
    rec({ success: 0, failure_reason: 'link_closed:local_left' }),
    rec({ success: 0, failure_reason: 'link_closed:ice_failed' }),
    rec({ success: 0, failure_reason: 'decrypt_failed' }),
  ]);
  assert.equal(sum.filesOk, 2);
  assert.equal(sum.filesFailed, 2);
  assert.equal(sum.fileResumed, 1);
  assert.equal(sum.fileMbps, 160); // 40 MB × 8 / 2 秒
});
