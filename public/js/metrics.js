import { randomId } from './util.js';

/*
 * 實驗數據紀錄
 *
 * - 每筆紀錄存在這台裝置瀏覽器的 localStorage,不會上傳到伺服器,也不記錄傳送的內容。
 * - 兩台裝置各自記錄、各自匯出 CSV;用 session_id 可以把兩邊的紀錄對起來。
 * - 欄位定義見 docs/ARCHITECTURE.md「實驗數據的量測方式」。
 */

export const APP_VERSION = '0.5.0';
// 每筆紀錄各存一個 key(而不是整個陣列存一個 key),
// 同一台裝置開兩個分頁同時寫入時才不會互相覆蓋。
const KEY_PREFIX = 'suichuan.rec.';
const MAX_RECORDS = 3000; // localStorage 每個網域約 5 MB

export const CSV_COLUMNS = [
  'record_id',
  'timestamp',
  'local_time',
  'session_id',
  'role',
  'event',
  'direction',
  'scenario',
  'local_network',
  'remote_network',
  'local_device',
  'remote_device',
  'connection_type',
  'local_candidate',
  'remote_candidate',
  'transport_protocol',
  'relay_protocol',
  'candidates_gathered',
  'setup_ms',
  'ice_rtt_ms',
  'app_rtt_ms',
  'payload_bytes',
  'duration_ms',
  'avg_speed_mbps',
  'success',
  'failure_reason',
  'end_reason',
  'disconnect_count',
  'path_changes',
  'sas_result',
  'bytes_sent',
  'bytes_received',
  'relay_bytes',
  'turn_configured',
  'browser_net_api',
  // 第三階段
  'member_id',
  'peer_id',
  'room_size',
  'attempt',
  'is_reconnect',
  'reconnect_trigger',
  'outage_ms',
  'privacy_mode',
  'remote_privacy',
  'e2e',
  'retries',
  // 第二階段(檔案)
  'chunk_bytes',
  'wait_ms',
  'max_stall_ms',
  // 0.5.0:房間驗證碼
  'sas_scope',
  'app_version',
];

// ---------- 儲存 ----------

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // 有些瀏覽器的私密模式會直接丟錯
  }
}

function recordKeys() {
  const ls = storage();
  if (!ls) return [];
  const keys = [];
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k?.startsWith(KEY_PREFIX)) keys.push(k);
  }
  return keys;
}

function put(record) {
  try {
    storage()?.setItem(KEY_PREFIX + record.record_id, JSON.stringify(record));
  } catch (err) {
    console.warn('無法寫入實驗紀錄', err);
  }
}

function prune() {
  const keys = recordKeys();
  if (keys.length <= MAX_RECORDS) return;
  const records = listRecords();
  for (const r of records.slice(0, records.length - MAX_RECORDS)) storage()?.removeItem(KEY_PREFIX + r.record_id);
}

function localTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 依建立時間排序(舊 → 新) */
export function listRecords() {
  const ls = storage();
  if (!ls) return [];
  const records = [];
  for (const k of recordKeys()) {
    try {
      const r = JSON.parse(ls.getItem(k));
      if (r && typeof r === 'object') records.push(r);
    } catch {
      // 壞掉的紀錄略過
    }
  }
  return records.sort((a, b) => (a._t ?? 0) - (b._t ?? 0));
}

export function addRecord(fields) {
  const now = new Date();
  const record = {
    record_id: randomId(6),
    timestamp: now.toISOString(),
    local_time: localTime(now),
    app_version: APP_VERSION,
    _t: performance.timeOrigin + performance.now(), // 排序用,不輸出到 CSV
    ...fields,
  };
  put(record);
  prune();
  return record.record_id;
}

export function updateRecord(id, patch) {
  const raw = storage()?.getItem(KEY_PREFIX + id);
  if (!raw) return;
  try {
    put({ ...JSON.parse(raw), ...patch });
  } catch {
    // ignore
  }
}

export function clearRecords() {
  for (const k of recordKeys()) storage()?.removeItem(k);
}

// ---------- CSV ----------

function formatValue(v) {
  if (v == null) return '';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '';
    return String(Number.isInteger(v) ? v : Math.round(v * 1000) / 1000);
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  let s = String(v);
  // 避免 Excel 把 = + - @ 開頭的文字當成公式(CSV injection)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s;
}

export function csvEscape(v) {
  const s = formatValue(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(records, columns = CSV_COLUMNS) {
  const lines = [columns.join(',')];
  for (const r of records) lines.push(columns.map((c) => csvEscape(r[c])).join(','));
  // 加 BOM,Excel 開啟 UTF-8 中文才不會變亂碼
  return `﻿${lines.join('\r\n')}\r\n`;
}

export function downloadCSV(deviceLabel = 'device') {
  const blob = new Blob([toCSV(listRecords())], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = localTime(new Date()).replace(/[-: ]/g, '').slice(0, 12);
  const dev = deviceLabel.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'device';
  a.href = url;
  a.download = `suichuan-${dev}-${stamp}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- 統計摘要 ----------

/**
 * 這些原因代表「嘗試被中止」而不是「連線失敗」(例如對方剛好離線、自己離開房間、被較新的嘗試取代),
 * 仍然會留在 CSV 裡,但不算進失敗率。
 */
export const ABORT_REASONS = new Set([
  'peer_offline',
  'peer_reloaded',
  'peer_left',
  'peer_timeout',
  'peer_request',
  'peer_rebuild',
  'local_left',
  'page_closed',
  'replaced',
  'room_gone',
  'signaling_lost',
  'privacy_change',
  'sas_mismatch',
  'peer_sas_mismatch',
]);

/** 檔案紀錄:使用者自己拒絕 / 取消,或連線被中止,不算傳輸失敗 */
const FILE_ABORTS = new Set(['rejected', 'busy', 'cancelled_local', 'cancelled_remote', 'sender_reloaded']);

export function isFileAbort(reason) {
  const r = String(reason ?? '');
  if (FILE_ABORTS.has(r)) return true;
  return r.startsWith('link_closed:') && ABORT_REASONS.has(r.slice('link_closed:'.length));
}

const avg = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function summarize(records) {
  const all = records.filter(
    (r) => r.event === 'connection' && !(r.success === 0 && ABORT_REASONS.has(r.failure_reason)),
  );
  const pick = (list, key) => list.map((r) => num(r[key])).filter((v) => v != null);
  // 第一次連線(attempt = 1,或第一階段沒有 attempt 欄位的舊紀錄)
  const conns = all.filter((r) => (r.attempt ?? 1) === 1);
  const ok = conns.filter((r) => r.success === 1);
  // 曾經連上、之後斷線的自動重連
  const reconnects = all.filter((r) => r.is_reconnect === 1);
  const reOk = reconnects.filter((r) => r.success === 1);
  const allOk = all.filter((r) => r.success === 1);
  return {
    connections: conns.length,
    succeeded: ok.length,
    failed: conns.length - ok.length,
    direct: allOk.filter((r) => r.connection_type === 'direct').length,
    relay: allOk.filter((r) => r.connection_type === 'relay').length,
    avgSetupMs: avg(pick(ok, 'setup_ms')),
    avgIceRttMs: avg(pick(allOk, 'ice_rtt_ms')),
    avgAppRttMs: avg(pick(allOk, 'app_rtt_ms')),
    reconnects: reconnects.length,
    reconnectOk: reOk.length,
    avgOutageMs: avg(pick(reOk, 'outage_ms')),
    texts: records.filter((r) => r.event === 'text').length,
    ...summarizeFiles(records),
  };
}

function summarizeFiles(records) {
  const files = records.filter((r) => r.event === 'file');
  const ok = files.filter((r) => r.success === 1);
  const failed = files.filter((r) => r.success === 0 && !isFileAbort(r.failure_reason));
  // 平均速度用「總位元組 / 總時間」(大檔案權重較大),小於 1 ms 的不算
  const timed = ok.filter((r) => num(r.duration_ms) >= 1 && num(r.payload_bytes) > 0);
  const bytes = timed.reduce((s, r) => s + r.payload_bytes, 0);
  const ms = timed.reduce((s, r) => s + r.duration_ms, 0);
  return {
    files: ok.length + failed.length,
    filesOk: ok.length,
    filesFailed: failed.length,
    fileResumed: ok.filter((r) => (r.retries ?? 0) > 0).length,
    fileMbps: ms > 0 ? (bytes * 8) / ms / 1000 : null,
    fileBytes: ok.reduce((s, r) => s + (num(r.payload_bytes) ?? 0), 0),
  };
}

// ---------- 一次連線的紀錄器 ----------

/**
 * Network Information API(只有 Chromium 系瀏覽器有)。
 * type(wifi / cellular)只有 Android Chrome 提供;
 * effectiveType 是「依測得頻寬估計的等級」,桌機用 Wi-Fi 也可能顯示 4g,不代表真的是 4G。
 */
function netApiInfo() {
  const c = typeof navigator !== 'undefined' ? navigator.connection : null;
  if (!c) return '';
  return [c.type && `type=${c.type}`, c.effectiveType && `eff=${c.effectiveType}`].filter(Boolean).join(' ');
}

const clean = (v, max = 80) =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, max);

/**
 * 每「一次連線嘗試」(一條 RTCPeerConnection)建立一個 SessionRecorder:
 *   開始嘗試 ──setup_ms──▶ DataChannel open ──duration_ms──▶ 結束
 * 第一次嘗試從「房主同意加入」開始計時(與第一階段相同);之後的重試 / 重連從重建連線開始計時,
 * 重連另外記錄 outage_ms:從偵測到斷線到重新打通,使用者實際感受到的中斷時間。
 * 連線建立後(拿到第一筆 getStats)寫入一筆 event=connection 的紀錄,
 * 之後每 10 秒與結束時更新 RTT 平均、位元組數、斷線次數等欄位。
 */
export class SessionRecorder {
  constructor({
    sessionId,
    role,
    settings,
    localDevice,
    peerDevice,
    turnConfigured,
    memberId = '',
    peerId = '',
    roomSize = 2,
    attempt = 1,
    isReconnect = false,
    trigger = 'initial',
    privacy = false,
    tStart = null,
  }) {
    this.base = {
      session_id: sessionId,
      role,
      scenario: settings.scenario,
      local_network: settings.network,
      remote_network: '',
      local_device: localDevice,
      remote_device: clean(peerDevice),
      turn_configured: turnConfigured ? 1 : 0,
      browser_net_api: netApiInfo(),
      member_id: String(memberId).slice(0, 8),
      peer_id: String(peerId).slice(0, 8),
      room_size: roomSize,
      attempt,
      is_reconnect: isReconnect ? 1 : 0,
      reconnect_trigger: attempt > 1 ? trigger : '',
      privacy_mode: privacy ? 1 : 0,
      remote_privacy: '',
      e2e: '',
    };
    this.peer = null;
    this.tPaired = tStart ?? performance.now();
    this.outageMs = null;
    this.tOpen = null;
    this.setupMs = null;
    this.connId = null;
    this.initialPath = null;
    this.path = null;
    this.iceRtts = [];
    this.appRtts = [];
    this.disconnects = 0;
    this.pathChanges = 0;
    this.sasResult = 'unchecked';
    this.sasScope = '';
    this.ticks = 0;
    this.done = false;
  }

  attachPeer(peer) {
    this.peer = peer;
  }

  updateSettings(settings) {
    this.base.scenario = settings.scenario;
    this.base.local_network = settings.network;
    if (this.connId) updateRecord(this.connId, { scenario: settings.scenario, local_network: settings.network });
  }

  setRemoteHello(hello) {
    this.base.remote_network = clean(hello.network, 40);
    if (hello.device) this.base.remote_device = clean(hello.device);
    this.base.remote_privacy = hello.privacy === true ? 1 : 0;
    if (this.connId) {
      updateRecord(this.connId, {
        remote_network: this.base.remote_network,
        remote_device: this.base.remote_device,
        remote_privacy: this.base.remote_privacy,
      });
    }
  }

  setE2E(on) {
    this.base.e2e = on ? 1 : 0;
    if (this.connId) updateRecord(this.connId, { e2e: this.base.e2e });
  }

  /** downSince:重連時,偵測到斷線的時間點(performance.now()) */
  markOpen(downSince = null) {
    this.tOpen = performance.now();
    this.setupMs = this.tOpen - this.tPaired;
    this.outageMs = downSince != null ? this.tOpen - downSince : null;
  }

  noteStats(info) {
    const p = this.path;
    if (p && (p.isRelay !== info.isRelay || p.localType !== info.localType || p.remoteType !== info.remoteType)) {
      this.pathChanges++;
    }
    this.path = info;
    if (Number.isFinite(info.rttMs)) this.iceRtts.push(info.rttMs);
    if (this.tOpen != null && !this.connId && !this.done) this._createConnectionRecord();
    else if (this.connId && ++this.ticks % 5 === 0) this._flush();
  }

  noteAppRtt(ms) {
    if (Number.isFinite(ms)) this.appRtts.push(ms);
  }

  noteDisconnect() {
    this.disconnects++;
  }

  /** scope:'room'(房間驗證碼)/ 'pair'(一對裝置的驗證碼)/ ''(還沒核對) */
  setSasResult(result, scope = this.sasScope) {
    this.sasResult = result;
    this.sasScope = scope || '';
    if (this.connId) updateRecord(this.connId, { sas_result: result, sas_scope: this.sasScope });
  }

  /** 給文字 / 檔案紀錄用:目前這條連線的路徑欄位 */
  pathFields(info = this.path) {
    if (!info) return {};
    return {
      connection_type: info.isRelay ? 'relay' : 'direct',
      local_candidate: info.localType,
      remote_candidate: info.remoteType,
      transport_protocol: info.protocol,
      relay_protocol: info.relayProtocol,
    };
  }

  candidatesSummary() {
    const c = this.peer?.candidateCounts;
    return c ? Object.entries(c).map(([k, v]) => `${k}:${v}`).join(' ') : '';
  }

  _createConnectionRecord() {
    this.initialPath = this.path;
    this.connId = addRecord({
      ...this.base,
      event: 'connection',
      ...this.pathFields(this.initialPath),
      candidates_gathered: this.candidatesSummary(),
      setup_ms: this.setupMs,
      outage_ms: this.outageMs,
      ice_rtt_ms: avg(this.iceRtts),
      success: 1,
      sas_result: this.sasResult,
      sas_scope: this.sasScope,
    });
  }

  _flush(extra = {}) {
    if (!this.connId) return;
    const p = this.path || {};
    const sent = num(p.bytesSent);
    const received = num(p.bytesReceived);
    const relayBytes = p.isRelay && sent != null && received != null ? sent + received : 0;
    updateRecord(this.connId, {
      remote_network: this.base.remote_network,
      remote_device: this.base.remote_device,
      candidates_gathered: this.candidatesSummary(),
      ice_rtt_ms: avg(this.iceRtts),
      app_rtt_ms: avg(this.appRtts),
      duration_ms: this.tOpen != null ? performance.now() - this.tOpen : null,
      disconnect_count: this.disconnects,
      path_changes: this.pathChanges,
      sas_result: this.sasResult,
      sas_scope: this.sasScope,
      bytes_sent: sent,
      bytes_received: received,
      relay_bytes: relayBytes,
      ...extra,
    });
  }

  /** 連線結束(已建立過連線) */
  finish(reason) {
    if (this.done) return;
    if (this.tOpen == null) return this.fail(reason);
    if (!this.connId) this._createConnectionRecord();
    this.done = true;
    this._flush({ end_reason: reason });
  }

  /** 連線沒有建立成功 */
  fail(reason) {
    if (this.done) return;
    this.done = true;
    addRecord({
      ...this.base,
      event: 'connection',
      ...this.pathFields(),
      candidates_gathered: this.candidatesSummary(),
      setup_ms: performance.now() - this.tPaired,
      success: 0,
      failure_reason: reason,
      end_reason: reason,
      disconnect_count: this.disconnects,
    });
  }

  /**
   * 文字訊息。送出的訊息在對方回 ack 時記錄,duration_ms = 第一次送出到收到 ack;
   * 中途斷線、重連後才送達的訊息,retries > 0,duration_ms 會包含中斷的時間。
   */
  logText({ direction, bytes, latencyMs = null, success, failureReason = '', retries = 0 }) {
    const { attempt, is_reconnect, reconnect_trigger, ...base } = this.base;
    addRecord({
      ...base,
      event: 'text',
      direction,
      ...this.pathFields(),
      payload_bytes: bytes,
      duration_ms: latencyMs,
      app_rtt_ms: this.appRtts.length ? this.appRtts[this.appRtts.length - 1] : null,
      success: success ? 1 : 0,
      failure_reason: failureReason,
      retries: direction === 'send' ? retries : null,
    });
  }

  /**
   * 檔案。傳送端在對方回報收齊(file-done)時記錄,接收端在收齊最後一個區塊時記錄。
   *   duration_ms:第一個區塊送出(收到)→ 完成;中途斷線的話包含中斷時間
   *   outage_ms:  傳輸期間斷線的總時間(扣掉它就是實際在傳的時間)
   *   wait_ms:    詢問 → 對方按下接受
   *   retries:    斷線後接續的次數
   *   max_stall_ms:傳輸中最長多久沒有任何進度(不含斷線暫停;重連後到第一個區塊的等待會算進來)
   *   avg_speed_mbps = payload_bytes × 8 / duration_ms / 1000
   */
  logFile({
    direction,
    bytes,
    durationMs = null,
    waitMs = null,
    outageMs = null,
    success,
    failureReason = '',
    retries = 0,
    chunkBytes = null,
    maxStallMs = null,
  }) {
    const { attempt, is_reconnect, reconnect_trigger, ...base } = this.base;
    const speed = success && bytes > 0 && durationMs > 0 ? (bytes * 8) / durationMs / 1000 : null;
    addRecord({
      ...base,
      event: 'file',
      direction,
      ...this.pathFields(),
      payload_bytes: bytes,
      duration_ms: durationMs,
      avg_speed_mbps: speed,
      ice_rtt_ms: this.iceRtts.length ? this.iceRtts[this.iceRtts.length - 1] : null,
      app_rtt_ms: this.appRtts.length ? this.appRtts[this.appRtts.length - 1] : null,
      outage_ms: outageMs,
      wait_ms: waitMs,
      chunk_bytes: chunkBytes,
      max_stall_ms: maxStallMs,
      success: success ? 1 : 0,
      failure_reason: failureReason,
      retries,
    });
  }
}
