import { Signaling } from './signaling.js';
import { Link } from './link.js';
import { createIdentity, e2eSupported } from './e2e.js';
import { ABORT_REASONS, listRecords, clearRecords, downloadCSV, isFileAbort, summarize } from './metrics.js';
import { MAX_FILE_BYTES, PREVIEW_TYPES, isFinal, safeMime, transferStats } from './transfer.js';
import { NETWORK_OPTIONS, SCENARIO_OPTIONS, getSettings, saveSettings, labelOf } from './settings.js';
import { computeRoomSas } from './sas.js';
import {
  $,
  CODE_LENGTH,
  appendLinkified,
  cleanName,
  copyText,
  describeDevice,
  fmtMs,
  formatBytes,
  formatClock,
  formatCode,
  isInAppBrowser,
  normalizeCode,
  randomId,
  singleUrl,
  toast,
  utf8Length,
} from './util.js';

const MAX_TEXT_BYTES = 60 * 1024; // DataChannel 單則訊息跨瀏覽器安全上限約 64 KB
const RESUME_KEY = 'suichuan.resume.v1'; // sessionStorage:重新整理網頁後回到原本的房間
const NAME_KEY = 'suichuan.name.v1'; // localStorage:使用者的名字,下次開啟不用再輸入
const SIG_RETRY_MS = [300, 1000, 2000, 4000, 8000, 10000];
const DEFAULT_TITLE = '隨傳 · 跨裝置網頁傳輸';

const S = {
  config: { codeTtlSec: 300, lanUrls: [], publicUrl: null, turnConfigured: false, maxMembers: 6 },
  sig: null,
  sigRetry: 0,
  sigTimer: null,
  view: 'home', // 目前的主要畫面(不含實驗紀錄)
  pending: false, // 已送出加入要求,等待房主同意
  resuming: false, // 重新整理網頁後,正在回到房間
  room: null,
  joinQueue: [], // 房主收到、還沒處理的加入要求
  countdownTimer: null,
  identity: null, // 應用層加密金鑰(e2e.js)
  certificate: null, // 共用的 DTLS 憑證
  cryptoReady: Promise.resolve(),
  localDevice: describeDevice(),
  localName: loadName(),
  msgs: new Map(), // 我送出的訊息 id → { el, recips: Map(memberId → { state, latencyMs, retries }) }
  peerRows: new Map(), // memberId → <li>
  fileViews: new Map(), // `${memberId}/${傳輸 id}` → { card, row, link, t }
  objectUrls: new Set(), // 收到的檔案與預覽圖的 blob: 網址,離開房間時釋放
};

// ===========================================================================
// 畫面切換
// ===========================================================================

const VIEWS = ['home', 'host', 'wait', 'session', 'log'];

function showView(name) {
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  if (name !== 'log') S.view = name;
  document.body.dataset.view = name;
  window.scrollTo(0, 0);
}

function goHome() {
  stopCountdown();
  closeDialogs();
  S.joinQueue = [];
  showView('home');
}

function closeDialogs() {
  for (const id of ['dlg-join', 'dlg-invite']) if ($(id).open) $(id).close();
  document.title = DEFAULT_TITLE;
}

function showWait(title, parts) {
  $('wait-title').textContent = title;
  $('wait-text').replaceChildren(...parts);
  showView('wait');
}

function strong(text) {
  const el = document.createElement('strong');
  el.textContent = text;
  return el;
}

// ===========================================================================
// 使用者的名字
// ===========================================================================

function loadName() {
  try {
    return cleanName(localStorage.getItem(NAME_KEY));
  } catch {
    return '';
  }
}

function setLocalName(raw) {
  S.localName = cleanName(raw);
  try {
    if (S.localName) localStorage.setItem(NAME_KEY, S.localName);
    else localStorage.removeItem(NAME_KEY);
  } catch {
    // 無法寫入就算了,只是下次要重新輸入
  }
}

function setNameError(text) {
  $('name-error').textContent = text;
  $('name-error').hidden = !text;
  $('input-name').toggleAttribute('aria-invalid', Boolean(text));
}

/** 建立 / 加入房間前一定要有名字 */
function requireName(hint = '請先輸入你的名字') {
  setLocalName($('input-name').value);
  if (S.localName) return true;
  setNameError(hint);
  $('input-name').focus();
  $('input-name').scrollIntoView({ block: 'center', behavior: 'smooth' });
  return false;
}

/** 伺服器給的成員資料怎麼稱呼(還沒建立連線時用;連上後用 link.label) */
function memberLabel(member) {
  return cleanName(member?.name) || member?.device || '一台裝置';
}

function peerLabel(id) {
  const room = S.room;
  return room?.links.get(id)?.label ?? memberLabel(room?.members.get(id));
}

// ===========================================================================
// 加密材料:整個網頁共用一張 DTLS 憑證與一組 ECDH 金鑰
// ===========================================================================

async function makeCertificate() {
  try {
    return await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
  } catch {
    return null; // 不支援就讓瀏覽器每條連線自己產生(重連後驗證碼會改變)
  }
}

async function prepareCrypto() {
  if (typeof RTCPeerConnection === 'undefined') return;
  [S.identity, S.certificate] = await Promise.all([createIdentity(), makeCertificate()]);
}

// ===========================================================================
// 信令連線(斷線會自動重連,並用 token 回到原本的房間)
// ===========================================================================

function wsUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
}

async function connectSignaling() {
  const sig = new Signaling(wsUrl());
  sig
    .on('joined', onJoined)
    .on('resumed', onResumed)
    .on('resume-failed', onResumeFailed)
    .on('room-created', onRoomCode)
    .on('code-expired', onCodeExpired)
    .on('join-request', onJoinRequest)
    .on('join-cancelled', onJoinCancelled)
    .on('join-pending', onJoinPending)
    .on('join-error', onJoinError)
    .on('join-rejected', onJoinRejected)
    .on('member-joined', ({ member }) => onMemberJoined(member))
    .on('member-left', ({ memberId, reason }) => removeMember(memberId, reason === 'timeout' ? 'peer_timeout' : 'peer_left'))
    .on('member-offline', ({ memberId }) => onMemberOffline(memberId))
    .on('member-online', ({ member }) => applyMemberState({ ...member, online: true }))
    .on('host-changed', onHostChanged)
    .on('signal', ({ from, data }) => S.room?.links.get(from)?.handleSignal(data))
    .on('error', onServerError)
    .on('close', () => onSignalingClosed(sig));
  S.sig = sig;
  try {
    await sig.connect();
  } catch (err) {
    if (S.sig === sig) S.sig = null;
    throw err;
  }
  return sig;
}

async function ensureSignaling() {
  if (S.sig?.isOpen) return S.sig;
  S.sig?.close();
  return connectSignaling();
}

function onSignalingClosed(sig) {
  if (sig !== S.sig) return;
  S.sig = null;
  if (S.pending) {
    S.pending = false;
    showView('home');
    setJoinError('與伺服器的連線中斷了,請重新加入');
    return;
  }
  if (S.resuming) {
    S.resuming = false;
    clearResume();
    showView('home');
    toast('無法回到原本的房間(伺服器連線中斷)', 'error', 5000);
    return;
  }
  const room = S.room;
  if (room && !room.ended) {
    room.sigReady = false;
    scheduleSigReconnect();
    renderRoom();
    renderAllPeers();
  }
}

function scheduleSigReconnect() {
  if (S.sigTimer || !S.room || S.room.ended) return;
  const delay = SIG_RETRY_MS[Math.min(S.sigRetry, SIG_RETRY_MS.length - 1)];
  S.sigRetry++;
  S.sigTimer = setTimeout(reconnectSignaling, delay);
}

async function reconnectSignaling() {
  S.sigTimer = null;
  const room = S.room;
  if (!room || room.ended || S.sig) return;
  try {
    const sig = await connectSignaling();
    sig.send({
      type: 'resume',
      roomId: room.roomId,
      memberId: room.self.memberId,
      token: room.token,
      fresh: false,
      device: S.localDevice,
      name: S.localName,
    });
  } catch {
    // close 事件會排下一次重連
  }
}

/** 網路恢復、網頁回到前景:不要等退避時間,馬上試 */
function reconnectNow() {
  const room = S.room;
  if (!room || room.ended) return;
  if (S.sig) {
    S.sig.checkAlive();
    return;
  }
  clearTimeout(S.sigTimer);
  S.sigTimer = null;
  S.sigRetry = 0;
  reconnectSignaling();
}

function onServerError({ reason, retryAfterSec }) {
  const text = {
    rate_limited: `操作太頻繁,請 ${retryAfterSec ? `${Math.ceil(retryAfterSec / 60)} 分鐘` : '稍'}後再試`,
    room_full: '房間已滿,無法再邀請',
    not_host: '只有房主可以這樣做',
  }[reason];
  if (text) toast(text, 'error');
  else if (!['peer_offline', 'no_such_member', 'not_in_room'].includes(reason)) console.warn('server error:', reason);
}

// ---------- 重新整理網頁後回到房間 ----------

function saveResume(room) {
  try {
    sessionStorage.setItem(
      RESUME_KEY,
      JSON.stringify({ roomId: room.roomId, memberId: room.self.memberId, token: room.token }),
    );
  } catch {
    // 無法寫入就算了,只是重新整理後回不去
  }
}

function loadResume() {
  try {
    const v = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
    return v && typeof v.roomId === 'string' && typeof v.token === 'string' ? v : null;
  } catch {
    return null;
  }
}

function clearResume() {
  try {
    sessionStorage.removeItem(RESUME_KEY);
  } catch {
    // ignore
  }
}

async function resumeAfterReload(saved) {
  S.resuming = true;
  showWait('回到房間中…', ['網頁重新整理了,正在用原本的身分回到房間。']);
  try {
    const sig = await connectSignaling();
    sig.send({ type: 'resume', ...saved, fresh: true, device: S.localDevice, name: S.localName });
  } catch {
    if (!S.resuming) return;
    S.resuming = false;
    clearResume();
    showView('home');
    toast('無法連上伺服器,沒辦法回到原本的房間', 'error', 5000);
  }
}

// ===========================================================================
// 房間
// ===========================================================================

const isHost = () => Boolean(S.room) && S.room.hostId === S.room.self.memberId;

function makeLinkCtx(room) {
  return {
    self: () => room.self,
    sessionId: room.sessionId,
    iceServers: () => room.iceServers,
    turnConfigured: () => room.turnConfigured,
    privacy: () => getSettings().privacy && room.turnConfigured,
    certificate: S.certificate,
    identity: S.identity,
    sendSignal: (to, data) =>
      S.room === room && room.sigReady && S.sig?.isOpen ? S.sig.send({ type: 'signal', to, data }) : false,
    signalingUp: () => S.room === room && room.sigReady && Boolean(S.sig?.isOpen),
    settings: () => getSettings(),
    localDevice: S.localDevice,
    localName: S.localName,
    roomSasMode: () => sasModeOf(room) === 'room',
    roomSize: () => room.members.size + 1,
    role: () => (room.hostId === room.self.memberId ? 'host' : 'guest'),
  };
}

function setupRoom(m, token) {
  if (S.room && !S.room.ended) teardownRoom('replaced');
  const room = {
    roomId: m.roomId,
    sessionId: m.sessionId,
    token,
    self: { memberId: m.memberId, seq: m.seq, epoch: m.epoch },
    hostId: m.hostId,
    maxMembers: m.maxMembers ?? S.config.maxMembers,
    iceServers: m.iceServers ?? [],
    turnConfigured: Boolean(m.turnConfigured),
    members: new Map(),
    links: new Map(),
    code: null,
    codeExpiresAt: 0,
    everHadPeers: false,
    sigReady: true,
    ended: false,
    // 房間驗證碼(見 updateRoomSas)
    sas: null, // { mode, code, lines, state: none | unchecked | match, count, ids, transient, absent }
    sasVerified: null, // 使用者按過「大家都相同」的裝置資料(lines)
    sasInputs: '',
    sasSeq: 0,
  };
  room.ctx = makeLinkCtx(room);
  S.room = room;
  S.sigRetry = 0;
  resetSessionUI();
  saveResume(room);
  for (const member of m.members) upsertMember(member, { announce: false });
  if (getSettings().privacy && !room.turnConfigured) {
    toast('伺服器沒有設定 TURN,隱私模式無法使用,這次用一般模式連線', 'warn', 6000);
  }
  renderRoom();
}

/** 自己建立房間,或加入要求被同意 */
function onJoined(m) {
  S.pending = false;
  setupRoom(m, m.token);
  addSys(m.members.length > 1 ? '已加入房間' : '房間已建立,等待其他裝置加入');
  showRoomView();
}

/** 信令重新連上(fresh = false),或重新整理網頁後回到房間(fresh = true) */
function onResumed(m) {
  S.sigRetry = 0;
  if (!S.room || S.room.roomId !== m.roomId || S.room.ended) {
    S.resuming = false;
    setupRoom(m, loadResume()?.token);
    addSys('已回到房間(重新整理前的訊息不會保留)');
    showRoomView();
    return;
  }
  const room = S.room;
  room.sigReady = true;
  room.hostId = m.hostId;
  room.iceServers = m.iceServers ?? room.iceServers; // TURN 時效帳密順便更新
  room.turnConfigured = Boolean(m.turnConfigured);
  const present = new Set();
  for (const member of m.members) {
    if (member.memberId === room.self.memberId) continue;
    present.add(member.memberId);
    applyMemberState(member);
  }
  // 離線期間離開的成員
  for (const id of [...room.members.keys()]) if (!present.has(id)) removeMember(id, 'peer_left');
  for (const link of room.links.values()) link.onSignalingResumed();
  renderRoom();
  renderAllPeers();
}

function onResumeFailed({ reason }) {
  if (S.room && !S.room.ended) {
    endRoom(reason === 'replaced' ? 'replaced' : 'room_gone');
    return;
  }
  S.resuming = false;
  clearResume();
  showView('home');
  toast(
    reason === 'too_many_attempts' ? '嘗試次數過多,請稍後再試' : '原本的房間已經不存在了(離線太久,或伺服器重新啟動)',
    'warn',
    6000,
  );
}

function upsertMember(member, { announce = true } = {}) {
  const room = S.room;
  if (!room || member.memberId === room.self.memberId) return;
  if (room.members.has(member.memberId)) return applyMemberState(member);
  room.members.set(member.memberId, { ...member });
  room.everHadPeers = true;
  const link = new Link(room.ctx, member);
  bindLink(link);
  room.links.set(member.memberId, link);
  link.start();
  if (announce) addSys(`${memberLabel(member)} 加入了房間`);
  renderRoom();
  updateRoomSas();
}

function applyMemberState(member) {
  const room = S.room;
  if (!room) return;
  const info = room.members.get(member.memberId);
  const link = room.links.get(member.memberId);
  if (!info || !link) return upsertMember(member);
  info.device = member.device;
  info.name = member.name;
  link.setServerName(member.name);
  info.online = member.online !== false;
  if (member.epoch > info.epoch) {
    info.epoch = member.epoch;
    link.peerRestarted(member.epoch);
  }
  link.setOnline(info.online);
  renderPeer(link);
}

function onMemberJoined(member) {
  if (!S.room) return;
  upsertMember(member);
  if (S.view === 'host') showRoomView();
}

function onMemberOffline(memberId) {
  const info = S.room?.members.get(memberId);
  if (!info) return;
  info.online = false;
  S.room.links.get(memberId)?.setOnline(false);
}

function removeMember(id, reason) {
  const room = S.room;
  if (!room) return;
  const link = room.links.get(id);
  const name = peerLabel(id);
  link?.close(reason);
  room.links.delete(id);
  room.members.delete(id);
  S.peerRows.get(id)?.remove();
  S.peerRows.delete(id);
  addSys(reason === 'peer_timeout' ? `${name} 離線太久,已移出房間` : `${name} 離開了房間`);
  renderRoom();
  updateRoomSas();
}

function onHostChanged({ hostId }) {
  const room = S.room;
  if (!room) return;
  room.hostId = hostId;
  if (hostId === room.self.memberId) {
    addSys('原房主離開了,你現在是房主');
    toast('你現在是房主,可以邀請或同意其他裝置加入', 'info', 5000);
  } else {
    addSys(`房主改為 ${peerLabel(hostId)}`);
  }
  renderRoom();
  renderAllPeers();
}

function showRoomView() {
  const room = S.room;
  if (!room) return;
  if (isHost() && room.members.size === 0 && !room.everHadPeers) showView('host');
  else showView('session');
  renderRoom();
}

/** 自己按「離開房間」 */
function leaveRoom() {
  const room = S.room;
  if (room && !room.ended) {
    for (const link of room.links.values()) link.close('local_left', { sendBye: true });
    S.sig?.send({ type: 'leave' });
  }
  teardownRoom('local_left');
  goHome();
}

function teardownRoom(reason) {
  const room = S.room;
  if (!room) return;
  if (!room.ended) for (const link of room.links.values()) link.close(reason);
  room.ended = true;
  S.room = null;
  clearResume();
  clearTimeout(S.sigTimer);
  S.sigTimer = null;
  stopCountdown();
  S.msgs.clear();
  S.fileViews.clear();
  revokeObjectUrls();
}

const END_TEXT = {
  room_gone: '房間已不存在(離線太久,或伺服器重新啟動了)',
  replaced: '這個房間已經在另一個分頁開啟,這裡已停止連線',
  sas_mismatch: '你回報房間驗證碼不同,已中斷所有連線並離開房間。請重新建立房間、重新配對。',
};

/** 房間非自願地結束了(回不去) */
function endRoom(reason) {
  const room = S.room;
  if (!room || room.ended) return;
  room.ended = true;
  for (const link of room.links.values()) link.close(reason);
  clearResume();
  clearTimeout(S.sigTimer);
  S.sigTimer = null;
  stopCountdown();
  closeDialogs();
  showView('session');
  $('session-ended-text').textContent = END_TEXT[reason] ?? '房間已結束';
  $('session-ended-hint').hidden = true;
  $('session-ended').hidden = false;
  renderRoom();
  renderAllPeers();
}

function backHomeFromEnded() {
  teardownRoom('ended');
  goHome();
}

// ===========================================================================
// 房主:配對碼、QR Code、邀請、同意加入
// ===========================================================================

async function createRoom() {
  if (!requireName()) return;
  const btn = $('btn-create');
  btn.disabled = true;
  try {
    await S.cryptoReady;
    const sig = await ensureSignaling();
    sig.send({ type: 'create', device: S.localDevice, name: S.localName });
  } catch {
    toast('無法連上信令伺服器,請確認網路後再試', 'error');
  } finally {
    btn.disabled = false;
  }
}

function isLocalhostPage() {
  return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

/** 用 localhost 開的網頁,QR Code 不能放 localhost(手機打不開),改用對外網址或區域網路 IP。 */
function joinBaseUrl() {
  if (isLocalhostPage()) {
    if (S.config.publicUrl) return { base: S.config.publicUrl, note: null };
    const lan = S.config.lanUrls?.[0];
    if (lan) return { base: lan, note: `QR Code 使用區域網路位址 ${lan},手機要連同一個 Wi-Fi 才打得開。` };
  }
  return { base: location.origin, note: null };
}

function joinUrl(code) {
  return `${joinBaseUrl().base}/#join=${code}`;
}

function roomIsFull() {
  const room = S.room;
  return Boolean(room) && room.members.size + 1 >= room.maxMembers;
}

function onRoomCode({ code, ttlSec }) {
  const room = S.room;
  if (!room) return;
  room.code = code;
  room.codeExpiresAt = Date.now() + ttlSec * 1000;
  renderCode();
  startCountdown();
  if (S.view === 'wait' || S.view === 'home') showRoomView();
}

function onCodeExpired({ reason }) {
  const room = S.room;
  if (!room) return;
  room.code = null;
  stopCountdown();
  renderCode(reason === 'room_full' ? '房間已滿' : '配對碼已失效,請按「重新產生」');
}

function renderCode(statusText = null) {
  const room = S.room;
  const code = room?.code;
  const expired = !code || room.codeExpiresAt <= Date.now();
  const qr = code ? `/api/qr?text=${encodeURIComponent(joinUrl(code))}` : '';
  const { note } = joinBaseUrl();
  for (const p of ['host', 'inv']) {
    $(`${p}-code`).textContent = code ? formatCode(code) : '----';
    $(`${p}-code-box`).classList.toggle('expired', expired);
    $(`${p}-qr-wrap`).classList.toggle('expired', expired);
    const img = $(`${p}-qr`);
    if (qr && img.dataset.src !== qr) {
      img.src = qr;
      img.dataset.src = qr;
    }
    $(`${p}-lan-note`).hidden = !note;
    $(`${p}-lan-note`).textContent = note ?? '';
    if (statusText) $(`${p === 'host' ? 'host' : 'inv'}-countdown`).textContent = statusText;
  }
  const full = roomIsFull();
  $('inv-full').hidden = !full;
  $('btn-inv-refresh').disabled = full;
  $('btn-refresh-code').disabled = full;
  $('btn-inv-copy').disabled = expired;
  $('btn-copy-link').disabled = expired;
}

function startCountdown() {
  stopCountdown();
  const tick = () => {
    const room = S.room;
    if (!room?.code) return stopCountdown();
    const left = Math.max(0, Math.round((room.codeExpiresAt - Date.now()) / 1000));
    const text =
      left > 0
        ? `配對碼 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 後失效`
        : '配對碼已失效,請按「重新產生」';
    $('host-countdown').textContent = text;
    $('inv-countdown').textContent = text;
    if (left <= 0) {
      renderCode();
      stopCountdown();
    }
  };
  tick();
  S.countdownTimer = setInterval(tick, 1000);
}

function stopCountdown() {
  clearInterval(S.countdownTimer);
  S.countdownTimer = null;
}

function refreshCode() {
  if (!S.sig?.isOpen) return toast('與伺服器的連線中斷了,請稍後再試', 'error');
  S.sig.send({ type: 'refresh-code' });
}

function openInvite() {
  if (!isHost()) return;
  renderCode();
  if (S.room.code) startCountdown();
  else $('inv-countdown').textContent = roomIsFull() ? '房間已滿' : '配對碼已失效,請按「重新產生」';
  $('dlg-invite').showModal();
}

function onJoinRequest({ peerId, device, name }) {
  if (S.joinQueue.some((r) => r.peerId === peerId)) return;
  S.joinQueue.push({ peerId, device, name: cleanName(name) });
  if (!$('dlg-join').open) showNextJoinRequest();
  if (document.hidden) document.title = '(1) 有裝置要求加入 · 隨傳';
}

function showNextJoinRequest() {
  const req = S.joinQueue[0];
  if (!req) return;
  $('dlg-join-device').textContent = req.name || req.device;
  $('dlg-join-sub').textContent = req.name ? req.device : '';
  $('dlg-join-sub').hidden = !req.name;
  $('dlg-join').showModal();
  $('btn-approve').focus();
}

function closeJoinDialog() {
  if ($('dlg-join').open) $('dlg-join').close();
  document.title = DEFAULT_TITLE;
}

function answerJoin(approve) {
  const req = S.joinQueue.shift();
  closeJoinDialog();
  if (!req) return;
  S.sig?.send({ type: approve ? 'approve' : 'reject', peerId: req.peerId });
  showNextJoinRequest();
}

function onJoinCancelled({ peerId, reason }) {
  const idx = S.joinQueue.findIndex((r) => r.peerId === peerId);
  if (idx < 0) return;
  S.joinQueue.splice(idx, 1);
  if (idx === 0 && $('dlg-join').open) {
    closeJoinDialog();
    if (reason !== 'room_full') toast(reason === 'timeout' ? '加入要求已逾時' : '對方取消了加入要求');
    showNextJoinRequest();
  }
}

// ===========================================================================
// 加入者:輸入配對碼、等待同意
// ===========================================================================

function setJoinError(text) {
  $('join-error').textContent = text;
  $('join-error').hidden = !text;
}

async function joinRoom(raw) {
  const code = normalizeCode(raw);
  setJoinError('');
  if (S.room && !S.room.ended) {
    toast('你已經在房間裡了,請先離開房間', 'warn');
    return;
  }
  if (code.length !== CODE_LENGTH) {
    setJoinError(`配對碼是 ${CODE_LENGTH} 個英數字元`);
    return;
  }
  if (!requireName('請先輸入你的名字,再按「加入」')) return;
  $('btn-join').disabled = true;
  try {
    await S.cryptoReady;
    const sig = await ensureSignaling();
    sig.send({ type: 'join', code, device: S.localDevice, name: S.localName });
  } catch {
    setJoinError('無法連上信令伺服器,請稍後再試');
  } finally {
    $('btn-join').disabled = false;
  }
}

function onJoinPending({ hostDevice, hostName }) {
  S.pending = true;
  const host = cleanName(hostName) || hostDevice || '房主';
  showWait('等待對方同意', ['已把加入要求送給 ', strong(host), ',請在那台裝置上按「同意」。']);
}

function onJoinError({ reason, remainingAttempts, retryAfterSec }) {
  S.pending = false;
  const text =
    {
      invalid_or_expired: `配對碼錯誤或已失效${Number.isFinite(remainingAttempts) ? `(還能再試 ${remainingAttempts} 次)` : ''}`,
      too_many_attempts: `嘗試次數過多,請 ${Math.max(1, Math.ceil((retryAfterSec || 60) / 60))} 分鐘後再試`,
      room_busy: '這個房間同時有太多加入要求,請稍後再試',
      room_full: '這個房間已經滿了',
    }[reason] ?? '無法加入房間';
  showView('home');
  setJoinError(text);
}

function onJoinRejected({ reason }) {
  S.pending = false;
  const text =
    {
      host_rejected: '對方拒絕了連線要求',
      timeout: '對方太久沒有回應,要求已逾時',
      room_full: '房間已經滿了',
      room_closed: '對方已關閉房間',
    }[reason] ?? '無法加入房間';
  showView('home');
  setJoinError(text);
}

function cancelWait() {
  if (S.pending) {
    S.sig?.send({ type: 'cancel-join' });
    S.pending = false;
  }
  if (S.resuming) {
    S.resuming = false;
    clearResume();
    S.sig?.close();
  }
  showView('home');
}

// ===========================================================================
// 成員列表
// ===========================================================================

function bindLink(link) {
  link.on('status', () => {
    renderPeer(link);
    updateComposer();
    updateRoomSas();
  });
  link.on('peer-sas-mismatch', () => {
    const text = `${link.label} 回報驗證碼和他看到的不同,已中斷連線。房間裡可能有連線被攔截,建議所有人離開房間、重新配對。`;
    toast(text, 'error', 8000);
    addSys(text, 'error');
    const room = S.room;
    if (room) {
      room.sasVerified = null; // 之前的核對不再算數
      room.sasInputs = '';
    }
  });
  link.on('text', (m) => onIncomingText(link, m));
  link.on('delivery', (d) => onDelivery(link, d));
  link.on('notice', ({ kind, text }) => {
    toast(text, kind, 6000);
    addSys(text, kind);
  });
  link.files.on('incoming', (t) => onIncomingFile(link, t));
  link.files.on('update', (t) => renderTransfer(link, t));
  link.files.on('notice', ({ kind, text }) => {
    toast(text, kind, 6000);
    addSys(text, kind);
  });
  link.on('reconnected', ({ outageMs }) => {
    const t = outageMs < 1000 ? `${Math.round(outageMs)} ms` : `${(outageMs / 1000).toFixed(1)} 秒`;
    addSys(`與 ${link.label} 重新連線成功(中斷 ${t})`);
  });
}

function renderAllPeers() {
  for (const link of S.room?.links.values() ?? []) renderPeer(link);
}

function q(root, sel) {
  return root.querySelector(sel);
}

function buildPeerRow(link) {
  const li = $('tpl-peer').content.firstElementChild.cloneNode(true);
  li.dataset.id = link.id;
  q(li, '.sas-ok').addEventListener('click', () => link.confirmSas(true));
  q(li, '.sas-bad').addEventListener('click', () => {
    link.confirmSas(false);
    addSys(`你回報與 ${link.label} 的驗證碼不同,已中斷與這台的連線`, 'error');
  });
  q(li, '.peer-retry').addEventListener('click', () => link.retry());
  return li;
}

const CLOSE_TEXT = {
  sas_mismatch: '你回報驗證碼不同,已中斷與這台的連線(不會自動重連)',
  peer_sas_mismatch: '對方回報驗證碼不同,已中斷連線',
  e2e_failed: '加密金鑰交換失敗,已中斷連線',
  e2e_downgrade: '對方突然不使用加密,為了安全已中斷連線',
  room_gone: '',
  replaced: '',
};

function failureHint(link, v) {
  if (v.state === 'closed') return CLOSE_TEXT[v.closeReason] ?? '';
  if (v.state !== 'failed') return '';
  if (v.everOpened) return '自動重連一段時間仍沒有成功。可以按「重試」,或確認兩邊的網路。';
  let hint;
  if (v.privacy) hint = '隱私模式只能走 TURN 轉送,但沒有成功。請確認 TURN 伺服器的位址、帳密與防火牆設定。';
  else if (S.room?.turnConfigured) hint = '直連與 TURN 轉送都沒有成功。請確認 TURN 伺服器的位址、帳密與防火牆設定。';
  else {
    hint =
      'P2P 直連失敗,而伺服器沒有設定 TURN,所以無法改走轉送。常見原因:對稱型 NAT、或校園 / 行動網路擋住 UDP。設定 TURN 後就能連線。';
  }
  if (isInAppBrowser()) hint += ' 另外,你正在使用 App 內建瀏覽器,建議改用 Chrome 或 Safari 開啟。';
  return hint;
}

function renderPeer(link) {
  const room = S.room;
  if (!room || !room.links.has(link.id)) return;
  let li = S.peerRows.get(link.id);
  if (!li) {
    li = buildPeerRow(link);
    S.peerRows.set(link.id, li);
    $('peer-list').append(li);
  }
  const v = link.view();
  li.dataset.state = v.state;
  q(li, '.peer-name-text').textContent = link.label;
  q(li, '.tag-host').hidden = room.hostId !== link.id;
  const deviceEl = q(li, '.peer-device');
  deviceEl.textContent = link.name ? link.device : '';
  deviceEl.hidden = !link.name;

  const badge = q(li, '.badge');
  badge.dataset.kind = v.kind;
  q(li, '.badge-label').textContent = v.label;

  const detail = q(li, '.peer-detail');
  detail.textContent = v.detail;
  detail.hidden = !v.detail;

  const sec = [];
  if (v.ready && v.state === 'open') {
    if (v.e2e) sec.push('端對端加密(ECDH + AES-256-GCM)');
    else if (S.identity && !v.remoteE2e) sec.push('對方的網頁不支援應用層加密,只有 WebRTC 內建的 DTLS 加密');
    else sec.push('只有 WebRTC 內建的 DTLS 加密');
  }
  if (v.remotePrivacy) sec.push('對方使用隱私模式');
  if (v.pending) sec.push(`${v.pending} 則訊息等待送達`);
  if (v.files) sec.push(`${v.files} 個檔案傳輸中`);
  const secEl = q(li, '.peer-sec');
  secEl.textContent = sec.join(' · ');
  secEl.hidden = sec.length === 0;
  secEl.dataset.e2e = v.e2e && v.ready ? '1' : '0';

  const hint = failureHint(link, v);
  q(li, '.peer-hint').textContent = hint;
  q(li, '.peer-hint').hidden = !hint;

  // 每一對各自的驗證碼:只在無法使用房間驗證碼時(瀏覽器不能共用 DTLS 憑證)才顯示
  const sasBox = q(li, '.sas');
  sasBox.hidden = !v.sas || v.state === 'closed' || sasModeOf(room) === 'room';
  q(li, '.sas-code').textContent = v.sas ?? '--- ---';
  q(li, '.sas-state').hidden = v.sasVerified !== 'match';
  q(li, '.sas-ask').hidden = v.sasVerified === 'match';
  q(li, '.sas-help').textContent =
    `請確認「${link.label}」畫面上,「${S.localName || S.localDevice}」那一列也顯示同一組數字。` +
    `${v.sasCoversKeys ? '這組數字同時涵蓋 DTLS 憑證與端對端加密金鑰。' : ''}數字不同代表連線可能被攔截。`;

  q(li, '.peer-actions').hidden = v.state !== 'failed';
}

function renderRoom() {
  const room = S.room;
  if (!room) return;
  const n = room.members.size + 1;
  $('room-title').textContent = `房間 · ${n} 台裝置`;
  const me = S.localName || S.localDevice;
  $('room-sub').textContent = isHost() ? `你是房主(${me})` : `你:${me} · 房主:${peerLabel(room.hostId)}`;
  $('btn-invite').hidden = !isHost() || room.ended;
  $('btn-invite').disabled = roomIsFull();
  $('btn-leave').hidden = room.ended;
  $('peer-empty').hidden = room.members.size > 0;
  $('peer-empty').textContent = isHost()
    ? '房間裡目前只有你。按「邀請裝置」讓其他裝置加入。'
    : '房間裡目前只有你。';
  renderFlags();
  renderCode();
  updateComposer();
}

function renderFlags() {
  const room = S.room;
  const items = [];
  if (!room.ended && !(room.sigReady && S.sig?.isOpen)) {
    items.push(['warn', '與伺服器的連線中斷,正在自動重新連線…已建立的 P2P 連線不受影響。']);
  }
  const st = getSettings();
  if (st.privacy && room.turnConfigured) items.push(['ok', '隱私模式:所有連線只走 TURN 轉送,其他裝置看不到你的 IP。']);
  else if (st.privacy) items.push(['warn', '伺服器沒有設定 TURN,隱私模式無法啟用。']);
  if (!S.identity) {
    items.push([
      'warn',
      e2eSupported()
        ? '無法產生加密金鑰,應用層端對端加密沒有啟用(仍有 WebRTC 內建的 DTLS 加密)。'
        : '這個網址不是 HTTPS,瀏覽器不提供加密函式庫,應用層端對端加密無法使用(仍有 WebRTC 內建的 DTLS 加密)。',
    ]);
  }
  const ul = $('room-flags');
  ul.replaceChildren(
    ...items.map(([kind, text]) => {
      const li = document.createElement('li');
      li.dataset.kind = kind;
      li.textContent = text;
      return li;
    }),
  );
  ul.hidden = items.length === 0;
}

// ===========================================================================
// 房間驗證碼:整個房間一組數字,每個人只要核對一次
// ===========================================================================

/**
 * 'room':用房間驗證碼。前提是每台裝置整個網頁共用一張 DTLS 憑證(別人看到的「我的指紋」才一致)。
 * 'pair':有任何一台做不到(瀏覽器不支援 generateCertificate),退回每一對各自核對。
 */
function sasModeOf(room) {
  if (!room || !S.certificate) return 'pair';
  const ready = [...room.links.values()].filter((l) => !l.isClosed && l.ready && l.sas);
  if (!ready.every((l) => l.remoteHello?.cert)) return 'pair';
  if (new Set(ready.map((l) => l.sas.localFingerprint)).size > 1) return 'pair';
  return 'room';
}

/**
 * 重新計算房間驗證碼。涵蓋「自己 + 目前已連上、交換完 hello 的每一台」;
 * 還在連線中的裝置算完才請大家核對,離線或連線失敗的裝置不算在內(畫面上會註明)。
 * 使用者按過「大家都相同」的裝置資料記在 room.sasVerified:之後有裝置離開(數字涵蓋的範圍變小)
 * 仍算已核對;有新裝置加入、或有人重新整理網頁(憑證與金鑰換新)時要重新核對。
 */
function updateRoomSas() {
  const room = S.room;
  if (!room || room.ended) return renderRoomSas();
  const links = [...room.links.values()].filter((l) => !l.isClosed);
  const included = links.filter((l) => l.ready && l.sas);
  const transient = links.filter(
    (l) => !included.includes(l) && (['connecting', 'recovering'].includes(l.state) || (l.state === 'open' && !l.ready)),
  );
  const absent = links.filter((l) => !included.includes(l) && !transient.includes(l));
  const mode = sasModeOf(room);
  const entries =
    mode === 'room' && included.length
      ? [
          { fingerprint: included[0].sas.localFingerprint, key: S.identity?.publicB64 ?? null, name: S.localName },
          ...included.map((l) => ({
            fingerprint: l.sas.remoteFingerprint,
            key: l.remoteHello?.ek ?? null,
            name: l.remoteHello?.name ?? '',
          })),
        ]
      : [];
  const inputs = JSON.stringify([mode, entries, transient.map((l) => [l.id, l.label]), absent.map((l) => [l.id, l.label])]);
  if (inputs === room.sasInputs) return;
  room.sasInputs = inputs;
  const seq = ++room.sasSeq;

  (entries.length ? computeRoomSas(entries) : Promise.resolve(null)).then((result) => {
    if (S.room !== room || seq !== room.sasSeq) return; // 已經有更新的計算
    const prevState = room.sas?.state;
    const modeChanged = room.sas?.mode !== mode;
    const lines = result?.lines ?? [];
    const verified = room.sasVerified;
    let state = 'none';
    if (result) state = verified && lines.every((line) => verified.has(line)) ? 'match' : 'unchecked';
    room.sas = {
      mode,
      code: result?.code ?? null,
      lines,
      state,
      count: entries.length,
      ids: included.map((l) => l.id),
      transient: transient.map((l) => l.label),
      absent: absent.map((l) => l.label),
    };
    if (prevState === 'match' && state === 'unchecked') {
      const text = '房間驗證碼改變了(有新裝置加入,或有人重新整理了網頁),請大家重新核對';
      toast(text, 'warn', 6000);
      addSys(text, 'warn');
    }
    renderRoomSas();
    if (modeChanged) renderAllPeers(); // 每一對的驗證碼要顯示 / 隱藏
  });
}

function renderRoomSas() {
  const room = S.room;
  const st = room?.sas;
  const box = $('room-sas');
  const show = Boolean(room && !room.ended && st?.mode === 'room' && st.code);
  box.hidden = !show;
  if (!show) return;

  const matched = st.state === 'match';
  const waiting = st.transient.length > 0;
  $('room-sas-code').textContent = st.code;
  $('room-sas-state').hidden = !matched;
  $('room-sas-ask').hidden = matched || waiting;
  box.dataset.state = matched ? 'match' : waiting ? 'waiting' : 'ask';

  let help;
  if (waiting) {
    help = `還在等 ${st.transient.join('、')} 連線完成,完成後數字會改變,先不用核對。`;
  } else if (matched) {
    help = `${st.count} 台裝置已核對。有新裝置加入時數字會改變,需要再核對一次。`;
  } else {
    help =
      `房間裡每台裝置都會顯示一組數字,請和其他 ${st.count - 1} 台對照(例如一個人唸出來)。` +
      '全部相同就代表沒有任何連線被攔截;這組數字涵蓋每台裝置的 DTLS 憑證、加密金鑰與名字。';
  }
  if (st.absent.length) help += ` ${st.absent.join('、')} 目前沒有連上,不包含在這組數字裡。`;
  $('room-sas-help').textContent = help;
}

function confirmRoomSas() {
  const room = S.room;
  const st = room?.sas;
  if (!room || room.ended || st?.mode !== 'room' || !st.code) return;
  room.sasVerified = new Set([...(room.sasVerified ?? []), ...st.lines]);
  room.sas = { ...st, state: 'match' };
  for (const id of st.ids) room.links.get(id)?.confirmSas(true, 'room');
  addSys(`已確認房間驗證碼(${st.count} 台裝置)`);
  renderRoomSas();
}

function reportRoomSasMismatch() {
  const room = S.room;
  if (!room || room.ended) return;
  if (!confirm('驗證碼不同,代表房間裡可能有連線被攔截。\n要中斷所有連線並離開房間嗎?')) return;
  for (const link of room.links.values()) {
    if (link.isClosed) continue;
    if (link.sas) link.confirmSas(false, 'room');
    else link.block('sas_mismatch');
  }
  S.sig?.send({ type: 'leave' });
  endRoom('sas_mismatch');
}

function resetSessionUI() {
  $('room-sas').hidden = true;
  $('messages').replaceChildren();
  $('messages-empty').hidden = false;
  $('peer-list').replaceChildren();
  S.peerRows.clear();
  S.msgs.clear();
  S.fileViews.clear();
  revokeObjectUrls();
  $('session-ended').hidden = true;
  closeDialogs();
}

// ===========================================================================
// 訊息
// ===========================================================================

function updateComposer() {
  const room = S.room;
  const on = Boolean(room) && !room.ended && [...room.links.values()].some((l) => !l.isClosed);
  $('input-text').disabled = !on;
  $('btn-send').disabled = !on;
  $('btn-file').disabled = !on;
  let placeholder = '輸入文字或貼上網址…';
  if (!room || room.ended) placeholder = '已離線';
  else if (!on) placeholder = room.links.size ? '沒有可以連線的裝置' : '等待其他裝置加入…';
  $('input-text').placeholder = placeholder;
}

function sendText() {
  const room = S.room;
  const input = $('input-text');
  const text = input.value;
  if (!room || room.ended || !text.trim()) return;
  const targets = [...room.links.values()].filter((l) => !l.isClosed);
  if (!targets.length) {
    toast('房間裡沒有可以傳送的裝置', 'warn');
    return;
  }
  if (utf8Length(text) > MAX_TEXT_BYTES) {
    toast('文字太長(上限 60 KB),請分段傳送', 'error');
    return;
  }

  const id = randomId(8);
  const el = addMessage({ dir: 'out', body: text });
  S.msgs.set(id, { el, recips: new Map(targets.map((l) => [l.id, { state: 'pending' }])) });
  for (const link of targets) link.enqueue({ id, body: text, ts: Date.now() });
  renderMsgStatus(id);

  input.value = '';
  autosize(input);
  input.focus();
}

function onDelivery(link, d) {
  const m = S.msgs.get(d.id);
  const r = m?.recips.get(link.id);
  if (!r || r.state === 'acked' || r.state === 'failed') return;
  if (d.state === 'queued' || d.state === 'slow') r.delayed = true;
  r.state = d.state;
  if (d.latencyMs != null) r.latencyMs = d.latencyMs;
  if (d.retries) r.retries = d.retries;
  renderMsgStatus(d.id);
}

function renderMsgStatus(id) {
  const m = S.msgs.get(id);
  if (!m) return;
  const list = [...m.recips.values()];
  const total = list.length;
  const count = (...states) => list.filter((r) => states.includes(r.state)).length;
  const acked = count('acked');
  const failed = count('failed');
  const waiting = count('queued', 'slow');
  const resent = list.some((r) => r.retries > 0 || r.delayed) ? '(連線恢復後送達)' : '';
  let text;
  let kind = '';
  if (acked === total) {
    text = total === 1 ? `已送達 · ${Math.round(list[0].latencyMs)} ms${resent}` : `已送達全部 ${total} 台${resent}`;
    kind = 'ok';
  } else if (acked + failed === total) {
    text = acked ? `已送達 ${acked} 台,${failed} 台未送達` : '未送達';
    kind = 'error';
  } else if (waiting) {
    text = `${acked ? `已送達 ${acked}/${total} · ` : ''}等待連線恢復後自動送出`;
    kind = 'warn';
  } else {
    text = total > 1 && acked ? `已送達 ${acked}/${total}…` : '傳送中…';
  }
  const s = m.el.querySelector('.status');
  s.textContent = text;
  s.dataset.kind = kind;
  if (acked + failed === total) S.msgs.delete(id);
}

function onIncomingText(link, { body }) {
  addMessage({ dir: 'in', body, from: link.label });
  if (document.hidden) document.title = '(新訊息)隨傳';
}

function addMessage({ dir, body, from = '' }) {
  const li = document.createElement('li');
  li.className = `msg ${dir}`;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  appendLinkified(bubble, body);
  li.append(bubble);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = document.createElement('span');
  time.textContent = `${dir === 'out' ? '你' : from || '對方'} · ${formatClock()}`;
  meta.append(time);

  const status = document.createElement('span');
  status.className = 'status';
  meta.append(status);

  const url = singleUrl(body);
  if (url) {
    const open = document.createElement('a');
    open.className = 'link-btn';
    open.href = url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = '開啟連結';
    meta.append(open);
  }

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'link-btn';
  copy.textContent = '複製';
  copy.addEventListener('click', async () => {
    toast((await copyText(body)) ? '已複製' : '無法複製,請手動選取', 'info', 1500);
  });
  meta.append(copy);

  li.append(meta);
  appendToMessages(li);
  return li;
}

/** 系統訊息(加入、離開、重連成功、安全警告) */
function addSys(text, kind = '') {
  const li = document.createElement('li');
  li.className = 'sys';
  if (kind) li.dataset.kind = kind;
  li.textContent = `${formatClock()} · ${text}`;
  appendToMessages(li);
}

function appendToMessages(li) {
  $('messages').append(li);
  $('messages-empty').hidden = true;
  if (S.view === 'session') li.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

// ===========================================================================
// 檔案
// ===========================================================================

const PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

const FILE_FAIL_TEXT = {
  read_error: '讀取檔案失敗(檔案可能被移動或修改過)',
  send_error: '傳送時發生錯誤',
  too_large: '檔案超過 2 GB',
  busy: '對方同時有太多檔案等待接收',
  bad_chunk: '收到的資料長度不符',
  decrypt_failed: '解密失敗,資料可能被竄改',
  plaintext_rejected: '對方送來未加密的資料',
  unexpected_encryption: '兩邊的加密設定不一致',
  sender_reloaded: '對方重新整理了網頁',
  no_resume: '連線恢復後對方沒有接續傳送',
};

const fileKey = (link, t) => `${link.id}/${t.id}`;

function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  S.objectUrls.add(url);
  return url;
}

function revokeObjectUrls() {
  for (const url of S.objectUrls) URL.revokeObjectURL(url);
  S.objectUrls.clear();
}

function fileExt(name) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name);
  return m ? m[1].toUpperCase() : 'FILE';
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)} 秒`;
  return `${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`;
}

const fmtSpeed = (bps) => (Number.isFinite(bps) && bps > 0 ? `${formatBytes(bps)}/s` : '—');

function fileFailText(reason) {
  if (!reason) return '';
  if (reason.startsWith('link_closed:')) return '與這台裝置的連線已結束';
  return FILE_FAIL_TEXT[reason] ?? reason;
}

function buildFileCard({ dir, name, size, mime, from = '' }) {
  const li = $('tpl-file').content.firstElementChild.cloneNode(true);
  li.classList.add(dir);
  q(li, '.file-ext').textContent = fileExt(name);
  q(li, '.file-name').textContent = name;
  q(li, '.file-size').textContent = [formatBytes(size), mime].filter(Boolean).join(' · ');
  q(li, '.file-from').textContent = `${dir === 'out' ? '你' : from || '對方'} · ${formatClock()}`;
  return li;
}

function buildTransferRow() {
  return $('tpl-ft-row').content.firstElementChild.cloneNode(true);
}

/** 圖片直接顯示預覽(只限常見點陣圖格式,SVG 不預覽) */
function setPreview(card, blob, mime, name) {
  if (!PREVIEW_TYPES.has(mime) || blob.size > PREVIEW_MAX_BYTES) return;
  const img = q(card, '.file-preview');
  img.onerror = () => {
    img.hidden = true;
  };
  img.src = objectUrl(new Blob([blob], { type: mime }));
  img.alt = name;
  img.hidden = false;
}

/** 送出檔案給房間裡每一台還連著的裝置(每一台會各自詢問要不要接收) */
function sendFiles(list) {
  const room = S.room;
  if (!room || room.ended) return;
  const files = [...(list ?? [])];
  if (!files.length) return;
  const targets = [...room.links.values()].filter((l) => !l.isClosed);
  if (!targets.length) {
    toast('房間裡沒有可以傳送的裝置', 'warn');
    return;
  }
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      toast(`「${file.name}」超過 2 GB,無法傳送`, 'error', 5000);
      continue;
    }
    const mime = safeMime(file.type);
    const card = buildFileCard({ dir: 'out', name: file.name || 'file', size: file.size, mime });
    setPreview(card, file, mime, file.name);
    const rows = q(card, '.ft-rows');
    for (const link of targets) {
      const row = buildTransferRow();
      q(row, '.ft-peer').textContent = `給 ${link.label}`;
      rows.append(row);
      const t = link.files.offer(file);
      S.fileViews.set(fileKey(link, t), { card, row, link, t });
      q(row, '.ft-cancel').addEventListener('click', () => link.files.cancel(t.id));
      renderTransfer(link, t);
    }
    appendToMessages(card);
  }
}

function onIncomingFile(link, t) {
  const card = buildFileCard({ dir: 'in', name: t.name, size: t.size, mime: t.mime, from: link.label });
  const row = buildTransferRow();
  q(row, '.ft-peer').hidden = true;
  q(card, '.ft-rows').append(row);
  q(card, '.file-accept').addEventListener('click', () => link.files.accept(t.id));
  q(card, '.file-reject').addEventListener('click', () => link.files.reject(t.id));
  q(row, '.ft-cancel').addEventListener('click', () => link.files.cancel(t.id));
  S.fileViews.set(fileKey(link, t), { card, row, link, t });
  appendToMessages(card);
  renderTransfer(link, t);
  toast(`${link.label} 想傳送「${t.name}」(${formatBytes(t.size)}),請在訊息區接受或拒絕`, 'info', 5000);
  if (document.hidden) document.title = '(新檔案)隨傳';
}

function renderTransfer(link, t) {
  const v = S.fileViews.get(fileKey(link, t));
  if (!v) return;
  const { card, row } = v;
  const out = t.dir === 'out';
  const pct = t.size > 0 ? Math.min(100, (t.progressBytes / t.size) * 100) : t.state === 'done' ? 100 : 0;
  const amount = `${formatBytes(t.progressBytes)} / ${formatBytes(t.size)}`;
  let state = '';
  let kind = '';
  let stats = '';
  switch (t.state) {
    case 'offered':
      state = out ? '等待對方接受…' : '要接收這個檔案嗎?';
      break;
    case 'sending':
    case 'receiving': {
      state = `${out ? '傳送中' : '接收中'} ${Math.floor(pct)}%`;
      const eta = t.speed > 0 ? ((t.size - t.progressBytes) / t.speed) * 1000 : null;
      stats = [amount, t.speed > 0 ? fmtSpeed(t.speed) : '', eta != null ? `剩 ${fmtDuration(eta)}` : '']
        .filter(Boolean)
        .join(' · ');
      break;
    }
    case 'finishing':
      state = '等待對方確認收齊…';
      stats = amount;
      break;
    case 'paused':
      state = t.accepted ? '連線中斷,恢復後從中斷處接續' : '等待連線恢復…';
      kind = 'warn';
      stats = t.progressBytes ? amount : '';
      break;
    case 'done': {
      const { durationMs, avgBps } = transferStats(t);
      state = out ? '已送達' : '已接收';
      kind = 'ok';
      stats = [
        t.size && durationMs >= 100 ? `平均 ${fmtSpeed(avgBps)}` : '', // 太小的檔案,速度沒有意義
        `耗時 ${fmtDuration(durationMs)}`,
        t.resumes ? `中途斷線 ${t.resumes} 次,已自動接續` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      break;
    }
    case 'rejected':
      if (!out) state = '已拒絕';
      else state = t.failReason === 'rejected' ? '對方拒絕接收' : `對方無法接收(${fileFailText(t.failReason)})`;
      kind = out ? 'error' : '';
      break;
    case 'cancelled':
      if (t.cancelledBy === 'local') state = '已取消';
      else state = t.failReason === 'sender_reloaded' ? '對方重新整理了網頁,已取消' : '對方已取消';
      break;
    default:
      state = `${out ? '傳送' : '接收'}失敗`;
      kind = 'error';
      stats = fileFailText(t.failReason);
  }
  const stEl = q(row, '.ft-state');
  stEl.textContent = state;
  stEl.dataset.kind = kind;
  q(row, '.ft-stats').textContent = stats;
  const bar = q(row, '.ft-progress');
  bar.value = pct;
  const showBar = ['sending', 'receiving', 'finishing'].includes(t.state) || (t.state === 'paused' && t.accepted);
  bar.hidden = !showBar;
  q(row, '.ft-cancel').hidden = isFinal(t) || (!out && t.state === 'offered');

  if (!out) {
    q(card, '.file-ask').hidden = t.state !== 'offered';
    if (t.state === 'done' && t.blob && !v.saved) {
      v.saved = true;
      const save = q(card, '.file-save');
      save.href = objectUrl(t.blob);
      save.download = t.name;
      save.hidden = false;
      setPreview(card, t.blob, t.mime, t.name);
    }
  }
}

function bindFileDrop() {
  const overlay = $('drop-overlay');
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  const canDrop = () => document.body.dataset.view === 'session' && !$('btn-file').disabled;
  const hide = () => {
    depth = 0;
    overlay.hidden = true;
  };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !canDrop()) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // 不讓瀏覽器直接開啟拖進來的檔案
    e.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    hide();
    if (!canDrop()) return;
    const files = [];
    let dirs = 0;
    for (const item of e.dataTransfer.items ?? []) {
      if (item.kind !== 'file') continue;
      if (item.webkitGetAsEntry?.()?.isDirectory) {
        dirs++;
        continue;
      }
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    if (!e.dataTransfer.items) files.push(...e.dataTransfer.files);
    if (dirs) toast('不支援傳送資料夾,請先壓縮成 zip 再傳', 'warn', 4000);
    sendFiles(files);
  });
  window.addEventListener('blur', hide);
}

// ===========================================================================
// 連線與實驗設定、紀錄
// ===========================================================================

function renderSettings() {
  const st = getSettings();
  const turn = S.config.turnConfigured;
  for (const box of document.querySelectorAll('[data-settings]')) {
    box.replaceChildren(
      buildSelect('我的網路', 'network', NETWORK_OPTIONS, st.network),
      buildSelect('測試情境', 'scenario', SCENARIO_OPTIONS, st.scenario),
      buildCheckbox(
        '隱私模式(強制經 TURN 轉送,不對其他裝置透露 IP)',
        'privacy',
        st.privacy,
        !turn && !st.privacy,
        turn
          ? '所有連線都經過 TURN 伺服器轉送,其他裝置只看得到 TURN 伺服器的位址;延遲會稍微變高。也可以用來做「強制轉送」的對照實驗。'
          : '這台伺服器沒有設定 TURN,無法使用隱私模式。',
      ),
    );
  }
  updateSettingsSummary();
}

function buildSelect(labelText, key, options, value) {
  const label = document.createElement('label');
  label.className = 'field';
  const span = document.createElement('span');
  span.textContent = labelText;
  const select = document.createElement('select');
  select.dataset.key = key;
  for (const [v, text] of options) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = text;
    opt.selected = v === value;
    select.append(opt);
  }
  select.addEventListener('change', () => onSettingChange(key, select.value));
  label.append(span, select);
  return label;
}

function buildCheckbox(labelText, key, checked, disabled, hint) {
  const label = document.createElement('label');
  label.className = 'field check';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.dataset.key = key;
  input.checked = checked;
  input.disabled = disabled;
  const span = document.createElement('span');
  span.textContent = labelText;
  const small = document.createElement('small');
  small.textContent = hint;
  input.addEventListener('change', () => onSettingChange(key, input.checked));
  label.append(input, span, small);
  return label;
}

function onSettingChange(key, value) {
  const st = { ...getSettings(), [key]: value };
  saveSettings(st);
  for (const el of document.querySelectorAll(`[data-key="${key}"]`)) {
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else el.value = value;
  }
  updateSettingsSummary();
  const room = S.room;
  if (!room || room.ended) return;
  if (key === 'privacy') {
    if (room.turnConfigured && room.links.size) {
      toast(value ? '已開啟隱私模式,正在改走 TURN 轉送重新連線…' : '已關閉隱私模式,正在重新連線…', 'info', 4000);
      for (const link of room.links.values()) link.rebuild('privacy_change');
    }
    renderRoom();
  } else {
    for (const link of room.links.values()) {
      link.recorder?.updateSettings(st);
      link.resendHello();
    }
  }
}

function updateSettingsSummary() {
  const st = getSettings();
  const parts = [];
  if (st.network) parts.push(labelOf(NETWORK_OPTIONS, st.network));
  if (st.scenario) parts.push(st.scenario.split('-')[0]);
  if (st.privacy) parts.push('隱私模式');
  $('settings-summary').textContent = parts.length ? parts.join(' · ') : '尚未設定網路類型';
}

function openLog() {
  renderLog();
  showView('log');
}

function closeLog() {
  showView(S.view);
}

function statTile(label, value) {
  const div = document.createElement('div');
  div.className = 'stat';
  const v = document.createElement('div');
  v.className = value === '—' ? 'stat-value is-missing' : 'stat-value';
  v.textContent = value;
  const l = document.createElement('div');
  l.className = 'stat-label';
  l.textContent = label;
  div.append(v, l);
  return div;
}

function eventLabel(r) {
  if (r.event === 'connection') {
    if ((r.attempt ?? 1) <= 1) return '連線';
    return r.is_reconnect === 1 ? `重連 #${r.attempt}` : `重試 #${r.attempt}`;
  }
  const dir = r.direction === 'send' ? '送出' : r.direction === 'receive' ? '收到' : '';
  const name = { text: '文字', file: '檔案' }[r.event] ?? r.event;
  return `${name}${dir ? ` · ${dir}` : ''}`;
}

function renderLog() {
  const records = listRecords();
  const sum = summarize(records);
  $('log-summary').replaceChildren(
    statTile('首次連線 成功 / 失敗', `${sum.succeeded} / ${sum.failed}`),
    statTile('直連 / 轉送', `${sum.direct} / ${sum.relay}`),
    statTile('平均建立時間', fmtMs(sum.avgSetupMs)),
    statTile('平均 RTT(ICE)', fmtMs(sum.avgIceRttMs)),
    statTile('自動重連 成功 / 次數', `${sum.reconnectOk} / ${sum.reconnects}`),
    statTile('重連平均中斷時間', fmtMs(sum.avgOutageMs)),
    statTile('檔案 成功 / 失敗', `${sum.filesOk} / ${sum.filesFailed}`),
    statTile('檔案平均速度', sum.fileMbps != null ? `${sum.fileMbps.toFixed(1)} Mbps` : '—'),
  );

  const body = $('log-body');
  body.replaceChildren();
  for (const r of records.slice(-300).reverse()) {
    const tr = document.createElement('tr');
    const cells = [
      [r.local_time?.slice(5) ?? '', ''],
      [eventLabel(r), ''],
      [String(r.remote_device ?? '').slice(0, 24), ''],
      [r.scenario ? r.scenario.split('-')[0] : '', ''],
      [r.connection_type === 'relay' ? '轉送' : r.connection_type === 'direct' ? '直連' : '—', r.connection_type || ''],
      [r.local_candidate ? `${r.local_candidate}/${r.remote_candidate}` : '—', ''],
      [fmtNum(r.setup_ms), 'num'],
      [fmtNum(r.outage_ms), 'num'],
      [fmtNum(r.ice_rtt_ms ?? r.app_rtt_ms), 'num'],
      [r.payload_bytes != null ? formatBytes(r.payload_bytes) : '', 'num'],
      [fmtNum(r.duration_ms), 'num'],
      [typeof r.avg_speed_mbps === 'number' ? r.avg_speed_mbps.toFixed(1) : '', 'num'],
      resultCell(r),
    ];
    for (const [text, cls] of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      if (cls) td.className = cls;
      tr.append(td);
    }
    body.append(tr);
  }
  $('log-empty').hidden = records.length > 0;
}

function resultCell(r) {
  if (r.success === 1) return [r.retries > 0 ? `成功(接續 ${r.retries} 次)` : '成功', 'ok'];
  const reason = r.failure_reason ? `(${r.failure_reason})` : '';
  const aborted =
    (r.event === 'connection' && ABORT_REASONS.has(r.failure_reason)) ||
    (r.event === 'file' && isFileAbort(r.failure_reason));
  return aborted ? [`中止${reason}`, ''] : [`失敗${reason}`, 'bad'];
}

function fmtNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v)) : '';
}

function clearLog() {
  // eslint-disable-next-line no-alert
  if (!confirm('確定要清除這台裝置上的所有實驗紀錄嗎?清除後無法復原。')) return;
  clearRecords();
  renderLog();
  toast('已清除紀錄');
}

// ===========================================================================
// 事件綁定與啟動
// ===========================================================================

function autosize(ta) {
  ta.style.height = 'auto';
  const border = ta.offsetHeight - ta.clientHeight;
  const wanted = ta.scrollHeight + border;
  ta.style.height = `${Math.min(wanted, 160)}px`;
  ta.style.overflowY = wanted > 160 ? 'auto' : 'hidden';
}

function bindUI() {
  const nameInput = $('input-name');
  nameInput.addEventListener('input', () => setNameError(''));
  nameInput.addEventListener('change', () => {
    setLocalName(nameInput.value);
    nameInput.value = S.localName;
  });
  nameInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    setLocalName(nameInput.value);
    nameInput.value = S.localName;
    // 從 QR Code 進來、已經填好配對碼:按 Enter 直接加入
    if (S.localName && normalizeCode($('input-code').value).length === CODE_LENGTH) joinRoom($('input-code').value);
    else nameInput.blur();
  });

  $('btn-create').addEventListener('click', createRoom);
  $('form-join').addEventListener('submit', (e) => {
    e.preventDefault();
    joinRoom($('input-code').value);
  });
  $('input-code').addEventListener('input', (e) => {
    const code = normalizeCode(e.target.value);
    e.target.value = formatCode(code);
    setJoinError('');
  });

  const copyLink = async () => {
    if (!S.room?.code) return;
    toast((await copyText(joinUrl(S.room.code))) ? '已複製加入連結' : '無法複製', 'info', 1800);
  };
  $('btn-copy-link').addEventListener('click', copyLink);
  $('btn-inv-copy').addEventListener('click', copyLink);
  $('btn-refresh-code').addEventListener('click', refreshCode);
  $('btn-inv-refresh').addEventListener('click', refreshCode);
  $('btn-inv-close').addEventListener('click', () => $('dlg-invite').close());
  $('btn-cancel-host').addEventListener('click', leaveRoom);
  $('btn-cancel-join').addEventListener('click', cancelWait);
  $('btn-invite').addEventListener('click', openInvite);

  $('btn-approve').addEventListener('click', () => answerJoin(true));
  $('btn-reject').addEventListener('click', () => answerJoin(false));
  $('dlg-join').addEventListener('cancel', (e) => e.preventDefault()); // 一定要選同意或拒絕

  $('btn-leave').addEventListener('click', leaveRoom);
  $('btn-ended-home').addEventListener('click', backHomeFromEnded);
  $('btn-room-sas-ok').addEventListener('click', confirmRoomSas);
  $('btn-room-sas-bad').addEventListener('click', reportRoomSasMismatch);

  const input = $('input-text');
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    sendText();
  });
  input.addEventListener('input', () => autosize(input));
  // 貼上截圖或檔案就直接傳送(剪貼簿裡同時有文字時,照一般方式貼上文字)
  input.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd?.files?.length || [...cd.types].includes('text/plain')) return;
    e.preventDefault();
    sendFiles(cd.files);
  });
  $('btn-file').addEventListener('click', () => $('input-file').click());
  $('input-file').addEventListener('change', (e) => {
    sendFiles(e.target.files);
    e.target.value = '';
  });
  bindFileDrop();
  input.addEventListener('keydown', (e) => {
    // 中文輸入法選字時按 Enter 不要送出
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (!matchMedia('(pointer: fine)').matches) return; // 手機上 Enter 換行,用按鈕送出
    e.preventDefault();
    sendText();
  });

  $('btn-open-log').addEventListener('click', openLog);
  $('btn-close-log').addEventListener('click', closeLog);
  $('btn-export').addEventListener('click', () => downloadCSV(S.localDevice));
  $('btn-clear-log').addEventListener('click', clearLog);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!$('dlg-join').open) document.title = DEFAULT_TITLE;
    reconnectNow(); // 手機從背景回來時,信令常常已經斷了
  });
  window.addEventListener('online', reconnectNow);

  // 不送 bye:可能只是重新整理,重新整理後會用 sessionStorage 裡的 token 回到房間。
  // 真的關掉分頁的話,其他人會看到「對方離線」,超過保留時間後被伺服器移出房間。
  window.addEventListener('pagehide', () => {
    for (const link of S.room?.links.values() ?? []) link.finishRecord('page_closed');
  });
}

function showEnvNote() {
  const notes = [];
  if (location.protocol === 'http:' && !isLocalhostPage()) {
    notes.push('目前是 HTTP 連線,只適合區域網路測試(應用層加密也無法使用);正式使用請改用 HTTPS。');
  }
  if (isInAppBrowser()) notes.push('你正在使用 App 內建瀏覽器,連線可能受限,建議用 Chrome 或 Safari 開啟。');
  if (typeof RTCPeerConnection === 'undefined') notes.push('這個瀏覽器不支援 WebRTC,無法使用。');
  $('env-note').textContent = notes.join(' ');
  $('env-note').hidden = notes.length === 0;
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) S.config = { ...S.config, ...(await res.json()) };
  } catch {
    // 用預設值
  }
}

async function init() {
  bindUI();
  $('input-name').value = S.localName;
  renderSettings();
  showEnvNote();
  S.cryptoReady = prepareCrypto();
  await Promise.all([loadConfig(), S.cryptoReady]);
  $('max-members').textContent = String(S.config.maxMembers);
  renderSettings();

  // 網頁已經開著、又在同一個分頁開啟加入連結時,只有 # 後面改變,不會重新載入
  window.addEventListener('hashchange', handleJoinHash);

  const saved = loadResume();
  if (saved) {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    resumeAfterReload(saved);
    return;
  }
  handleJoinHash();
}

/**
 * 測試用:網址加上 ?debug 時,可以在瀏覽器主控台模擬斷線,觀察自動重連。
 *   __suichuan.dropSignaling()  切斷信令 WebSocket
 *   __suichuan.dropP2P()        關掉所有 P2P 資料通道(模擬連線中斷;傳檔中呼叫可測試斷點續傳)
 *   __suichuan.sendFiles([file]) 用程式送出檔案(自動化測試用)
 */
if (new URLSearchParams(location.search).has('debug')) {
  window.__suichuan = {
    state: S,
    dropSignaling: () => S.sig?.ws?.close(),
    dropP2P: () => {
      for (const link of S.room?.links.values() ?? []) link.peer?.ctrl.close();
    },
    sendFiles: (files) => sendFiles(files),
  };
}

/** 掃 QR Code 進來:網址是 /#join=XXXXXXXX(放在 # 後面,不會出現在伺服器的請求紀錄裡) */
function handleJoinHash() {
  const m = /^#join=([A-Za-z0-9-]{1,20})$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (S.room && !S.room.ended) {
    toast('你已經在房間裡了,請先離開房間再加入其他房間', 'warn', 5000);
    return;
  }
  if (S.room) teardownRoom('ended');
  goHome();
  const code = normalizeCode(m[1]);
  $('input-code').value = formatCode(code);
  // 第一次使用(還沒有名字):先請對方輸入名字,不要直接送出加入要求
  if (!S.localName) {
    requireName('配對碼已經填好了。輸入你的名字後按「加入」');
    return;
  }
  joinRoom(code);
}

init();
