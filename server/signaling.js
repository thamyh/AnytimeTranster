import crypto from 'node:crypto';

/*
 * 信令中樞(與網路層無關,方便單元測試)。第三階段:多人房間 + 斷線重新加入。
 *
 * 名詞:
 *   client  一條 WebSocket 連線(網路斷了、頁面重新整理都會換一條)
 *   member  房間成員。用 resume token 綁定,WebSocket 換了也還是同一個成員
 *   seq     成員加入順序(房主 = 0)。兩個成員之間由 seq 小的一方當 WebRTC offerer
 *   epoch   成員「重新開始」的次數。頁面重新整理後 epoch + 1,其他人要重建與他的 P2P 連線
 *
 * 流程:
 *   create → 成為房主(member)並拿到配對碼
 *   join(配對碼)→ pending → 房主 approve → 成為 member,其他成員收到 member-joined
 *   WebSocket 斷線 → member-offline;寬限時間內 resume(帶 token)→ member-online
 *   超過寬限時間 → member-left(timeout);房主離開時房主身分交給下一位成員
 *
 * 伺服器只轉送 SDP 與 ICE candidate,不經手任何文字或檔案內容。
 */

// 去掉容易混淆的 0/O、1/I/L,共 31 個字元
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;

export function generateCode(length = CODE_LENGTH) {
  let code = '';
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

export function normalizeCode(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 32);
}

export function codeEntropyBits(length = CODE_LENGTH) {
  return length * Math.log2(CODE_ALPHABET.length);
}

/** 滑動時間窗計數器:記錄每個 key(IP)在 windowMs 內發生幾次。 */
export class SlidingWindowLimiter {
  constructor({ max, windowMs }) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  _prune(key, now) {
    const arr = this.hits.get(key);
    if (!arr) return [];
    const cutoff = now - this.windowMs;
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (!arr.length) this.hits.delete(key);
    return arr;
  }

  count(key, now) {
    return this._prune(key, now).length;
  }

  isLimited(key, now) {
    return this.count(key, now) >= this.max;
  }

  remaining(key, now) {
    return Math.max(0, this.max - this.count(key, now));
  }

  retryAfterSec(key, now) {
    const arr = this._prune(key, now);
    if (arr.length < this.max) return 0;
    return Math.ceil((arr[arr.length - this.max] + this.windowMs - now) / 1000);
  }

  hit(key, now) {
    const arr = this._prune(key, now);
    arr.push(now);
    this.hits.set(key, arr);
    return arr.length;
  }

  sweep(now) {
    for (const key of [...this.hits.keys()]) this._prune(key, now);
  }
}

function sanitizeDevice(value) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 80);
  return s || '未知裝置';
}

/** 使用者自己取的名字(選填)。規則與前端 util.js 的 cleanName 相同,空字串代表沒有填。 */
export function sanitizeName(value) {
  const s = String(value ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, 20).join('').trim();
}

const optStr = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);
const optInt = (v) => (Number.isInteger(v) && v >= 0 && v < 1024 ? v : null);

/**
 * 只放行 WebRTC 需要的欄位,其他東西一律丟掉。
 *   gen      連線世代("我的 epoch.對方的 epoch"),用來丟棄過期的信令
 *   pc       第幾條 RTCPeerConnection(重建連線時遞增)
 *   restart  請 offerer 重新協商(ICE restart)
 */
export function sanitizeSignal(data) {
  if (!data || typeof data !== 'object') return null;
  const meta = {};
  if (typeof data.gen === 'string' && /^\d{1,6}\.\d{1,6}$/.test(data.gen)) meta.gen = data.gen;
  if (Number.isInteger(data.pc) && data.pc >= 0 && data.pc < 1_000_000) meta.pc = data.pc;

  if (data.sdp && typeof data.sdp === 'object') {
    const { type, sdp } = data.sdp;
    if (!['offer', 'answer'].includes(type) || typeof sdp !== 'string' || sdp.length > 30000) return null;
    return { ...meta, sdp: { type, sdp } };
  }
  if (data.candidate && typeof data.candidate === 'object') {
    const c = data.candidate;
    if (typeof c.candidate !== 'string' || c.candidate.length > 1000) return null;
    return {
      ...meta,
      candidate: {
        candidate: c.candidate,
        sdpMid: optStr(c.sdpMid, 64),
        sdpMLineIndex: optInt(c.sdpMLineIndex),
        usernameFragment: optStr(c.usernameFragment, 256),
      },
    };
  }
  if (data.restart === true) return { ...meta, restart: true };
  return null;
}

function tokenEquals(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const publicMember = (m) => ({
  memberId: m.id,
  name: m.name,
  device: m.device,
  seq: m.seq,
  epoch: m.epoch,
  online: Boolean(m.clientId),
});

export class SignalingHub {
  constructor({
    codeTtlSec = 300,
    joinMaxFailures = 10,
    joinFailureWindowSec = 600,
    createMax = 30,
    createWindowSec = 600,
    joinRequestTimeoutSec = 90,
    maxPendingPerRoom = 3,
    maxMembers = 6,
    memberGraceSec = 120,
    iceProvider = () => ({ iceServers: [], turnConfigured: false }),
    now = () => Date.now(),
  } = {}) {
    this.codeTtlMs = codeTtlSec * 1000;
    this.joinRequestTimeoutMs = joinRequestTimeoutSec * 1000;
    this.memberGraceMs = memberGraceSec * 1000;
    this.maxPending = maxPendingPerRoom;
    this.maxMembers = maxMembers;
    this.iceProvider = iceProvider;
    this.now = now;

    this.clients = new Map(); // clientId -> client
    this.rooms = new Map(); // roomId -> room
    this.codes = new Map(); // code -> roomId

    this.joinLimiter = new SlidingWindowLimiter({ max: joinMaxFailures, windowMs: joinFailureWindowSec * 1000 });
    this.createLimiter = new SlidingWindowLimiter({ max: createMax, windowMs: createWindowSec * 1000 });

    this.counters = { roomsCreated: 0, joinFailures: 0, approvals: 0, resumes: 0, signalsRelayed: 0 };
  }

  // ---------- 連線管理 ----------

  addClient({ id, ip, send }) {
    const client = { id, ip, send, roomId: null, memberId: null, pendingRoomId: null };
    this.clients.set(id, client);
    return client;
  }

  /** WebSocket 斷線:成員變成離線(保留寬限時間),等待中的加入要求直接取消。 */
  removeClient(id) {
    const c = this.clients.get(id);
    if (!c) return;
    this._cancelPending(c, 'disconnected');
    const { room, member } = this._membership(c);
    if (member) {
      member.clientId = null;
      member.offlineSince = this.now();
      this._broadcast(room, { type: 'member-offline', memberId: member.id }, member.id);
    }
    this.clients.delete(id);
  }

  handleMessage(id, msg) {
    const c = this.clients.get(id);
    if (!c) return;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return this._error(c, 'bad_message');
    switch (msg.type) {
      case 'create':
        return this._create(c, msg);
      case 'refresh-code':
        return this._refreshCode(c);
      case 'join':
        return this._join(c, msg);
      case 'cancel-join':
        return this._cancelPending(c, 'cancelled');
      case 'approve':
        return this._decide(c, msg, true);
      case 'reject':
        return this._decide(c, msg, false);
      case 'signal':
        return this._signal(c, msg);
      case 'resume':
        return this._resume(c, msg);
      case 'leave':
        return this._leave(c, 'left');
      case 'ping':
        return c.send({ type: 'pong', ts: msg.ts });
      default:
        return this._error(c, 'unknown_type');
    }
  }

  /** 定期呼叫:配對碼過期、加入要求逾時、離線太久的成員移出房間。 */
  sweep() {
    const now = this.now();
    for (const room of [...this.rooms.values()]) {
      if (room.code && room.codeExpiresAt <= now) {
        this._revokeCode(room);
        this._sendToHost(room, { type: 'code-expired', reason: 'timeout' });
      }
      for (const [peerId, p] of [...room.pending]) {
        if (now - p.requestedAt > this.joinRequestTimeoutMs) {
          room.pending.delete(peerId);
          this._rejectPending(peerId, 'timeout');
          this._sendToHost(room, { type: 'join-cancelled', peerId, reason: 'timeout' });
        }
      }
      for (const m of [...room.members.values()]) {
        if (!m.clientId && m.offlineSince != null && now - m.offlineSince > this.memberGraceMs) {
          this._removeMember(room, m, 'timeout');
        }
      }
    }
    this.joinLimiter.sweep(now);
    this.createLimiter.sweep(now);
  }

  publicStats() {
    let members = 0;
    for (const room of this.rooms.values()) members += room.members.size;
    return {
      clients: this.clients.size,
      rooms: this.rooms.size,
      members,
      activeCodes: this.codes.size,
      ...this.counters,
    };
  }

  // ---------- 各訊息處理 ----------

  _create(c, msg) {
    const now = this.now();
    if (this.createLimiter.isLimited(c.ip, now)) {
      return this._error(c, 'rate_limited', { retryAfterSec: this.createLimiter.retryAfterSec(c.ip, now) });
    }
    this.createLimiter.hit(c.ip, now);
    this._leave(c, 'left');

    const room = {
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      hostId: null,
      members: new Map(),
      pending: new Map(),
      code: null,
      codeExpiresAt: 0,
      nextSeq: 0,
      createdAt: now,
    };
    this.rooms.set(room.id, room);
    const host = this._addMember(room, c, msg.device, msg.name);
    room.hostId = host.id;
    this.counters.roomsCreated++;
    c.send(this._roomPayload('joined', room, host, { token: host.token }));
    this._issueCode(room);
  }

  _refreshCode(c) {
    const { room, member } = this._membership(c);
    if (!member || room.hostId !== member.id) return this._error(c, 'not_host');
    if (room.members.size >= this.maxMembers) return this._error(c, 'room_full');
    const now = this.now();
    if (this.createLimiter.isLimited(c.ip, now)) {
      return this._error(c, 'rate_limited', { retryAfterSec: this.createLimiter.retryAfterSec(c.ip, now) });
    }
    this.createLimiter.hit(c.ip, now);
    this._issueCode(room);
  }

  _join(c, msg) {
    const now = this.now();
    if (c.memberId) return this._error(c, 'already_in_room');
    this._cancelPending(c, 'cancelled');

    if (this.joinLimiter.isLimited(c.ip, now)) {
      return c.send({
        type: 'join-error',
        reason: 'too_many_attempts',
        retryAfterSec: this.joinLimiter.retryAfterSec(c.ip, now),
      });
    }

    const code = normalizeCode(msg.code);
    const roomId = code.length === CODE_LENGTH ? this.codes.get(code) : undefined;
    const room = roomId ? this.rooms.get(roomId) : undefined;

    // 不區分「不存在」與「已過期」,避免洩漏哪些配對碼曾經有效
    if (!room || room.codeExpiresAt <= now) {
      this.joinLimiter.hit(c.ip, now);
      this.counters.joinFailures++;
      return c.send({
        type: 'join-error',
        reason: 'invalid_or_expired',
        remainingAttempts: this.joinLimiter.remaining(c.ip, now),
      });
    }
    if (room.members.size >= this.maxMembers) return c.send({ type: 'join-error', reason: 'room_full' });
    if (room.pending.size >= this.maxPending) return c.send({ type: 'join-error', reason: 'room_busy' });

    const device = sanitizeDevice(msg.device);
    const name = sanitizeName(msg.name);
    room.pending.set(c.id, { requestedAt: now, device, name });
    c.pendingRoomId = room.id;
    this._sendToHost(room, { type: 'join-request', peerId: c.id, device, name });
    const host = room.members.get(room.hostId);
    c.send({ type: 'join-pending', hostDevice: host?.device ?? '', hostName: host?.name ?? '' });
  }

  _decide(c, msg, approve) {
    const { room, member } = this._membership(c);
    if (!member || room.hostId !== member.id) return this._error(c, 'not_host');
    const peerId = String(msg.peerId ?? '');
    const req = room.pending.get(peerId);
    if (!req) return this._error(c, 'no_such_request');
    room.pending.delete(peerId);

    const guest = this.clients.get(peerId);
    if (!guest) return;
    guest.pendingRoomId = null;

    if (!approve) return guest.send({ type: 'join-rejected', reason: 'host_rejected' });
    if (room.members.size >= this.maxMembers) return guest.send({ type: 'join-rejected', reason: 'room_full' });

    const newMember = this._addMember(room, guest, req.device, req.name);
    this.counters.approvals++;
    this._broadcast(room, { type: 'member-joined', member: publicMember(newMember) }, newMember.id);
    guest.send(this._roomPayload('joined', room, newMember, { token: newMember.token }));

    // 房間滿了:配對碼作廢,其他等待中的要求一律拒絕
    if (room.members.size >= this.maxMembers) {
      this._revokeCode(room);
      for (const pid of [...room.pending.keys()]) {
        room.pending.delete(pid);
        this._rejectPending(pid, 'room_full');
        c.send({ type: 'join-cancelled', peerId: pid, reason: 'room_full' });
      }
      c.send({ type: 'code-expired', reason: 'room_full' });
    }
  }

  _signal(c, msg) {
    const { room, member } = this._membership(c);
    if (!member) return this._error(c, 'not_in_room');
    const target = room.members.get(String(msg.to ?? ''));
    if (!target || target.id === member.id) return this._error(c, 'no_such_member');
    if (!target.clientId) return this._error(c, 'peer_offline', { to: target.id });
    const data = sanitizeSignal(msg.data);
    if (!data) return this._error(c, 'bad_signal');
    this.counters.signalsRelayed++;
    this._sendToMember(target, { type: 'signal', from: member.id, data });
  }

  /**
   * 重新加入:WebSocket 斷線後重連(fresh = false),或頁面重新整理後(fresh = true)。
   * token 錯誤時計入猜錯次數,避免被拿來暴力猜測。
   */
  _resume(c, msg) {
    if (c.memberId || c.pendingRoomId) return this._error(c, 'already_in_room');
    const now = this.now();
    if (this.joinLimiter.isLimited(c.ip, now)) return c.send({ type: 'resume-failed', reason: 'too_many_attempts' });

    const room = this.rooms.get(String(msg.roomId ?? ''));
    const member = room?.members.get(String(msg.memberId ?? ''));
    if (!member || !tokenEquals(member.token, msg.token)) {
      this.joinLimiter.hit(c.ip, now);
      return c.send({ type: 'resume-failed', reason: 'invalid' });
    }

    // 同一個成員已經有另一條連線(例如複製了分頁):舊的那條讓出來
    if (member.clientId && member.clientId !== c.id) {
      const old = this.clients.get(member.clientId);
      if (old) {
        old.roomId = null;
        old.memberId = null;
        old.send({ type: 'resume-failed', reason: 'replaced' });
      }
    }

    member.clientId = c.id;
    member.offlineSince = null;
    if (msg.fresh) member.epoch++;
    if (msg.device) member.device = sanitizeDevice(msg.device);
    if (msg.name != null) member.name = sanitizeName(msg.name);
    c.roomId = room.id;
    c.memberId = member.id;
    this.counters.resumes++;

    c.send(this._roomPayload('resumed', room, member, { fresh: Boolean(msg.fresh) }));
    this._broadcast(room, { type: 'member-online', member: publicMember(member) }, member.id);
    if (room.hostId === member.id) {
      this._sendCode(room);
      for (const [peerId, p] of room.pending) c.send({ type: 'join-request', peerId, device: p.device, name: p.name });
    }
  }

  _leave(c, reason) {
    this._cancelPending(c, 'cancelled');
    const { room, member } = this._membership(c);
    c.roomId = null;
    c.memberId = null;
    if (member) this._removeMember(room, member, reason);
  }

  // ---------- 成員 ----------

  _addMember(room, client, device, name) {
    const member = {
      id: crypto.randomUUID(),
      clientId: client.id,
      device: sanitizeDevice(device),
      name: sanitizeName(name),
      seq: room.nextSeq++,
      epoch: 1,
      token: crypto.randomBytes(24).toString('base64url'),
      offlineSince: null,
    };
    room.members.set(member.id, member);
    client.roomId = room.id;
    client.memberId = member.id;
    return member;
  }

  _removeMember(room, member, reason) {
    room.members.delete(member.id);
    const client = member.clientId ? this.clients.get(member.clientId) : null;
    if (client && client.memberId === member.id) {
      client.roomId = null;
      client.memberId = null;
    }
    if (room.members.size === 0) return this._closeRoom(room);
    this._broadcast(room, { type: 'member-left', memberId: member.id, reason });
    if (room.hostId === member.id) this._migrateHost(room);
  }

  /** 房主離開:交給目前在線、最早加入的成員(都不在線就交給最早加入的)。 */
  _migrateHost(room) {
    const next = [...room.members.values()].sort(
      (a, b) => Number(Boolean(b.clientId)) - Number(Boolean(a.clientId)) || a.seq - b.seq,
    )[0];
    room.hostId = next.id;
    this._broadcast(room, { type: 'host-changed', hostId: next.id });
    this._sendCode(room);
    for (const [peerId, p] of room.pending) {
      this._sendToHost(room, { type: 'join-request', peerId, device: p.device, name: p.name });
    }
  }

  _closeRoom(room) {
    for (const peerId of [...room.pending.keys()]) this._rejectPending(peerId, 'room_closed');
    room.pending.clear();
    this._revokeCode(room);
    this.rooms.delete(room.id);
  }

  // ---------- 工具 ----------

  _membership(c) {
    const room = c.roomId ? this.rooms.get(c.roomId) : undefined;
    const member = room?.members.get(c.memberId);
    if (!member || member.clientId !== c.id) return { room: undefined, member: undefined };
    return { room, member };
  }

  _roomPayload(type, room, member, extra = {}) {
    return {
      type,
      roomId: room.id,
      sessionId: room.sessionId,
      memberId: member.id,
      seq: member.seq,
      epoch: member.epoch,
      hostId: room.hostId,
      maxMembers: this.maxMembers,
      members: [...room.members.values()].map(publicMember),
      ...this.iceProvider(),
      ...extra,
    };
  }

  _cancelPending(c, reason) {
    if (!c.pendingRoomId) return;
    const room = this.rooms.get(c.pendingRoomId);
    c.pendingRoomId = null;
    if (room?.pending.delete(c.id)) this._sendToHost(room, { type: 'join-cancelled', peerId: c.id, reason });
  }

  _rejectPending(clientId, reason) {
    const client = this.clients.get(clientId);
    if (!client) return;
    client.pendingRoomId = null;
    client.send({ type: 'join-rejected', reason });
  }

  _issueCode(room) {
    this._revokeCode(room);
    let code;
    do code = generateCode();
    while (this.codes.has(code));
    room.code = code;
    room.codeExpiresAt = this.now() + this.codeTtlMs;
    this.codes.set(code, room.id);
    this._sendCode(room);
  }

  _sendCode(room) {
    if (!room.code) return;
    this._sendToHost(room, {
      type: 'room-created',
      code: room.code,
      expiresAt: room.codeExpiresAt,
      ttlSec: Math.max(0, Math.round((room.codeExpiresAt - this.now()) / 1000)),
    });
  }

  _revokeCode(room) {
    if (room.code) this.codes.delete(room.code);
    room.code = null;
    room.codeExpiresAt = 0;
  }

  _sendToMember(member, message) {
    if (member?.clientId) this.clients.get(member.clientId)?.send(message);
  }

  _sendToHost(room, message) {
    this._sendToMember(room.members.get(room.hostId), message);
  }

  _broadcast(room, message, exceptMemberId = null) {
    for (const m of room.members.values()) if (m.id !== exceptMemberId) this._sendToMember(m, message);
  }

  _error(c, reason, extra = {}) {
    c.send({ type: 'error', reason, ...extra });
  }
}
