import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  SignalingHub,
  SlidingWindowLimiter,
  codeEntropyBits,
  generateCode,
  normalizeCode,
  sanitizeSignal,
} from '../server/signaling.js';

function setup(opts = {}) {
  let now = 1_000_000;
  const hub = new SignalingHub({
    now: () => now,
    iceProvider: () => ({ iceServers: [{ urls: ['stun:example.org'] }], turnConfigured: false }),
    ...opts,
  });
  const inboxes = new Map();
  const connect = (id, ip = '10.0.0.1') => {
    const inbox = [];
    inboxes.set(id, inbox);
    hub.addClient({ id, ip, send: (m) => inbox.push(m) });
    return inbox;
  };
  const last = (inbox, type) => [...inbox].reverse().find((m) => m.type === type);
  const advance = (ms) => {
    now += ms;
  };
  return { hub, connect, last, advance };
}

/** 房主建立房間,依序讓 guests 加入並同意。回傳每個人的 inbox 與 memberId。 */
function room(ctx, guestIds = ['guest']) {
  const host = ctx.connect('host', '10.0.0.1');
  ctx.hub.handleMessage('host', { type: 'create', device: 'Windows · Chrome' });
  const { code } = ctx.last(host, 'room-created');
  const ids = { host: ctx.last(host, 'joined').memberId };
  const boxes = { host };
  guestIds.forEach((g, i) => {
    boxes[g] = ctx.connect(g, `10.0.1.${i + 1}`);
    ctx.hub.handleMessage(g, { type: 'join', code, device: `Android ${i}` });
    ctx.hub.handleMessage('host', { type: 'approve', peerId: g });
    ids[g] = ctx.last(boxes[g], 'joined').memberId;
  });
  return { boxes, ids, code };
}

test('配對碼:長度、字元集、正規化', () => {
  for (let i = 0; i < 200; i++) {
    const code = generateCode();
    assert.equal(code.length, CODE_LENGTH);
    for (const ch of code) assert.ok(CODE_ALPHABET.includes(ch));
  }
  assert.equal(normalizeCode(' abcd-efgh '), 'ABCDEFGH');
  assert.ok(codeEntropyBits() > 39);
});

test('完整配對流程:建立 → 加入 → 同意 → 依 memberId 轉送信令', () => {
  const ctx = setup();
  const host = ctx.connect('host');
  const guest = ctx.connect('guest', '10.0.0.2');

  ctx.hub.handleMessage('host', { type: 'create', device: 'Windows · Chrome' });
  const hj = ctx.last(host, 'joined');
  assert.equal(hj.seq, 0);
  assert.equal(hj.hostId, hj.memberId);
  assert.ok(hj.token.length >= 32);
  const created = ctx.last(host, 'room-created');
  assert.equal(created.code.length, CODE_LENGTH);
  assert.equal(created.ttlSec, 300);

  // 使用者輸入小寫加連字號也要能加入
  const typed = `${created.code.slice(0, 4).toLowerCase()}-${created.code.slice(4)}`;
  ctx.hub.handleMessage('guest', { type: 'join', code: typed, device: 'Android · Chrome' });
  const req = ctx.last(host, 'join-request');
  assert.equal(req.peerId, 'guest');
  assert.equal(req.device, 'Android · Chrome');
  assert.equal(ctx.last(guest, 'join-pending').hostDevice, 'Windows · Chrome');

  // 房主同意前,不能送信令
  ctx.hub.handleMessage('guest', { type: 'signal', to: hj.memberId, data: { candidate: { candidate: 'x' } } });
  assert.equal(ctx.last(guest, 'error').reason, 'not_in_room');

  ctx.hub.handleMessage('host', { type: 'approve', peerId: 'guest' });
  const gj = ctx.last(guest, 'joined');
  assert.equal(gj.sessionId, hj.sessionId);
  assert.equal(gj.seq, 1);
  assert.equal(gj.members.length, 2);
  assert.deepEqual(gj.iceServers, [{ urls: ['stun:example.org'] }]);
  const mj = ctx.last(host, 'member-joined');
  assert.equal(mj.member.memberId, gj.memberId);
  assert.equal(mj.member.device, 'Android · Chrome');
  // token 只給本人,不會出現在別人收到的成員資料裡
  assert.equal(mj.member.token, undefined);
  assert.ok(gj.members.every((m) => m.token === undefined));

  const offer = { gen: '1.1', pc: 1, sdp: { type: 'offer', sdp: 'v=0' } };
  ctx.hub.handleMessage('host', { type: 'signal', to: gj.memberId, data: offer });
  const sig = ctx.last(guest, 'signal');
  assert.equal(sig.from, hj.memberId);
  assert.deepEqual(sig.data, offer);
  ctx.hub.handleMessage('guest', { type: 'signal', to: hj.memberId, data: { sdp: { type: 'answer', sdp: 'v=0' } } });
  assert.equal(ctx.last(host, 'signal').data.sdp.type, 'answer');
});

test('多人房間:第三台加入時,舊成員都會收到通知', () => {
  const ctx = setup();
  const { boxes, ids } = room(ctx, ['a', 'b']);
  assert.equal(ctx.last(boxes.b, 'joined').members.length, 3);
  assert.equal(ctx.last(boxes.a, 'member-joined').member.memberId, ids.b);
  assert.equal(ctx.last(boxes.host, 'member-joined').member.memberId, ids.b);
  assert.equal(ctx.last(boxes.a, 'member-joined').member.seq, 2);
  // a 與 b 可以直接互送信令(mesh)
  ctx.hub.handleMessage('a', { type: 'signal', to: ids.b, data: { restart: true } });
  assert.equal(ctx.last(boxes.b, 'signal').from, ids.a);
});

test('房間人數上限:滿了之後配對碼作廢', () => {
  const ctx = setup({ maxMembers: 3 });
  const { boxes, code } = room(ctx, ['a', 'b']);
  assert.equal(ctx.last(boxes.host, 'code-expired').reason, 'room_full');
  const c = ctx.connect('c', '10.0.2.1');
  ctx.hub.handleMessage('c', { type: 'join', code });
  assert.equal(ctx.last(c, 'join-error').reason, 'invalid_or_expired');
  ctx.hub.handleMessage('host', { type: 'refresh-code' });
  assert.equal(ctx.last(boxes.host, 'error').reason, 'room_full');
});

test('房主拒絕', () => {
  const ctx = setup();
  const host = ctx.connect('host');
  const guest = ctx.connect('guest', '10.0.0.2');
  ctx.hub.handleMessage('host', { type: 'create' });
  ctx.hub.handleMessage('guest', { type: 'join', code: ctx.last(host, 'room-created').code });
  ctx.hub.handleMessage('host', { type: 'reject', peerId: 'guest' });
  assert.equal(ctx.last(guest, 'join-rejected').reason, 'host_rejected');
  assert.equal(ctx.hub.clients.get('guest').memberId, null);
  assert.equal(ctx.hub.clients.get('guest').pendingRoomId, null);
});

test('只有房主能同意 / 拒絕', () => {
  const ctx = setup();
  const { boxes, code } = room(ctx, ['a']);
  const b = ctx.connect('b', '10.0.2.1');
  ctx.hub.handleMessage('b', { type: 'join', code });
  ctx.hub.handleMessage('a', { type: 'approve', peerId: 'b' });
  assert.equal(ctx.last(boxes.a, 'error').reason, 'not_host');
  assert.equal(ctx.last(b, 'joined'), undefined);
});

test('配對碼過期', () => {
  const ctx = setup({ codeTtlSec: 60 });
  const host = ctx.connect('host');
  const guest = ctx.connect('guest', '10.0.0.2');
  ctx.hub.handleMessage('host', { type: 'create' });
  const { code } = ctx.last(host, 'room-created');

  ctx.advance(61_000);
  ctx.hub.handleMessage('guest', { type: 'join', code });
  assert.equal(ctx.last(guest, 'join-error').reason, 'invalid_or_expired');

  ctx.hub.sweep();
  assert.ok(ctx.last(host, 'code-expired'));
  assert.equal(ctx.hub.codes.size, 0);

  // 重新產生後可以加入
  ctx.hub.handleMessage('host', { type: 'refresh-code' });
  const fresh = ctx.last(host, 'room-created').code;
  assert.notEqual(fresh, code);
  ctx.hub.handleMessage('guest', { type: 'join', code: fresh });
  assert.ok(ctx.last(host, 'join-request'));
});

test('猜錯次數限制:同一個 IP 超過上限就封鎖,其他 IP 不受影響', () => {
  const ctx = setup({ joinMaxFailures: 5, joinFailureWindowSec: 600 });
  const host = ctx.connect('host', '10.0.0.1');
  const attacker = ctx.connect('attacker', '203.0.113.9');
  const friend = ctx.connect('friend', '10.0.0.2');
  ctx.hub.handleMessage('host', { type: 'create' });
  const { code } = ctx.last(host, 'room-created');

  for (let i = 0; i < 5; i++) {
    ctx.hub.handleMessage('attacker', { type: 'join', code: 'ZZZZZZZZ' });
    assert.equal(ctx.last(attacker, 'join-error').remainingAttempts, 4 - i);
  }
  // 就算這次猜對也一樣被擋
  ctx.hub.handleMessage('attacker', { type: 'join', code });
  const blocked = ctx.last(attacker, 'join-error');
  assert.equal(blocked.reason, 'too_many_attempts');
  assert.ok(blocked.retryAfterSec > 0 && blocked.retryAfterSec <= 600);

  ctx.hub.handleMessage('friend', { type: 'join', code });
  assert.ok(ctx.last(friend, 'join-pending'));

  // 時間窗過了就解除
  ctx.advance(601_000);
  ctx.hub.handleMessage('attacker', { type: 'join', code: 'ZZZZZZZZ' });
  assert.equal(ctx.last(attacker, 'join-error').reason, 'invalid_or_expired');
});

test('加入要求逾時會自動拒絕', () => {
  const ctx = setup({ joinRequestTimeoutSec: 30 });
  const host = ctx.connect('host');
  const guest = ctx.connect('guest', '10.0.0.2');
  ctx.hub.handleMessage('host', { type: 'create' });
  ctx.hub.handleMessage('guest', { type: 'join', code: ctx.last(host, 'room-created').code });
  ctx.advance(31_000);
  ctx.hub.sweep();
  assert.equal(ctx.last(guest, 'join-rejected').reason, 'timeout');
  assert.equal(ctx.last(host, 'join-cancelled').peerId, 'guest');
});

test('同時有多個加入要求:可以逐一同意', () => {
  const ctx = setup();
  const host = ctx.connect('host');
  const a = ctx.connect('a', '10.0.0.2');
  const b = ctx.connect('b', '10.0.0.3');
  ctx.hub.handleMessage('host', { type: 'create' });
  const { code } = ctx.last(host, 'room-created');
  ctx.hub.handleMessage('a', { type: 'join', code });
  ctx.hub.handleMessage('b', { type: 'join', code });
  ctx.hub.handleMessage('host', { type: 'approve', peerId: 'a' });
  ctx.hub.handleMessage('host', { type: 'approve', peerId: 'b' });
  assert.ok(ctx.last(a, 'joined'));
  assert.equal(ctx.last(b, 'joined').members.length, 3);
});

test('斷線重連:WebSocket 斷掉後用 token 回到房間', () => {
  const ctx = setup();
  const { boxes, ids } = room(ctx, ['guest']);
  const token = ctx.last(boxes.guest, 'joined').token;
  const roomId = ctx.last(boxes.guest, 'joined').roomId;

  ctx.hub.removeClient('guest');
  assert.equal(ctx.last(boxes.host, 'member-offline').memberId, ids.guest);
  assert.equal(ctx.hub.rooms.size, 1);

  // 對離線成員送信令 → 告知對方離線
  ctx.hub.handleMessage('host', { type: 'signal', to: ids.guest, data: { restart: true } });
  assert.equal(ctx.last(boxes.host, 'error').reason, 'peer_offline');

  const again = ctx.connect('guest2', '10.0.1.1');
  ctx.hub.handleMessage('guest2', { type: 'resume', roomId, memberId: ids.guest, token, fresh: false });
  const resumed = ctx.last(again, 'resumed');
  assert.equal(resumed.memberId, ids.guest);
  assert.equal(resumed.epoch, 1);
  const online = ctx.last(boxes.host, 'member-online');
  assert.equal(online.member.memberId, ids.guest);
  assert.equal(online.member.epoch, 1);

  // 重新整理網頁(fresh)→ epoch + 1,其他人要重建連線
  ctx.hub.removeClient('guest2');
  const third = ctx.connect('guest3', '10.0.1.1');
  ctx.hub.handleMessage('guest3', { type: 'resume', roomId, memberId: ids.guest, token, fresh: true });
  assert.equal(ctx.last(third, 'resumed').epoch, 2);
  assert.equal(ctx.last(boxes.host, 'member-online').member.epoch, 2);
});

test('斷線重連:token 錯誤會被拒絕並計入猜錯次數', () => {
  const ctx = setup({ joinMaxFailures: 3 });
  const { boxes, ids } = room(ctx, ['guest']);
  const roomId = ctx.last(boxes.guest, 'joined').roomId;
  const evil = ctx.connect('evil', '203.0.113.5');
  for (let i = 0; i < 3; i++) {
    ctx.hub.handleMessage('evil', { type: 'resume', roomId, memberId: ids.guest, token: 'nope' });
    assert.equal(ctx.last(evil, 'resume-failed').reason, 'invalid');
  }
  const token = ctx.last(boxes.guest, 'joined').token;
  ctx.hub.handleMessage('evil', { type: 'resume', roomId, memberId: ids.guest, token });
  assert.equal(ctx.last(evil, 'resume-failed').reason, 'too_many_attempts');
});

test('斷線太久會被移出房間', () => {
  const ctx = setup({ memberGraceSec: 60 });
  const { boxes, ids } = room(ctx, ['guest']);
  ctx.hub.removeClient('guest');
  ctx.advance(30_000);
  ctx.hub.sweep();
  assert.equal(ctx.last(boxes.host, 'member-left'), undefined);
  ctx.advance(31_000);
  ctx.hub.sweep();
  const left = ctx.last(boxes.host, 'member-left');
  assert.equal(left.memberId, ids.guest);
  assert.equal(left.reason, 'timeout');
});

test('房主離開:房主身分交給最早加入的在線成員', () => {
  const ctx = setup();
  const { boxes, ids, code } = room(ctx, ['a', 'b']);
  const c = ctx.connect('c', '10.0.3.1');
  ctx.hub.handleMessage('c', { type: 'join', code });

  ctx.hub.removeClient('a'); // a 離線,不應該被選為新房主
  ctx.hub.handleMessage('host', { type: 'leave' });
  assert.equal(ctx.last(boxes.b, 'member-left').memberId, ids.host);
  assert.equal(ctx.last(boxes.b, 'host-changed').hostId, ids.b);
  // 新房主拿到配對碼與還在等待的加入要求
  assert.equal(ctx.last(boxes.b, 'room-created').code, code);
  assert.equal(ctx.last(boxes.b, 'join-request').peerId, 'c');
  ctx.hub.handleMessage('b', { type: 'approve', peerId: 'c' });
  assert.ok(ctx.last(c, 'joined'));
});

test('最後一個人離開時房間關閉,等待中的要求被拒絕', () => {
  const ctx = setup();
  const { boxes, code } = room(ctx, ['guest']);
  const late = ctx.connect('late', '10.0.4.1');
  ctx.hub.handleMessage('late', { type: 'join', code });
  ctx.hub.handleMessage('guest', { type: 'leave' });
  assert.equal(ctx.last(boxes.host, 'member-left').reason, 'left');
  ctx.hub.handleMessage('host', { type: 'leave' });
  assert.equal(ctx.hub.rooms.size, 0);
  assert.equal(ctx.hub.codes.size, 0);
  assert.equal(ctx.last(late, 'join-rejected').reason, 'room_closed');
});

test('信令內容白名單:只轉送 SDP / ICE 需要的欄位', () => {
  assert.equal(sanitizeSignal({ text: 'hello' }), null);
  assert.equal(sanitizeSignal({ sdp: { type: 'pranswer', sdp: 'x' } }), null);
  assert.deepEqual(sanitizeSignal({ sdp: { type: 'offer', sdp: 'v=0', extra: 1 } }), {
    sdp: { type: 'offer', sdp: 'v=0' },
  });
  assert.deepEqual(
    sanitizeSignal({
      gen: '2.1',
      pc: 3,
      candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0, evil: '<x>' },
    }),
    {
      gen: '2.1',
      pc: 3,
      candidate: {
        candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: null,
      },
    },
  );
  assert.deepEqual(sanitizeSignal({ restart: true, gen: '<script>' }), { restart: true });
  assert.equal(sanitizeSignal({ restart: 'yes' }), null);
});

test('SlidingWindowLimiter', () => {
  const l = new SlidingWindowLimiter({ max: 2, windowMs: 1000 });
  l.hit('a', 0);
  l.hit('a', 500);
  assert.ok(l.isLimited('a', 900));
  assert.equal(l.retryAfterSec('a', 900), 1);
  assert.ok(!l.isLimited('a', 1001));
  assert.equal(l.remaining('a', 1600), 2);
});
