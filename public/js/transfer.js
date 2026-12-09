import { Emitter, randomId } from './util.js';
import { SEAL_OVERHEAD, sealBytes, unsealBytes } from './e2e.js';

/*
 * 檔案傳輸(第二階段)
 *
 * 每一條 Link(我 ↔ 某一台裝置)有一個 FileSession,負責這兩台之間所有檔案的收送。
 *
 * 兩條 DataChannel 分工:
 *   ctrl(id 0,JSON):控制訊息,和文字訊息一樣經過 link.sendContent(),有 E2E 時整則加密
 *   file(id 1,二進位):檔案區塊,一則訊息 = 一個 frame
 *
 * 控制訊息:
 *   file-offer    { id, name, size, mime, chunk, resume }   傳送端 → 接收端:詢問要不要接收
 *   file-accept   { id, have }    接收端 → 傳送端:同意,請從第 have 個區塊開始送(續傳時 have > 0)
 *   file-reject   { id, reason? } 接收端拒絕
 *   file-progress { id, have }    接收端定期回報收到幾個區塊(傳送端用來顯示進度)
 *   file-done     { id }          接收端收齊了
 *   file-cancel   { id }          任一方取消
 *
 * frame(二進位):
 *   [0]      flag:1 = 明文、2 = 已加密
 *   [1..8]   傳輸 id(8 bytes)
 *   [9..12]  區塊編號(uint32,big-endian)
 *   [13..]   資料;加密時是 IV(12) + AES-GCM 密文(含 16 bytes 驗證標籤)
 *   加密時 header(前 13 bytes)也寫進 AAD:區塊被調換順序或搬到別的檔案都會解密失敗。
 *
 * 流量控制:DataChannel 的 send() 不會擋住,資料會先堆在瀏覽器的緩衝區(bufferedAmount)。
 *   緩衝超過 4 MB 就暫停,等 bufferedamountlow(低於 1 MB)再繼續,避免吃光記憶體或被瀏覽器關掉通道。
 *
 * 斷點續傳:連線斷掉時傳輸暫停(onDown);Link 重新連上、雙方交換完 hello 後(onReady),
 *   傳送端對每個還沒完成的檔案重送 file-offer,接收端認得這個 id,
 *   直接回 file-accept { have = 已收到的區塊數 },傳送端從那裡接著送。
 *   接收端只接受「剛好是下一個」的區塊,重複的直接丟掉,所以不會重複或漏掉。
 *   對方重新整理網頁的話(記憶體裡的資料都沒了),傳送中的檔案會重新詢問一次,接收中的檔案則失敗。
 */

export const FRAME_HEADER = 13;
export const FLAG_PLAIN = 1;
export const FLAG_ENC = 2;
export const MAX_FILE_BYTES = 2 * 1024 ** 3; // 接收端要把整個檔案放在記憶體(Blob)裡
export const DEFAULT_CHUNK = 16 * 1024; // 不知道對方能收多大訊息時的保守值
export const MAX_CHUNK = 64 * 1024;
export const LOW_WATER = 1024 * 1024; // bufferedAmountLowThreshold
const MIN_CHUNK = 1024;
const MAX_REMOTE_CHUNK = 256 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const READ_BLOCK = 1024 * 1024; // 一次從磁碟讀多少
const CONSOLIDATE_BYTES = 8 * 1024 * 1024; // 收到的區塊每 8 MB 合併成一個 Blob(瀏覽器可以把大 Blob 放到磁碟)
const PROGRESS_MS = 250;
const UPDATE_MS = 150;
const RESUME_WAIT_MS = 15_000;
const MAX_OPEN_INCOMING = 20;
const MAX_NAME = 200;
const ID_RE = /^[0-9a-f]{16}$/;

const FINAL = new Set(['done', 'rejected', 'cancelled', 'failed']);
export const isFinal = (t) => FINAL.has(t.state);

/** 可以在網頁上直接預覽的圖片格式(不含 SVG:SVG 可以帶指令碼) */
export const PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

// ===========================================================================
// 小工具
// ===========================================================================

/** 依 SCTP 的單則訊息上限(pc.sctp.maxMessageSize)決定區塊大小 */
export function chooseChunkSize(maxMessageSize) {
  if (maxMessageSize === Infinity) return MAX_CHUNK;
  if (!Number.isFinite(maxMessageSize) || maxMessageSize <= 0) return DEFAULT_CHUNK;
  const fit = Math.floor((maxMessageSize - FRAME_HEADER - SEAL_OVERHEAD) / 1024) * 1024;
  return Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, fit));
}

const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
const bytesToHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

export function frameHeader(flag, id, index) {
  const h = new Uint8Array(FRAME_HEADER);
  h[0] = flag;
  h.set(hexToBytes(id), 1);
  new DataView(h.buffer).setUint32(9, index);
  return h;
}

export function encodeFrame(header, payload) {
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

export function decodeFrame(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.length < FRAME_HEADER) return null;
  const flag = u8[0];
  if (flag !== FLAG_PLAIN && flag !== FLAG_ENC) return null;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    flag,
    id: bytesToHex(u8.subarray(1, 9)),
    index: view.getUint32(9),
    header: u8.subarray(0, FRAME_HEADER),
    payload: u8.subarray(FRAME_HEADER),
  };
}

/**
 * 對方傳來的檔名不可信任:去掉控制字元與雙向文字控制字元
 * (可以把「gpj.exe」顯示成「exe.jpg」),換掉路徑與 Windows 不允許的字元,限制長度。
 */
export function sanitizeFileName(name) {
  let s = typeof name === 'string' ? name.normalize('NFC') : '';
  s = s
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[‎‏‪-‮⁦-⁩]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^[\s.]+/, '')
    .replace(/[\s.]+$/, '');
  const chars = [...s];
  if (chars.length > MAX_NAME) {
    const ext = /\.[A-Za-z0-9]{1,10}$/.exec(s)?.[0] ?? '';
    s = chars.slice(0, MAX_NAME - ext.length).join('').replace(/[\s.]+$/, '') + ext;
  }
  return s || 'file';
}

export function safeMime(type) {
  const s = typeof type === 'string' ? type.trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(s) ? s : '';
}

/** 最近 2 秒的平均速度(bytes/s) */
export class SpeedMeter {
  constructor(windowMs = 2000) {
    this.windowMs = windowMs;
    this.samples = [];
  }

  reset() {
    this.samples = [];
  }

  sample(now, bytes) {
    const s = this.samples;
    // 相隔不到 50 ms 的樣本只保留最新一筆,陣列不會無限變長
    if (s.length >= 2 && now - s[s.length - 2][0] < 50) s[s.length - 1] = [now, bytes];
    else s.push([now, bytes]);
    const cutoff = now - this.windowMs;
    while (s.length > 2 && s[1][0] <= cutoff) s.shift();
  }

  rate() {
    const s = this.samples;
    if (s.length < 2) return null;
    const [t0, b0] = s[0];
    const [t1, b1] = s[s.length - 1];
    return t1 - t0 >= 200 ? ((b1 - b0) * 1000) / (t1 - t0) : null;
  }
}

/** 給畫面與紀錄用:傳輸時間與平均速度(bytes/s),含中途斷線的時間 */
export function transferStats(t) {
  const start = t.firstByteAt ?? t.acceptedAt;
  const end = t.doneAt ?? performance.now();
  const durationMs = start != null ? end - start : null;
  return { durationMs, avgBps: durationMs > 0 && t.size > 0 ? t.size / (durationMs / 1000) : null };
}

function waitForDrain(ch) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      ch.removeEventListener('bufferedamountlow', done);
      ch.removeEventListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, 1000); // 保險:有些瀏覽器偶爾不觸發事件
    ch.addEventListener('bufferedamountlow', done);
    ch.addEventListener('close', done);
  });
}

// ===========================================================================
// FileSession
// ===========================================================================

/**
 * link 需要提供:
 *   ready            雙方交換完 hello(與加密金鑰)
 *   keys             E2E 金鑰(沒有時為 null)
 *   device           對方裝置名稱
 *   recorder         目前連線的 SessionRecorder(可能為 null)
 *   dataChannel()    已開啟的檔案 DataChannel,沒有就回傳 null
 *   maxMessageSize() SCTP 單則訊息上限
 *   sendContent(obj) 經控制通道送出(有金鑰就加密)
 *
 * 事件:
 *   'incoming' (t)  有新檔案要詢問使用者
 *   'update'   (t)  狀態或進度改變(進度最多每 150 ms 一次)
 *   'notice'   ({ kind, text })
 *
 * 傳輸物件 t 的 state:
 *   傳送:offered → sending → finishing → done;中途斷線為 paused
 *   接收:offered(詢問中)→ receiving → done;中途斷線為 paused
 *   結束狀態:done / rejected / cancelled / failed
 */
export class FileSession extends Emitter {
  constructor(link) {
    super();
    this.link = link;
    this.outgoing = new Map();
    this.incoming = new Map();
    this.pumping = false;
    this.again = false;
    this.rxChain = Promise.resolve();
    this.closed = false;
  }

  // -------------------------------------------------------------------------
  // 對外介面
  // -------------------------------------------------------------------------

  /** 送出一個檔案給這台裝置(會先詢問對方) */
  offer(file) {
    const t = this._newTransfer({
      dir: 'out',
      id: randomId(8),
      file,
      name: sanitizeFileName(file.name),
      size: file.size,
      mime: safeMime(file.type),
      chunk: null,
      total: null,
    });
    t.next = 0; // 下一個要送的區塊
    t.sentBytes = 0;
    t.ackedBytes = 0;
    t.block = null; // 預先讀進來的 1 MB
    t.notifyCancel = false;
    this.outgoing.set(t.id, t);
    if (this.closed) this._finish(t, 'failed', 'link_closed', { log: false });
    else if (t.size > MAX_FILE_BYTES) this._finish(t, 'failed', 'too_large', { log: false });
    else if (this.link.ready) this._sendOffer(t);
    this._touch(t, true);
    return t;
  }

  /** 接收端按「接受」 */
  accept(id) {
    const t = this.incoming.get(id);
    if (!t || t.state !== 'offered' || this.closed) return;
    t.accepted = true;
    t.acceptedAt = performance.now();
    if (t.total === 0) {
      this.link.sendContent({ t: 'file-accept', id, have: 0 });
      this._completeIncoming(t);
      return;
    }
    if (this.link.ready) {
      t.state = 'receiving';
      t.lastMoveAt = t.acceptedAt;
      this.link.sendContent({ t: 'file-accept', id, have: 0 });
    } else {
      t.state = 'paused'; // 連線恢復後,對方重新詢問時會自動開始
    }
    this._touch(t, true);
  }

  /** 接收端按「拒絕」 */
  reject(id) {
    const t = this.incoming.get(id);
    if (!t || t.state !== 'offered') return;
    this.link.sendContent({ t: 'file-reject', id });
    t.cancelledBy = 'local';
    this._finish(t, 'rejected', 'rejected', { log: false });
  }

  /** 任一方按「取消」 */
  cancel(id) {
    const t = this.outgoing.get(id) ?? this.incoming.get(id);
    if (!t || isFinal(t)) return;
    if (t.dir === 'in' && t.state === 'offered') return this.reject(id);
    t.cancelledBy = 'local';
    const sent = this.link.sendContent({ t: 'file-cancel', id });
    if (t.dir === 'out' && !sent) t.notifyCancel = true; // 斷線中:連線恢復後再通知對方
    this._finish(t, 'cancelled', 'cancelled_local', { log: t.accepted });
  }

  /** 還沒結束的傳輸數量(畫面用) */
  activeCount() {
    let n = 0;
    for (const t of this.outgoing.values()) if (!isFinal(t)) n++;
    for (const t of this.incoming.values()) if (!isFinal(t) && t.state !== 'offered') n++;
    return n;
  }

  // -------------------------------------------------------------------------
  // Link 呼叫的事件
  // -------------------------------------------------------------------------

  /** 控制訊息(已解密、已確認來源) */
  onControl(m) {
    if (this.closed || typeof m.id !== 'string' || !ID_RE.test(m.id)) return;
    switch (m.t) {
      case 'file-offer':
        return this._onOffer(m);
      case 'file-accept':
        return this._onAccept(this.outgoing.get(m.id), m.have);
      case 'file-reject':
        return this._onRejected(this.outgoing.get(m.id), m.reason);
      case 'file-progress':
        return this._onProgress(this.outgoing.get(m.id), m.have);
      case 'file-done':
        return this._onDone(this.outgoing.get(m.id));
      case 'file-cancel':
        return this._onRemoteCancel(this.outgoing.get(m.id) ?? this.incoming.get(m.id));
      default:
    }
  }

  /** 檔案 DataChannel 收到的二進位資料 */
  onChunk(buf) {
    if (this.closed) return;
    // 解密是非同步的,用 promise chain 保持順序
    this.rxChain = this.rxChain.then(() => this._onChunk(buf)).catch((err) => console.warn('file chunk error', err));
  }

  /** 連線可以用了(第一次連上,或斷線後重新連上) */
  onReady() {
    if (this.closed) return;
    for (const t of this.outgoing.values()) {
      if (t.state === 'offered' || t.state === 'paused') this._sendOffer(t);
      else if (t.notifyCancel && this.link.sendContent({ t: 'file-cancel', id: t.id })) t.notifyCancel = false;
    }
    // 接收中斷的檔案:等對方重新詢問;太久沒等到(例如取消通知在斷線時遺失)就放棄
    for (const t of this.incoming.values()) {
      if (t.state !== 'paused' || !t.accepted) continue;
      clearTimeout(t.resumeTimer);
      t.resumeTimer = setTimeout(() => {
        if (t.state === 'paused' && this.link.ready) this._finish(t, 'failed', 'no_resume');
      }, RESUME_WAIT_MS);
    }
    this.kick();
  }

  /** 目前的連線斷了:暫停,等重新連上 */
  onDown() {
    const now = performance.now();
    for (const t of this.outgoing.values()) {
      if (t.state !== 'sending' && t.state !== 'finishing') continue;
      t.state = 'paused';
      t.pausedAt ??= now;
      t.lastMoveAt = null; // 斷線的時間算在 outage,不算停頓
      this._halt(t);
      this._touch(t, true);
    }
    for (const t of this.incoming.values()) {
      if (t.state !== 'receiving') continue;
      t.state = 'paused';
      t.pausedAt ??= now;
      t.lastMoveAt = null;
      t.meter.reset();
      t.speed = null;
      this._touch(t, true);
    }
  }

  /** 對方重新整理了網頁:對方記憶體裡的傳輸狀態都不見了 */
  onPeerRestarted() {
    const now = performance.now();
    for (const t of this.incoming.values()) {
      if (isFinal(t)) continue;
      t.cancelledBy = 'remote';
      if (t.accepted) this._finish(t, 'failed', 'sender_reloaded');
      else this._finish(t, 'cancelled', 'sender_reloaded', { log: false });
    }
    for (const t of this.outgoing.values()) {
      if (isFinal(t)) continue;
      // 從頭來過:對方會看到新的詢問
      this._halt(t);
      Object.assign(t, {
        state: 'offered',
        accepted: false,
        next: 0,
        sentBytes: 0,
        ackedBytes: 0,
        progressBytes: 0,
        offeredAt: now,
        acceptedAt: null,
        firstByteAt: null,
        pausedAt: null,
        outageMs: 0,
        lastMoveAt: null,
        maxStallMs: 0,
        restarts: t.restarts + 1,
      });
      this._touch(t, true);
    }
  }

  /** Link 結束(對方離開、自己離開、被封鎖) */
  close(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const t of [...this.outgoing.values(), ...this.incoming.values()]) {
      if (!isFinal(t)) this._finish(t, 'failed', `link_closed:${reason}`, { log: t.accepted });
    }
  }

  // -------------------------------------------------------------------------
  // 傳送端
  // -------------------------------------------------------------------------

  _newTransfer(fields) {
    return {
      ...fields,
      state: 'offered',
      accepted: false,
      progressBytes: 0,
      offeredAt: performance.now(),
      acceptedAt: null,
      firstByteAt: null,
      doneAt: null,
      pausedAt: null,
      outageMs: 0,
      resumes: 0,
      restarts: 0,
      lastMoveAt: null, // 上次有進度的時間
      maxStallMs: 0, // 傳輸中最長多久沒有進度(不含斷線暫停的時間)
      cancelledBy: null,
      failReason: null,
      epoch: 0,
      meter: new SpeedMeter(),
      speed: null,
      lastEmit: 0,
      emitTimer: null,
      resumeTimer: null,
    };
  }

  _sendOffer(t) {
    if (t.chunk == null) {
      // 區塊大小在第一次送出 offer 時決定,之後(包括續傳)都不變
      t.chunk = chooseChunkSize(this.link.maxMessageSize());
      t.total = Math.ceil(t.size / t.chunk);
    }
    this.link.sendContent({
      t: 'file-offer',
      id: t.id,
      name: t.name,
      size: t.size,
      mime: t.mime,
      chunk: t.chunk,
      resume: t.accepted,
    });
  }

  /** 停下這個傳輸目前的傳送迴圈 */
  _halt(t) {
    t.epoch++;
    t.block = null;
    t.meter.reset();
    t.speed = null;
  }

  _onAccept(t, have) {
    if (!t || isFinal(t) || t.total == null) return;
    const h = Number.isInteger(have) && have >= 0 && have <= t.total ? have : 0;
    const now = performance.now();
    if (!t.accepted) {
      t.accepted = true;
      t.acceptedAt = now;
    } else if (t.pausedAt != null) {
      t.outageMs += now - t.pausedAt;
      t.resumes++;
    }
    t.pausedAt = null;
    this._halt(t);
    t.next = h;
    t.ackedBytes = Math.min(t.size, h * t.chunk);
    t.sentBytes = t.ackedBytes;
    t.progressBytes = t.ackedBytes;
    t.lastMoveAt = now; // 開始(或接續)傳送:從這裡開始算停頓
    t.state = h >= t.total ? 'finishing' : 'sending';
    this._touch(t, true);
    this.kick();
  }

  _onRejected(t, reason) {
    if (!t || isFinal(t)) return;
    t.cancelledBy = 'remote';
    const why = reason === 'busy' || reason === 'too_large' ? reason : 'rejected';
    this._finish(t, 'rejected', why);
  }

  _onProgress(t, have) {
    if (!t || (t.state !== 'sending' && t.state !== 'finishing') || !Number.isInteger(have)) return;
    const acked = Math.min(t.size, Math.max(0, have) * t.chunk);
    if (acked <= t.ackedBytes) return;
    t.ackedBytes = acked;
    this._updateSenderProgress(t, this.link.dataChannel());
  }

  _onDone(t) {
    if (!t || isFinal(t)) return;
    const now = performance.now();
    if (!t.accepted) {
      t.accepted = true;
      t.acceptedAt = now;
    }
    if (t.pausedAt != null) {
      t.outageMs += now - t.pausedAt;
      t.resumes++;
      t.pausedAt = null;
    }
    t.ackedBytes = t.size;
    t.progressBytes = t.size;
    this._finish(t, 'done');
  }

  _onRemoteCancel(t) {
    if (!t || isFinal(t)) return;
    t.cancelledBy = 'remote';
    this._finish(t, 'cancelled', 'cancelled_remote', { log: t.accepted });
  }

  /** 啟動傳送迴圈(同一條 Link 上的檔案依序傳送,一次一個) */
  kick() {
    if (this.closed) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    this.again = false;
    this._pump()
      .catch((err) => console.warn('file pump error', err))
      .finally(() => {
        this.pumping = false;
        if (this.again) this.kick();
      });
  }

  async _pump() {
    for (;;) {
      let t = null;
      for (const x of this.outgoing.values()) {
        if (x.state === 'sending') {
          t = x;
          break;
        }
      }
      if (!t) return;
      if (!(await this._sendFile(t))) return; // 通道還沒開:等 data-open / onReady 再 kick
    }
  }

  /** 送出 t 剩下的區塊。回傳 false 代表目前沒有可用的通道 */
  async _sendFile(t) {
    const epoch = t.epoch;
    const live = () => !this.closed && t.state === 'sending' && t.epoch === epoch;
    while (live() && t.next < t.total) {
      const ch = this.link.dataChannel();
      if (!ch) return false;
      if (ch.bufferedAmount > HIGH_WATER) {
        await waitForDrain(ch);
        this._updateSenderProgress(t, ch);
        continue;
      }
      const index = t.next;
      let data;
      try {
        data = await this._readChunk(t, index);
      } catch (err) {
        console.warn('file read failed', err);
        if (live()) this._finish(t, 'failed', 'read_error');
        return true;
      }
      if (!live() || t.next !== index) continue;
      const keys = this.link.keys;
      const header = frameHeader(keys ? FLAG_ENC : FLAG_PLAIN, t.id, index);
      const payload = keys ? await sealBytes(keys, data, header) : data;
      if (!live() || t.next !== index || ch !== this.link.dataChannel()) continue;
      try {
        ch.send(encodeFrame(header, payload));
      } catch (err) {
        if (ch.readyState !== 'open') return false;
        console.warn('file send failed', err);
        this._finish(t, 'failed', 'send_error');
        return true;
      }
      t.next = index + 1;
      t.sentBytes += data.length;
      t.firstByteAt ??= performance.now();
      this._updateSenderProgress(t, ch);
    }
    if (live() && t.next >= t.total) {
      t.state = 'finishing'; // 全部交給瀏覽器了,等對方回報收齊
      t.block = null;
      this._touch(t, true);
    }
    return true;
  }

  async _readChunk(t, index) {
    const start = index * t.chunk;
    const end = Math.min(t.size, start + t.chunk);
    let b = t.block;
    if (!b || start < b.start || end > b.start + b.data.length) {
      const blockEnd = Math.min(t.size, start + Math.max(READ_BLOCK, t.chunk));
      const data = new Uint8Array(await t.file.slice(start, blockEnd).arrayBuffer());
      if (data.length !== blockEnd - start) throw new Error('short_read');
      b = { start, data };
      t.block = b;
    }
    return b.data.subarray(start - b.start, end - b.start);
  }

  /** 傳送端的進度 = 已經離開瀏覽器緩衝區的量(至少是對方回報收到的量) */
  _updateSenderProgress(t, ch) {
    const inFlight = ch?.bufferedAmount ?? 0;
    const p = Math.min(t.size, Math.max(t.ackedBytes, t.sentBytes - inFlight));
    const now = performance.now();
    if (p > t.progressBytes) {
      this._moved(t, now);
      t.progressBytes = p;
    }
    t.meter.sample(now, t.progressBytes);
    this._touch(t);
  }

  // -------------------------------------------------------------------------
  // 接收端
  // -------------------------------------------------------------------------

  _onOffer(m) {
    const known = this.incoming.get(m.id);
    if (known) return this._onRepeatOffer(known);
    const { size, chunk } = m;
    if (!Number.isSafeInteger(size) || size < 0) return;
    if (!Number.isInteger(chunk) || chunk < MIN_CHUNK || chunk > MAX_REMOTE_CHUNK) return;
    if (size > MAX_FILE_BYTES) return this.link.sendContent({ t: 'file-reject', id: m.id, reason: 'too_large' });
    let open = 0;
    for (const x of this.incoming.values()) if (!isFinal(x)) open++;
    if (open >= MAX_OPEN_INCOMING) return this.link.sendContent({ t: 'file-reject', id: m.id, reason: 'busy' });

    const t = this._newTransfer({
      dir: 'in',
      id: m.id,
      name: sanitizeFileName(m.name),
      size,
      mime: safeMime(m.mime),
      chunk,
      total: Math.ceil(size / chunk),
    });
    t.received = 0; // 已收到的區塊數(一定是從 0 開始連續的)
    t.bytes = 0;
    t.pending = []; // 還沒合併的區塊
    t.pendingBytes = 0;
    t.parts = []; // 已合併的 Blob
    t.blob = null;
    t.resyncAt = -1;
    t.lastProgressAt = 0;
    this.incoming.set(t.id, t);
    this.emit('incoming', t);
    this._touch(t, true);
  }

  /** 認得的 id:斷線重連後對方重新詢問 */
  _onRepeatOffer(t) {
    switch (t.state) {
      case 'offered':
        return; // 使用者還沒決定
      case 'receiving':
      case 'paused':
        return this._resumeIncoming(t);
      case 'done':
        return this.link.sendContent({ t: 'file-done', id: t.id });
      case 'rejected':
        return this.link.sendContent({ t: 'file-reject', id: t.id });
      default:
        return this.link.sendContent({ t: 'file-cancel', id: t.id });
    }
  }

  _resumeIncoming(t) {
    clearTimeout(t.resumeTimer);
    if (t.pausedAt != null) {
      t.outageMs += performance.now() - t.pausedAt;
      t.resumes++;
      t.pausedAt = null;
    }
    t.state = 'receiving';
    t.resyncAt = -1;
    t.lastMoveAt = performance.now();
    t.meter.reset();
    this.link.sendContent({ t: 'file-accept', id: t.id, have: t.received });
    this._touch(t, true);
  }

  async _onChunk(buf) {
    const f = decodeFrame(buf);
    if (!f) return;
    const t = this.incoming.get(f.id);
    if (!t || t.state !== 'receiving') return;
    if (f.index < t.received) return; // 續傳時重送的重複區塊
    if (f.index > t.received) return this._resync(t);

    const keys = this.link.keys;
    let data;
    if (f.flag === FLAG_ENC) {
      if (!keys) return this._security(t, 'unexpected_encryption', `「${t.name}」的資料是加密的,但雙方沒有共同的金鑰`);
      try {
        data = await unsealBytes(keys, f.payload, f.header);
      } catch {
        return this._security(t, 'decrypt_failed', `「${t.name}」有資料區塊解密失敗(可能被竄改),已停止接收`);
      }
    } else {
      // 雙方都支援加密時拒收明文(防止被降級)
      if (keys) return this._security(t, 'plaintext_rejected', `對方送來未加密的檔案資料,已停止接收「${t.name}」`);
      data = f.payload;
    }
    if (t.state !== 'receiving' || f.index !== t.received) return; // 解密期間狀態變了

    const expected = f.index === t.total - 1 ? t.size - t.chunk * (t.total - 1) : t.chunk;
    if (data.length !== expected) {
      this.link.sendContent({ t: 'file-cancel', id: t.id });
      return this._finish(t, 'failed', 'bad_chunk');
    }

    const now = performance.now();
    t.firstByteAt ??= now;
    this._moved(t, now);
    t.pending.push(data);
    t.pendingBytes += data.length;
    t.received++;
    t.bytes += data.length;
    t.progressBytes = t.bytes;
    if (t.pendingBytes >= CONSOLIDATE_BYTES) {
      t.parts.push(new Blob(t.pending));
      t.pending = [];
      t.pendingBytes = 0;
    }
    if (t.received >= t.total) return this._completeIncoming(t);

    t.meter.sample(now, t.bytes);
    if (now - t.lastProgressAt >= PROGRESS_MS) {
      t.lastProgressAt = now;
      this.link.sendContent({ t: 'file-progress', id: t.id, have: t.received });
    }
    this._touch(t);
  }

  /** 收到跳號的區塊(理論上不會發生):請對方從缺的地方重送 */
  _resync(t) {
    if (t.resyncAt === t.received) return; // 已經要求過了,等對方從這裡重送
    t.resyncAt = t.received;
    this.link.sendContent({ t: 'file-accept', id: t.id, have: t.received });
  }

  _completeIncoming(t) {
    // 一律用 application/octet-stream:下載時不會被瀏覽器當成網頁或指令碼開啟
    t.blob = new Blob([...t.parts, ...t.pending], { type: 'application/octet-stream' });
    t.parts = [];
    t.pending = [];
    t.pendingBytes = 0;
    t.progressBytes = t.size;
    this.link.sendContent({ t: 'file-done', id: t.id });
    this._finish(t, 'done');
  }

  _security(t, reason, text) {
    this.link.sendContent({ t: 'file-cancel', id: t.id });
    this._finish(t, 'failed', reason);
    this.emit('notice', { kind: 'error', text: `${this.link.label}:${text}` });
  }

  // -------------------------------------------------------------------------
  // 共用
  // -------------------------------------------------------------------------

  _finish(t, state, reason = null, { log = true } = {}) {
    if (isFinal(t)) return;
    t.state = state;
    t.failReason = state === 'done' ? null : reason;
    t.doneAt = performance.now();
    this._halt(t);
    clearTimeout(t.resumeTimer);
    if (t.dir === 'out') t.file = null;
    else if (state !== 'done') {
      t.pending = [];
      t.parts = [];
      t.pendingBytes = 0;
    }
    if (log) this._log(t, state === 'done', reason);
    this._touch(t, true);
  }

  /** 有進度了:更新「最長停頓時間」 */
  _moved(t, now) {
    if (t.lastMoveAt != null) t.maxStallMs = Math.max(t.maxStallMs, now - t.lastMoveAt);
    t.lastMoveAt = now;
  }

  _log(t, success, reason) {
    const rec = this.link.recorder;
    if (!rec?.logFile) return;
    const { durationMs } = transferStats(t);
    rec.logFile({
      direction: t.dir === 'out' ? 'send' : 'receive',
      bytes: t.size,
      durationMs: success ? durationMs : null,
      waitMs: t.acceptedAt != null ? t.acceptedAt - t.offeredAt : null,
      outageMs: t.resumes ? t.outageMs : null,
      success,
      failureReason: success ? '' : reason,
      retries: t.resumes + t.restarts,
      chunkBytes: t.chunk,
      maxStallMs: t.firstByteAt != null ? t.maxStallMs : null,
    });
  }

  _touch(t, force = false) {
    const now = performance.now();
    if (t.state === 'sending' || t.state === 'receiving') t.speed = t.meter.rate();
    if (force || now - t.lastEmit >= UPDATE_MS) {
      clearTimeout(t.emitTimer);
      t.emitTimer = null;
      t.lastEmit = now;
      this.emit('update', t);
    } else if (!t.emitTimer) {
      t.emitTimer = setTimeout(() => {
        t.emitTimer = null;
        t.lastEmit = performance.now();
        this.emit('update', t);
      }, UPDATE_MS - (now - t.lastEmit));
    }
  }
}
