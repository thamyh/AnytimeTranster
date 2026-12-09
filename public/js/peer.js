import { Emitter } from './util.js';
import { readSelectedPath } from './stats.js';
import { LOW_WATER } from './transfer.js';

const STATS_INTERVAL_MS = 2000;

/** 隱私模式下,SDP 裡只留 relay 的 candidate(正常情況 trickle ICE 的 SDP 本來就不含 candidate,這是保險)。 */
export function stripNonRelayCandidates(sdp) {
  return String(sdp)
    .split(/\r\n/)
    .filter((line) => !line.startsWith('a=candidate:') || / typ relay( |$)/.test(line))
    .join('\r\n');
}

function candidateType(c) {
  return c.type || / typ (\w+)/.exec(c.candidate)?.[1] || '';
}

/**
 * 包裝「一次連線嘗試」:一條 RTCPeerConnection 加上兩條 DataChannel(控制用、檔案用)。
 * 斷線重連時,外層(link.js)會丟掉舊的 PeerSession、建立新的。
 *
 * - offerer 建立 offer;另一方是 answerer。多人房間裡,兩台之間由加入順序較早的一方當 offerer。
 * - 控制通道(id 0,JSON)與檔案通道(id 1,二進位)都使用 negotiated: true,
 *   兩邊各自建立同一個 channel,不需要等 ondatachannel。
 *   分成兩條是為了讓大檔案的資料不會塞住文字訊息、ping 與控制訊息。
 * - ICE 採 trickle:每找到一個 candidate 就立即透過信令送出。
 * - certificate:整個網頁共用同一張 DTLS 憑證,重建連線時 fingerprint 不變,驗證碼也就不變。
 * - privacy:隱私模式,iceTransportPolicy = 'relay',只收集 TURN relay candidate,
 *   本機的區網 IP 與公網 IP 都不會出現在送出去的信令裡。
 *
 * 事件:
 *   'state'          (connectionState)  new / connecting / connected / disconnected / failed / closed
 *   'open'           控制通道可以傳資料了
 *   'channel-close'  任一條通道被關閉(不是自己呼叫 close() 造成的)
 *   'message'        (obj) 收到 JSON 訊息
 *   'data-open'      檔案通道可以傳資料了
 *   'binary'         (ArrayBuffer) 檔案通道收到的資料
 *   'stats'          (pathInfo) 每 2 秒一次,見 stats.js
 *   'error'          (err)
 */
export class PeerSession extends Emitter {
  constructor({ offerer, iceServers, sendSignal, privacy = false, certificate = null }) {
    super();
    this.offerer = offerer;
    this.privacy = privacy;
    this.sendSignal = sendSignal;
    this.closed = false;
    this.pendingCandidates = [];
    this.signalChain = Promise.resolve();
    this.candidateCounts = { host: 0, srflx: 0, prflx: 0, relay: 0 };
    this.statsTimer = null;

    const config = { iceServers, iceTransportPolicy: privacy ? 'relay' : 'all' };
    if (certificate) config.certificates = [certificate];
    this.pc = new RTCPeerConnection(config);
    this.ctrl = this.pc.createDataChannel('ctrl', { negotiated: true, id: 0, ordered: true });
    this.data = this.pc.createDataChannel('file', { negotiated: true, id: 1, ordered: true });
    this.data.binaryType = 'arraybuffer';
    this.data.bufferedAmountLowThreshold = LOW_WATER;

    this.pc.onicecandidate = (event) => {
      if (this.closed || !event.candidate) return;
      const c = event.candidate;
      const type = candidateType(c);
      if (this.privacy && type !== 'relay') return; // 保險:隱私模式絕不送出非 relay 的位址
      if (type in this.candidateCounts) this.candidateCounts[type]++;
      this.sendSignal({ candidate: c.toJSON() });
    };

    const hasConnectionState = 'connectionState' in this.pc;
    this.pc.onconnectionstatechange = () => {
      if (!this.closed) this.emit('state', this.pc.connectionState);
    };
    this.pc.oniceconnectionstatechange = () => {
      if (hasConnectionState || this.closed) return;
      // 舊瀏覽器沒有 connectionState,用 iceConnectionState 代替
      const map = { checking: 'connecting', completed: 'connected' };
      const s = this.pc.iceConnectionState;
      this.emit('state', map[s] ?? s);
    };

    this.ctrl.onopen = () => {
      if (this.closed) return;
      this.emit('open');
      this._startStats();
    };
    this.ctrl.onclose = () => {
      if (!this.closed) this.emit('channel-close');
    };
    this.ctrl.onmessage = (event) => {
      if (this.closed || typeof event.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg && typeof msg === 'object') this.emit('message', msg);
    };

    this.data.onopen = () => {
      if (!this.closed) this.emit('data-open');
    };
    this.data.onclose = () => {
      if (!this.closed) this.emit('channel-close');
    };
    this.data.onmessage = (event) => {
      if (!this.closed && event.data instanceof ArrayBuffer) this.emit('binary', event.data);
    };
  }

  /** 已開啟的檔案通道(沒開時回傳 null) */
  get dataChannel() {
    return !this.closed && this.data.readyState === 'open' ? this.data : null;
  }

  /** SCTP 單則訊息上限(決定檔案區塊大小用) */
  get maxMessageSize() {
    return this.pc.sctp?.maxMessageSize ?? null;
  }

  get isOpen() {
    return !this.closed && this.ctrl.readyState === 'open';
  }

  /** offerer 建立 offer;answerer 什麼都不做,等 offer 進來。 */
  async start() {
    if (!this.offerer) return;
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this._sendDescription();
  }

  _sendDescription() {
    const { type, sdp } = this.pc.localDescription;
    this.sendSignal({ sdp: { type, sdp: this.privacy ? stripNonRelayCandidates(sdp) : sdp } });
  }

  /** 依照收到的順序處理信令(用 promise chain 串起來,避免 offer 與 candidate 交錯)。 */
  handleSignal(data) {
    this.signalChain = this.signalChain
      .then(() => this._handleSignal(data))
      .catch((err) => {
        if (!this.closed) this.emit('error', err);
      });
  }

  async _handleSignal(data) {
    if (this.closed || !data) return;
    if (data.sdp) {
      await this.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this._sendDescription();
      }
      for (const c of this.pendingCandidates.splice(0)) await this._addCandidate(c);
    } else if (data.candidate) {
      if (!this.pc.remoteDescription) this.pendingCandidates.push(data.candidate);
      else await this._addCandidate(data.candidate);
    }
  }

  async _addCandidate(candidate) {
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!this.closed) console.warn('addIceCandidate failed', err);
    }
  }

  send(obj) {
    if (!this.isOpen) return false;
    try {
      this.ctrl.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  async readPath() {
    try {
      return await readSelectedPath(this.pc);
    } catch {
      return null;
    }
  }

  _startStats() {
    const tick = async () => {
      if (this.closed) return;
      const info = await this.readPath();
      if (info && !this.closed) this.emit('stats', info);
    };
    tick();
    this.statsTimer = setInterval(tick, STATS_INTERVAL_MS);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.statsTimer);
    for (const ch of [this.ctrl, this.data]) {
      try {
        ch.close();
      } catch {
        // ignore
      }
    }
    try {
      this.pc.close();
    } catch {
      // ignore
    }
  }
}
