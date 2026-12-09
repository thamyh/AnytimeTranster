import { Emitter, cleanName, utf8Length } from './util.js';
import { PeerSession } from './peer.js';
import { computeSas } from './sas.js';
import { deriveChannelKeys, seal, unseal } from './e2e.js';
import { SessionRecorder } from './metrics.js';
import { describePath } from './stats.js';
import { FileSession } from './transfer.js';

/*
 * Link:「我」與房間裡另一台裝置之間的連線(多人房間是 mesh,每一對裝置各一條 Link)。
 *
 * 一條 Link 在生命週期內可能用過好幾條 RTCPeerConnection(PeerSession):
 *   第一次連線失敗會重試;連上之後斷線(網路切換、ICE failed)會自動重建。
 * 每次重建都是「全新的 RTCPeerConnection」,而不是 ICE restart:
 *   - 各瀏覽器行為一致,狀態單純(舊的 DataChannel 一定關掉,不會半死不活)
 *   - 整個網頁共用同一張 DTLS 憑證與同一組加密金鑰,重建後驗證碼不變、不用重新核對
 *   - 方便量測:每次嘗試都是一筆 connection 紀錄,可以算重連成功率與中斷時間
 *
 * 只有 offerer(加入順序較早的一方)會主動重建;answerer 發現斷線時送 {restart} 請 offerer 重建。
 * 每個信令都帶 gen("我的 epoch.對方的 epoch")與 pc(第幾條 RTCPeerConnection),過期的直接丟掉。
 *
 * 沒送達的文字訊息留在 outbox,重連成功(雙方交換完 hello)後自動重送;接收端用訊息 id 去重複。
 * 檔案由 this.files(transfer.js 的 FileSession)負責,斷線時暫停、重連後從中斷的區塊接續。
 *
 * 事件:
 *   'status'    狀態改變(重畫畫面)
 *   'text'      ({ id, body, ts, encrypted }) 收到新訊息
 *   'delivery'  ({ id, state: queued | sent | slow | acked | failed, latencyMs?, retries? })
 *   'notice'    ({ kind, text }) 要提示使用者的事件
 *   'reconnected' ({ outageMs }) 斷線後重新打通
 *   'peer-sas-mismatch'  對方回報驗證碼不同(對方已中斷連線)
 */

const CONNECT_TIMEOUT_MS = 20_000; // 一次嘗試最多等多久
const DISCONNECT_GRACE_MS = 5_000; // ICE disconnected 之後,等它自己恢復的時間
const PING_INTERVAL_MS = 2_000;
const ACK_SLOW_MS = 8_000;
const MAX_INITIAL_FAILURES = 3; // 從沒連上過:最多試幾次
const GIVE_UP_MS = 180_000; // 連上過又斷線:最多嘗試多久
const RETRY_DELAYS_MS = [0, 1_500, 3_000, 6_000, 10_000, 15_000];
const RESTART_DEBOUNCE_MS = 3_000;
const SEEN_LIMIT = 2_000;

const clean = (v, max = 80) =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);

export class Link extends Emitter {
  /**
   * ctx:由 main.js 提供
   *   self()            { memberId, seq, epoch }
   *   sessionId
   *   iceServers()      最新的 STUN/TURN 設定
   *   turnConfigured()
   *   privacy()         目前是否啟用隱私模式
   *   certificate       共用的 DTLS 憑證(可能為 null)
   *   identity          E2E 金鑰(不支援時為 null)
   *   sendSignal(to, data) → boolean
   *   signalingUp()     信令是否連著
   *   settings()        { network, scenario }
   *   localDevice
   *   localName         使用者自己取的名字(cleanName 過)
   *   roomSasMode()     目前是否用「房間驗證碼」(是的話,驗證碼改變的提示由 main.js 統一發出)
   *   roomSize()
   *   role()            'host' | 'guest'
   */
  constructor(ctx, member) {
    super();
    this.ctx = ctx;
    this.id = member.memberId;
    this.device = clean(member.device) || '未知裝置';
    this.name = cleanName(member.name); // 對方取的名字;連上後以對方在 hello 裡自己送的為準
    this.seq = member.seq;
    this.peerEpoch = member.epoch;
    this.online = member.online !== false;
    this.offerer = ctx.self().seq < member.seq;

    this.state = 'connecting'; // connecting | open | recovering | waiting | failed | closed
    this.closeReason = null;
    this.failReason = null;
    this.blocked = false;

    this.peer = null;
    this.recorder = null;
    this.pcNum = 0;
    this.attempt = 0;
    this.channelOpen = false;
    this.everOpened = false;
    this.failures = 0;
    this.trigger = 'initial';
    this.startedAt = performance.now();
    this.downSince = null;
    this.giveUpAt = null;
    this.unstableSince = null;
    this.lastRebuildAt = -Infinity;
    this.lastRestartSent = -Infinity;
    this.privacyUsed = false;

    this.ready = false; // DataChannel 開了,而且雙方交換完 hello(與加密金鑰)
    this.remoteHello = null;
    this.remoteEk = null;
    this.keys = null;
    this.sas = null;
    this.sasVerified = 'unchecked'; // unchecked | match | mismatch
    this.sasScope = ''; // 'room' | 'pair':使用者核對的是哪一種驗證碼

    this.outbox = new Map(); // 還沒收到 ack 的訊息
    this.seen = new Set(); // 收過的訊息 id(去重複)
    this.path = null;
    this.appRtt = null;

    this.inChain = Promise.resolve();
    this.outChain = Promise.resolve();
    this.timers = {};

    this.files = new FileSession(this);
  }

  // ===================================================================
  // 對外介面
  // ===================================================================

  get isClosed() {
    return this.state === 'closed';
  }

  /** 畫面上怎麼稱呼這台:有名字用名字,沒有就用「系統 · 瀏覽器」 */
  get label() {
    return this.name || this.device;
  }

  /** 伺服器送來的名字(還沒收到對方的 hello 之前用) */
  setServerName(name) {
    if (!this.remoteHello?.name) this.name = cleanName(name);
  }

  start() {
    if (this.offerer) this._scheduleAttempt(0);
    else this._armAnswerWait();
    this._emitStatus();
  }

  /** 從信令伺服器收到對方的 signal */
  handleSignal(data) {
    if (this.isClosed || !data) return;
    if (data.gen) {
      const [s, r] = data.gen.split('.').map(Number);
      if (r !== this.ctx.self().epoch || s < this.peerEpoch) return; // 給舊連線的信令
      if (s > this.peerEpoch) this.peerRestarted(s);
    }
    if (data.restart) {
      if (this.offerer) this._onRestartRequest();
      return;
    }
    const pc = data.pc ?? 0;
    if (data.sdp?.type === 'offer') {
      if (this.offerer || pc < this.pcNum) return;
      if (pc === this.pcNum && this.peer) return; // 重複的 offer
      if (this.channelOpen) {
        // 對方(offerer)決定重建,而我這邊原本還以為連線正常
        this.downSince ??= performance.now();
        this.trigger = 'peer_rebuild';
      }
      this.pcNum = pc;
      this._createPeer(pc);
    } else if (pc !== this.pcNum || !this.peer) {
      return; // 舊連線的 answer / candidate
    }
    this.peer.handleSignal({ sdp: data.sdp, candidate: data.candidate });
  }

  /** 伺服器通知對方上線 / 離線(信令層面) */
  setOnline(online) {
    const was = this.online;
    this.online = online;
    if (this.isClosed) return;
    if (online && !was) {
      if (!this.channelOpen) {
        this.failures = 0;
        this.giveUpAt = null;
        this._recover('peer_back');
      }
    } else if (!online && was && !this.channelOpen) {
      // P2P 還通的話繼續用(對方只是信令斷了);沒通就等對方回來
      clearTimeout(this.timers.retry);
      this._dropPeer('peer_offline');
      this._setState('waiting');
    }
    this._emitStatus();
  }

  /** 對方重新整理了網頁(epoch 變大):對方的狀態全部重來,但沒送達的訊息要補送 */
  peerRestarted(epoch) {
    if (epoch <= this.peerEpoch || this.isClosed) return;
    const wasVerified = this.sasVerified === 'match';
    this.peerEpoch = epoch;
    if (this.channelOpen) this.downSince ??= performance.now();
    this._dropPeer('peer_reloaded');
    this.files.onPeerRestarted();
    this.pcNum = 0;
    this.keys = null;
    this.remoteEk = null;
    this.remoteHello = null;
    this.sas = null;
    this.sasVerified = 'unchecked';
    this.sasScope = '';
    this.seen.clear();
    this.failures = 0;
    this.giveUpAt = null;
    this.online = true;
    if (wasVerified && !this.ctx.roomSasMode?.()) {
      this.emit('notice', { kind: 'warn', text: `${this.label} 重新整理了網頁,驗證碼已更新,請重新核對` });
    }
    this._recover('peer_reloaded');
  }

  /** 自己的信令重新連上(resume 成功) */
  onSignalingResumed() {
    if (this.isClosed || this.channelOpen || this.state === 'failed') return;
    if (performance.now() - this.lastRebuildAt < RESTART_DEBOUNCE_MS) return;
    this._dropPeer('signaling_lost');
    this._recover('signaling_back');
  }

  /** 設定改變(例如切換隱私模式):整條連線重建 */
  rebuild(trigger) {
    if (this.isClosed || this.blocked) return;
    if (this.channelOpen) this.downSince ??= performance.now();
    this._dropPeer(trigger);
    this.failures = 0;
    this.giveUpAt = null;
    this.lastRestartSent = -Infinity;
    this._recover(trigger);
  }

  /** 使用者按「重試」 */
  retry() {
    if (this.isClosed || this.blocked || this.state !== 'failed') return;
    this.failures = 0;
    this.giveUpAt = null;
    this.failReason = null;
    this.lastRestartSent = -Infinity;
    this._recover('manual');
  }

  /** 設定改了(網路類型、情境):重送 hello 讓對方的紀錄更新 */
  resendHello() {
    if (this.channelOpen) this._sendHello();
  }

  /** 使用者核對驗證碼。scope:'room'(房間驗證碼)或 'pair'(這一對的驗證碼),寫進實驗紀錄 */
  confirmSas(match, scope = 'pair') {
    if (this.isClosed || !this.sas) return;
    this.sasVerified = match ? 'match' : 'mismatch';
    this.sasScope = scope;
    this.recorder?.setSasResult(this.sasVerified, scope);
    if (match) this._emitStatus();
    else this.block('sas_mismatch');
  }

  /** 中斷與這台的連線,而且不再自動重連(驗證碼不符) */
  block(reason) {
    this.blocked = true;
    this.close(reason, { sendBye: true });
  }

  /** 結束這條 Link(對方離開房間、自己離開房間) */
  close(reason, { sendBye = false } = {}) {
    if (this.isClosed) return;
    this.state = 'closed';
    this.closeReason = reason;
    for (const t of Object.values(this.timers)) clearTimeout(t);
    clearInterval(this.timers.ping);
    const peer = this.peer;
    if (sendBye && peer?.isOpen) peer.send({ t: 'bye', reason });
    this._dropPeer(reason, { delayClose: sendBye });
    this.files.close(reason);
    for (const [id, entry] of this.outbox) {
      clearTimeout(entry.slowTimer);
      this.emit('delivery', { id, state: 'failed' });
      this.recorder?.logText({
        direction: 'send',
        bytes: entry.bytes,
        success: false,
        failureReason: `undelivered:${reason}`,
        retries: Math.max(0, entry.sends - 1),
      });
    }
    this.outbox.clear();
    this._emitStatus();
  }

  /** 排入一則要送給這台的文字訊息。msg = { id, body, ts } */
  enqueue(msg) {
    const entry = { msg, bytes: utf8Length(msg.body), firstAt: performance.now(), sends: 0, slowTimer: null };
    this.outbox.set(msg.id, entry);
    if (this.ready) this._transmit(entry);
    else this.emit('delivery', { id: msg.id, state: 'queued' });
    this._emitStatus();
  }

  /**
   * 經控制通道送出一則內容訊息(檔案的控制訊息用),有金鑰就加密。
   * 和文字訊息走同一個 outChain,順序不會亂。斷線時回傳 false(由 FileSession 在重連後補送)。
   */
  sendContent(obj) {
    const peer = this.peer;
    if (!peer || !this.ready) return false;
    this.outChain = this.outChain
      .then(async () => {
        if (peer !== this.peer || !this.ready) return;
        const wire = this.keys ? await seal(this.keys, obj) : obj;
        if (peer === this.peer) peer.send(wire);
      })
      .catch((err) => console.warn(err));
    return true;
  }

  /** 目前可用的檔案 DataChannel */
  dataChannel() {
    return this.ready ? (this.peer?.dataChannel ?? null) : null;
  }

  maxMessageSize() {
    return this.peer?.maxMessageSize ?? null;
  }

  /** 收尾用(網頁關閉):把目前的紀錄寫完 */
  finishRecord(reason) {
    if (this.recorder && !this.recorder.done) this.recorder.finish(reason);
  }

  /** 給畫面用的狀態摘要 */
  view() {
    let kind;
    let label;
    switch (this.state) {
      case 'open':
        if (!this.ready) [kind, label] = ['checking', '已連線,交換金鑰中…'];
        else if (this.unstableSince != null) [kind, label] = ['unstable', '連線不穩'];
        else ({ kind, label } = describePath(this.path));
        break;
      case 'connecting':
        [kind, label] = ['pending', this.attempt > 1 ? `建立連線中(第 ${this.attempt} 次)…` : '建立連線中…'];
        break;
      case 'recovering':
        [kind, label] = ['unstable', '斷線,重新連線中…'];
        break;
      case 'waiting':
        [kind, label] = ['pending', '對方離線,等待回來…'];
        break;
      case 'failed':
        [kind, label] = ['failed', this.everOpened ? '已斷線' : '連線失敗'];
        break;
      default:
        [kind, label] = ['ended', this.blocked ? '已封鎖' : '已中斷'];
    }

    let detail = '';
    const info = this.path;
    if (this.state === 'open' && info && this.ready) {
      const proto = info.protocol ? info.protocol.toUpperCase() : '';
      const relay = info.relayProtocol ? `,到 TURN 用 ${info.relayProtocol.toUpperCase()}` : '';
      const rtt = Number.isFinite(info.rttMs) ? info.rttMs : this.appRtt;
      detail = `候選:${info.localType} ↔ ${info.remoteType} · ${proto}${relay} · 延遲 ${fmt(rtt)}`;
    } else if (this.state === 'connecting' || this.state === 'recovering') {
      detail = this.ctx.signalingUp() ? '正在交換連線資訊(SDP / ICE candidate)…' : '等待與伺服器重新連線…';
    } else if (this.state === 'failed') {
      detail = `已嘗試的本機候選:${this.recorder?.candidatesSummary() || '無'}`;
    }

    return {
      kind,
      label,
      detail,
      state: this.state,
      ready: this.ready,
      e2e: Boolean(this.keys),
      remoteE2e: Boolean(this.remoteHello?.ek),
      remotePrivacy: this.remoteHello?.privacy === true,
      privacy: this.privacyUsed,
      sas: this.sas?.code ?? null,
      sasCoversKeys: Boolean(this.sas?.coversKeys),
      sasVerified: this.sasVerified,
      everOpened: this.everOpened,
      failReason: this.failReason,
      closeReason: this.closeReason,
      pending: this.outbox.size,
      files: this.files.activeCount(),
      attempt: this.attempt,
    };
  }

  // ===================================================================
  // 連線嘗試
  // ===================================================================

  _scheduleAttempt(delayMs) {
    clearTimeout(this.timers.retry);
    this.timers.retry = setTimeout(() => this._newAttempt(), delayMs);
  }

  /** offerer:建立新的 RTCPeerConnection 並送出 offer */
  _newAttempt() {
    if (this.isClosed || this.blocked) return;
    if (!this.online) return this._setState('waiting');
    if (!this.ctx.signalingUp()) return; // 等 onSignalingResumed
    this._dropPeer('replaced');
    this.pcNum++;
    this.lastRebuildAt = performance.now();
    const peer = this._createPeer(this.pcNum);
    peer.start().catch((err) => {
      console.warn('createOffer failed', err);
      if (peer === this.peer) this._attemptFailed('offer_failed');
    });
  }

  _createPeer(pcNum) {
    this._dropPeer('replaced');
    clearTimeout(this.timers.answerWait);
    this.attempt++;
    const isReconnect = this.everOpened;
    this.privacyUsed = this.ctx.privacy();
    const peer = new PeerSession({
      offerer: this.offerer,
      iceServers: this.ctx.iceServers(),
      privacy: this.privacyUsed,
      certificate: this.ctx.certificate,
      sendSignal: (data) => this.ctx.sendSignal(this.id, { ...data, gen: this._gen(), pc: pcNum }),
    });
    this.peer = peer;
    this.channelOpen = false;

    this.recorder = new SessionRecorder({
      sessionId: this.ctx.sessionId,
      role: this.ctx.role(),
      settings: this.ctx.settings(),
      localDevice: this.ctx.localDevice,
      peerDevice: this.device,
      turnConfigured: this.ctx.turnConfigured(),
      memberId: this.ctx.self().memberId,
      peerId: this.id,
      roomSize: this.ctx.roomSize(),
      attempt: this.attempt,
      isReconnect,
      trigger: this.trigger,
      privacy: this.privacyUsed,
      // 第一次嘗試從 Link 建立(= 房主同意加入)開始計時,與第一階段的 setup_ms 定義一致
      tStart: this.attempt === 1 ? this.startedAt : performance.now(),
    });
    this.recorder.attachPeer(peer);
    if (this.remoteHello) this.recorder.setRemoteHello(this.remoteHello);
    this.recorder.setSasResult(this.sasVerified, this.sasScope);

    peer.on('state', (st) => peer === this.peer && this._onPeerState(st));
    peer.on('open', () => peer === this.peer && this._onOpen());
    peer.on('channel-close', () => peer === this.peer && this._lost('channel_closed'));
    peer.on('message', (m) => peer === this.peer && this._enqueueIncoming(peer, m));
    peer.on('stats', (info) => peer === this.peer && this._onStats(info));
    peer.on('binary', (buf) => peer === this.peer && this.files.onChunk(buf));
    peer.on('data-open', () => peer === this.peer && this.ready && this.files.kick());
    peer.on('error', (err) => console.warn('peer error', err));

    clearTimeout(this.timers.connect);
    this.timers.connect = setTimeout(() => {
      if (peer === this.peer && !this.channelOpen) this._attemptFailed('timeout');
    }, CONNECT_TIMEOUT_MS);

    this._setState(this.everOpened ? 'recovering' : 'connecting');
    return peer;
  }

  /** 丟掉目前的 PeerSession(並把它的紀錄寫完) */
  _dropPeer(reason, { delayClose = false } = {}) {
    clearTimeout(this.timers.connect);
    clearTimeout(this.timers.grace);
    clearInterval(this.timers.ping);
    const peer = this.peer;
    if (!peer) return;
    this.peer = null;
    if (this.recorder && !this.recorder.done) this.recorder.finish(reason);
    this.channelOpen = false;
    this.ready = false;
    this.unstableSince = null;
    this.files.onDown();
    if (delayClose) setTimeout(() => peer.close(), 300); // 讓 bye 有機會送出去
    else peer.close();
  }

  _gen() {
    return `${this.ctx.self().epoch}.${this.peerEpoch}`;
  }

  /** answerer:太久沒收到 offer 就請 offerer 重來 */
  _armAnswerWait() {
    clearTimeout(this.timers.answerWait);
    this.timers.answerWait = setTimeout(() => {
      if (this.isClosed || this.peer || this.channelOpen || this.state === 'failed') return;
      this.failures++;
      if (this._shouldGiveUp()) return this._giveUp('no_offer');
      this._requestRestart();
    }, CONNECT_TIMEOUT_MS);
  }

  _requestRestart(force = false) {
    if (this.isClosed || this.offerer || this.blocked) return;
    this._armAnswerWait();
    if (!this.online || !this.ctx.signalingUp()) return;
    const since = performance.now() - this.lastRestartSent;
    if (!force && since < RESTART_DEBOUNCE_MS) return;
    this.lastRestartSent = performance.now();
    this.ctx.sendSignal(this.id, { restart: true, gen: this._gen() });
  }

  /** offerer 收到 answerer 的重建請求 */
  _onRestartRequest() {
    if (this.isClosed || this.blocked) return;
    const inProgress = this.peer && !this.channelOpen;
    if (inProgress && performance.now() - this.lastRebuildAt < RESTART_DEBOUNCE_MS) return;
    if (this.channelOpen) {
      // 我這邊以為連線正常,是對方要求重建
      this.downSince ??= performance.now();
      this.trigger = 'peer_request';
    }
    if (this.state === 'failed') {
      this.failures = 0;
      this.giveUpAt = null;
    }
    this._dropPeer('peer_request');
    this._setState(this.everOpened ? 'recovering' : 'connecting');
    this._scheduleAttempt(0);
  }

  // ===================================================================
  // 狀態變化
  // ===================================================================

  _onOpen() {
    this.channelOpen = true;
    clearTimeout(this.timers.connect);
    clearTimeout(this.timers.answerWait);
    const outage = this.downSince;
    this.recorder.markOpen(outage);
    const wasReconnect = this.everOpened && outage != null;
    this.everOpened = true;
    this.failures = 0;
    this.downSince = null;
    this.giveUpAt = null;
    this.failReason = null;
    this._sendHello();
    this.timers.ping = setInterval(() => this.peer?.send({ t: 'ping', ts: performance.now() }), PING_INTERVAL_MS);
    this._setState('open');
    if (wasReconnect) this.emit('reconnected', { outageMs: performance.now() - outage });
  }

  _onPeerState(st) {
    if (st === 'disconnected') {
      if (!this.channelOpen) return;
      this.recorder.noteDisconnect();
      this.unstableSince ??= performance.now();
      clearTimeout(this.timers.grace);
      this.timers.grace = setTimeout(() => {
        if (!this.peer || this.peer.pc.connectionState === 'connected') return;
        this.downSince ??= this.unstableSince;
        this._lost('disconnected');
      }, DISCONNECT_GRACE_MS);
      this._emitStatus();
    } else if (st === 'connected') {
      clearTimeout(this.timers.grace);
      this.unstableSince = null;
      this._emitStatus();
    } else if (st === 'failed') {
      if (this.channelOpen) this.downSince ??= this.unstableSince ?? performance.now();
      this._lost('ice_failed');
    }
  }

  _onStats(info) {
    this.path = info;
    this.recorder.noteStats(info);
    this._emitStatus();
  }

  /** 目前這條連線斷了 */
  _lost(reason) {
    if (this.isClosed) return;
    if (!this.channelOpen) return this._attemptFailed(reason);
    this.downSince ??= performance.now();
    this._dropPeer(reason);
    this._recover(reason);
  }

  /** 這次嘗試沒有成功 */
  _attemptFailed(reason) {
    if (this.isClosed) return;
    this._dropPeer(reason);
    this.failures++;
    if (this._shouldGiveUp()) return this._giveUp(reason);
    this._recover(reason);
  }

  _shouldGiveUp() {
    if (!this.everOpened) return this.failures >= MAX_INITIAL_FAILURES;
    return this.giveUpAt != null && performance.now() > this.giveUpAt;
  }

  _recover(trigger) {
    if (this.isClosed || this.blocked) return;
    this.trigger = trigger;
    if (this.everOpened) this.giveUpAt ??= performance.now() + GIVE_UP_MS;
    if (!this.online) return this._setState('waiting');
    this._setState(this.everOpened ? 'recovering' : 'connecting');
    if (!this.ctx.signalingUp()) return; // 信令恢復後 onSignalingResumed 會再叫一次
    if (this.offerer) this._scheduleAttempt(RETRY_DELAYS_MS[Math.min(this.failures, RETRY_DELAYS_MS.length - 1)]);
    else this._requestRestart();
  }

  _giveUp(reason) {
    clearTimeout(this.timers.retry);
    clearTimeout(this.timers.answerWait);
    this._dropPeer(reason);
    this.failReason = reason;
    this._setState('failed');
  }

  _setState(state) {
    if (this.isClosed) return;
    this.state = state;
    this._emitStatus();
  }

  _emitStatus() {
    this.emit('status', this);
  }

  // ===================================================================
  // DataChannel 訊息
  // ===================================================================

  _sendHello() {
    const st = this.ctx.settings();
    this.peer?.send({
      t: 'hello',
      v: 4,
      device: this.ctx.localDevice,
      name: this.ctx.localName,
      network: st.network,
      scenario: st.scenario,
      privacy: this.privacyUsed,
      ek: this.ctx.identity?.publicB64 ?? null,
      // 整個網頁共用同一張 DTLS 憑證:別人看到的「我的指紋」才會一致,房間驗證碼的前提
      cert: Boolean(this.ctx.certificate),
    });
  }

  /** 依序處理收到的訊息(解密是非同步的,用 promise chain 保持順序) */
  _enqueueIncoming(peer, m) {
    this.inChain = this.inChain
      .then(() => (peer === this.peer ? this._onMessage(m) : null))
      .catch((err) => console.warn('message handling failed', err));
  }

  async _onMessage(m) {
    switch (m.t) {
      case 'hello':
        return this._onHello(m);
      case 'enc': {
        if (!this.keys) return this._securityEvent('收到加密訊息,但雙方還沒有交換金鑰');
        let inner;
        try {
          inner = await unseal(this.keys, m);
        } catch {
          return this._securityEvent('有一則訊息解密失敗(可能被竄改),已丟棄');
        }
        return this._onContent(inner, true);
      }
      case 'text':
        // 雙方都支援加密時,拒收明文(防止被降級成不加密)
        if (this.keys) return this._securityEvent('對方送來未加密的訊息,已拒收');
        return this._onContent(m, false);
      case 'ack':
        return this._onAck(m);
      case 'ping':
        this.peer?.send({ t: 'pong', ts: m.ts });
        return;
      case 'pong':
        if (typeof m.ts === 'number') {
          this.appRtt = performance.now() - m.ts;
          this.recorder?.noteAppRtt(this.appRtt);
        }
        return;
      case 'bye':
        this.blocked = m.reason === 'sas_mismatch';
        if (this.blocked) this.emit('peer-sas-mismatch');
        return this.close(m.reason === 'sas_mismatch' ? 'peer_sas_mismatch' : 'peer_left');
      default:
        if (typeof m.t === 'string' && m.t.startsWith('file-')) {
          if (this.keys) return this._securityEvent('對方送來未加密的檔案訊息,已拒收');
          return this._onContent(m, false);
        }
    }
  }

  async _onHello(m) {
    const peer = this.peer;
    this.remoteHello = {
      device: clean(m.device),
      name: cleanName(m.name),
      network: clean(m.network, 40),
      scenario: clean(m.scenario, 40),
      privacy: m.privacy === true,
      ek: typeof m.ek === 'string' && m.ek.length <= 200 ? m.ek : null,
      cert: m.cert === true,
    };
    if (this.remoteHello.device) this.device = this.remoteHello.device;
    // 名字以對方在 DataChannel(DTLS 保護)裡自己送的為準,不用伺服器轉來的
    if (this.remoteHello.name) this.name = this.remoteHello.name;
    this.recorder?.setRemoteHello(this.remoteHello);

    const ek = this.remoteHello.ek;
    if (this.ctx.identity && ek) {
      if (ek !== this.remoteEk || !this.keys) {
        if (this.remoteEk && ek !== this.remoteEk) {
          this.sasVerified = 'unchecked';
          if (!this.ctx.roomSasMode?.()) {
            this.emit('notice', { kind: 'warn', text: `${this.label} 的加密金鑰改變了,請重新核對驗證碼` });
          }
        }
        try {
          this.keys = await deriveChannelKeys(this.ctx.identity, ek, {
            sessionId: this.ctx.sessionId,
            localId: this.ctx.self().memberId,
            remoteId: this.id,
          });
          this.remoteEk = ek;
          if (peer !== this.peer) return;
        } catch (err) {
          console.warn(err);
          this.emit('notice', { kind: 'error', text: `與 ${this.label} 交換加密金鑰失敗,已中斷連線` });
          return this.block('e2e_failed');
        }
      }
    } else if (this.keys) {
      // 原本有加密,現在對方說不支援:可能是降級攻擊
      this.emit('notice', { kind: 'error', text: `${this.label} 突然不使用加密,為了安全已中斷連線` });
      return this.block('e2e_downgrade');
    }
    this.recorder?.setE2E(Boolean(this.keys));

    if (!this.ready) {
      await this._computeSas();
      if (peer !== this.peer || !this.channelOpen) return;
      this.ready = true;
      for (const entry of this.outbox.values()) this._transmit(entry); // 斷線前沒送達的,接著送
      this.files.onReady(); // 檔案:重新詢問 / 從中斷的區塊接續
    }
    this._emitStatus();
  }

  async _computeSas() {
    const pc = this.peer?.pc;
    const both = Boolean(this.keys);
    const sas = await computeSas(
      pc?.localDescription?.sdp,
      pc?.remoteDescription?.sdp,
      both ? this.ctx.identity.publicB64 : null,
      both ? this.remoteEk : null,
    );
    if (!sas) return;
    if (this.sas && this.sas.code !== sas.code && this.sasVerified !== 'unchecked') {
      this.sasVerified = 'unchecked';
      if (!this.ctx.roomSasMode?.()) {
        this.emit('notice', { kind: 'warn', text: `與 ${this.label} 的驗證碼改變了,請重新核對` });
      }
    }
    this.sas = sas;
    this.recorder?.setSasResult(this.sasVerified, this.sasScope);
  }

  _onContent(inner, encrypted) {
    if (typeof inner.t === 'string' && inner.t.startsWith('file-')) {
      this.files.onControl(inner);
      return this._emitStatus();
    }
    if (inner.t !== 'text' || typeof inner.id !== 'string' || inner.id.length > 64) return;
    if (typeof inner.body !== 'string' || inner.body.length > 70_000) return;
    this.peer?.send({ t: 'ack', id: inner.id });
    if (this.seen.has(inner.id)) return; // 重連後重送的重複訊息
    this.seen.add(inner.id);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
    this.emit('text', { id: inner.id, body: inner.body, ts: inner.ts, encrypted });
    this.recorder?.logText({ direction: 'receive', bytes: utf8Length(inner.body), success: true });
  }

  _transmit(entry) {
    this.outChain = this.outChain.then(() => this._transmitNow(entry)).catch((err) => console.warn(err));
  }

  async _transmitNow(entry) {
    const peer = this.peer;
    const { id } = entry.msg;
    if (!this.ready || !peer || !this.outbox.has(id)) return;
    const inner = { t: 'text', id, body: entry.msg.body, ts: entry.msg.ts };
    const wire = this.keys ? await seal(this.keys, inner) : inner;
    if (peer !== this.peer || !this.ready || !peer.send(wire)) return; // 斷線了,等重連後再送
    entry.sends++;
    this.emit('delivery', { id, state: 'sent', resend: entry.sends > 1 });
    clearTimeout(entry.slowTimer);
    entry.slowTimer = setTimeout(() => {
      if (this.outbox.has(id)) this.emit('delivery', { id, state: 'slow' });
    }, ACK_SLOW_MS);
  }

  _onAck(m) {
    const entry = this.outbox.get(m.id);
    if (!entry) return;
    this.outbox.delete(m.id);
    clearTimeout(entry.slowTimer);
    const latencyMs = performance.now() - entry.firstAt;
    const retries = Math.max(0, entry.sends - 1);
    this.emit('delivery', { id: m.id, state: 'acked', latencyMs, retries });
    this.recorder?.logText({ direction: 'send', bytes: entry.bytes, latencyMs, success: true, retries });
    this._emitStatus();
  }

  _securityEvent(text) {
    this.emit('notice', { kind: 'error', text: `${this.label}:${text}` });
  }
}

function fmt(ms) {
  return Number.isFinite(ms) ? `${Math.round(ms)} ms` : '—';
}
