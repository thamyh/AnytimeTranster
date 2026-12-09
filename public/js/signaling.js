import { Emitter } from './util.js';

const KEEPALIVE_MS = 15_000; // 多久送一次 ping 給伺服器
const DEAD_AFTER_MS = 40_000; // 這麼久沒收到任何東西,就當作連線已死(手機切網路時常見)

/**
 * WebSocket 信令客戶端(一個物件 = 一條 WebSocket)。
 * 伺服器送來的每個訊息會依 type 觸發事件,例如 'room-created'、'signal'。
 * 連線中斷時觸發一次 'close'(重連由 main.js 負責:建立新的 Signaling 再送 resume)。
 *
 * 手機切換網路後,舊的 TCP 連線常常不會馬上收到 close,
 * 所以客戶端自己每 15 秒 ping 一次,40 秒沒有任何回應就主動判定斷線。
 */
export class Signaling extends Emitter {
  constructor(url) {
    super();
    this.url = url;
    this.ws = null;
    this.clientId = null;
    this.dead = false;
    this.lastRx = 0;
    this.kaTimer = null;
  }

  get isOpen() {
    return !this.dead && this.ws?.readyState === WebSocket.OPEN && Boolean(this.clientId);
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('signaling_timeout'));
        this._die(4001);
      }, timeoutMs);

      ws.onmessage = (event) => {
        if (this.dead) return;
        this.lastRx = Date.now();
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'welcome') {
          this.clientId = msg.clientId;
          this._startKeepalive();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(msg);
          }
        }
        this.emit(msg.type, msg);
      };

      ws.onclose = (event) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error('signaling_closed'));
        }
        this._die(event.code);
      };

      ws.onerror = () => {
        // onclose 會接著觸發,在那裡處理
      };
    });
  }

  _startKeepalive() {
    clearInterval(this.kaTimer);
    this.lastRx = Date.now();
    this.kaTimer = setInterval(() => {
      if (Date.now() - this.lastRx > DEAD_AFTER_MS) return this._die(4000);
      this.send({ type: 'ping', ts: Date.now() });
    }, KEEPALIVE_MS);
  }

  /** 立刻判定斷線並通知(不等 TCP 的 close,那可能要好幾十秒) */
  _die(code) {
    if (this.dead) return;
    this.dead = true;
    clearInterval(this.kaTimer);
    const wasOpen = Boolean(this.clientId);
    this.clientId = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.emit('close', { code, wasOpen });
  }

  /** 主動檢查(例如網頁回到前景、網路恢復時):很久沒收到東西就當作斷了 */
  checkAlive(maxSilenceMs = 20_000) {
    if (this.dead) return false;
    if (Date.now() - this.lastRx > maxSilenceMs) {
      this.send({ type: 'ping', ts: Date.now() });
    }
    return true;
  }

  send(obj) {
    if (this.dead || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  close() {
    this._die(1000);
  }
}
