import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanName } from '../public/js/util.js';
import { computeRoomSas } from '../public/js/sas.js';
import { SignalingHub, sanitizeName } from '../server/signaling.js';

const ch = (code) => String.fromCharCode(code);

// ---------------------------------------------------------------------------
// 名字
// ---------------------------------------------------------------------------

test('名字:去掉控制字元、雙向文字控制字元與零寬空白,合併空白,最多 20 個字', () => {
  assert.equal(cleanName('  小明  '), '小明');
  assert.equal(cleanName(`小${ch(10)}明${ch(9)}的  手機`), '小明的 手機'); // 換行、Tab 刪掉,連續空白合併
  // U+202E 會讓後面的字反過來顯示(可以用來假冒別人的名字)
  assert.equal(cleanName(`Alice${ch(0x202e)}ecilA`), 'AliceecilA');
  assert.equal(cleanName(`A${ch(0x200b)}B${ch(0x2066)}C${ch(0xfeff)}`), 'ABC');
  assert.equal(cleanName('一二三四五六七八九十一二三四五六七八九十多出來的'), '一二三四五六七八九十一二三四五六七八九十');
  // 表情符號算一個字,不會被切成半個
  assert.equal([...cleanName('😀'.repeat(25))].length, 20);
  assert.equal(cleanName(null), '');
  assert.equal(cleanName(`${ch(0x202e)}  `), '');
});

test('名字:重複套用結果不變,前端與伺服器規則相同(驗證碼要靠這點)', () => {
  const samples = [
    '  小明  ',
    `Bob${ch(0x202e)}  的${ch(13)}${ch(10)}電腦`,
    `${'長'.repeat(19)} 尾巴`,
    'e' + ch(0x301) + ' café',
    `  ${'😀'.repeat(21)}`,
  ];
  for (const s of samples) {
    const once = cleanName(s);
    assert.equal(cleanName(once), once, `not idempotent: ${JSON.stringify(s)}`);
    assert.equal(sanitizeName(s), once, `server differs: ${JSON.stringify(s)}`);
  }
});

test('信令:名字跟著加入要求、成員列表與重新連線送出', () => {
  let now = 1_000_000;
  const hub = new SignalingHub({ now: () => now });
  const boxes = {};
  const connect = (id, ip) => {
    boxes[id] = [];
    hub.addClient({ id, ip, send: (m) => boxes[id].push(m) });
  };
  const last = (id, type) => [...boxes[id]].reverse().find((m) => m.type === type);

  connect('host', '10.0.0.1');
  hub.handleMessage('host', { type: 'create', device: 'Windows · Chrome', name: ' 小華 ' });
  const { code } = last('host', 'room-created');

  connect('guest', '10.0.0.2');
  hub.handleMessage('guest', { type: 'join', code, device: 'Android · Chrome', name: `小明${ch(0x202e)}` });
  const req = last('host', 'join-request');
  assert.equal(req.name, '小明');
  assert.equal(req.device, 'Android · Chrome');
  const pending = last('guest', 'join-pending');
  assert.equal(pending.hostName, '小華');

  hub.handleMessage('host', { type: 'approve', peerId: 'guest' });
  const joined = last('guest', 'joined');
  assert.deepEqual(joined.members.map((m) => m.name).sort(), ['小明', '小華']);
  assert.equal(last('host', 'member-joined').member.name, '小明');

  // 沒填名字的舊版客戶端:名字是空字串,畫面會改用裝置描述
  connect('old', '10.0.0.3');
  hub.handleMessage('old', { type: 'join', code, device: 'iPhone · Safari' });
  assert.equal(last('host', 'join-request').name, '');

  // 重新整理網頁後回到房間:名字可以更新
  hub.removeClient('guest');
  now += 1000;
  connect('guest2', '10.0.0.2');
  hub.handleMessage('guest2', {
    type: 'resume',
    roomId: joined.roomId,
    memberId: joined.memberId,
    token: joined.token,
    fresh: true,
    name: '小明 2',
  });
  assert.equal(last('host', 'member-online').member.name, '小明 2');
});

// ---------------------------------------------------------------------------
// 房間驗證碼
// ---------------------------------------------------------------------------

const dev = (n) => ({
  fingerprint: `sha-256 ${String(n).repeat(2)}:AA:BB`,
  key: `pubkey-${n}`,
  name: `裝置${n}`,
});

/** member 這台裝置算出來的房間驗證碼。view:這台看到的其他裝置(預設都是真的) */
function roomCodeAt(members, me, view = {}) {
  const entries = members.map((m) => (m === me ? dev(m) : (view[m] ?? dev(m))));
  return computeRoomSas(entries);
}

test('房間驗證碼:每台裝置算出同一組數字,與裝置順序無關', async () => {
  const members = [1, 2, 3, 4];
  const codes = await Promise.all(members.map((m) => roomCodeAt(members, m)));
  assert.equal(new Set(codes.map((c) => c.code)).size, 1);
  assert.match(codes[0].code, /^\d{3} \d{3}$/);

  const reversed = await computeRoomSas(members.map(dev).reverse());
  assert.equal(reversed.code, codes[0].code);

  // 兩台時就是一般的一對一核對
  const pair = await Promise.all([1, 2].map((m) => roomCodeAt([1, 2], m)));
  assert.equal(pair[0].code, pair[1].code);
  assert.notEqual(pair[0].code, codes[0].code);
});

test('房間驗證碼:任何一條連線被中間人換掉,至少一台的數字和其他人不同', async () => {
  const members = [1, 2, 3];
  const mitm = { fingerprint: 'sha-256 EE:EE:EE', key: 'pubkey-mitm', name: '裝置2' };

  // 1 和 2 之間被攔截:1 看到的「2」是假的(名字一樣,但指紋與公鑰是攻擊者的)
  const at1 = await roomCodeAt(members, 1, { 2: mitm });
  const at2 = await roomCodeAt(members, 2);
  const at3 = await roomCodeAt(members, 3);
  assert.notEqual(at1.code, at2.code);
  assert.equal(at2.code, at3.code); // 3 沒被攔截:和 2 一樣,但和 1 不一樣 → 對照時會發現

  // 攻擊者把「2」對 1 和 3 都換成同一個假的:1 和 3 一致,但 2 自己那筆是真的,所以 2 不同
  const at1b = await roomCodeAt(members, 1, { 2: mitm });
  const at3b = await roomCodeAt(members, 3, { 2: mitm });
  assert.equal(at1b.code, at3b.code);
  assert.notEqual(at2.code, at1b.code);

  // 只換公鑰(DTLS 沒被換)也會被發現
  const keyOnly = { ...dev(3), key: 'pubkey-mitm' };
  assert.notEqual((await roomCodeAt(members, 1, { 3: keyOnly })).code, at3.code);
});

test('房間驗證碼:名字被冒用、有新裝置加入時數字會改變', async () => {
  const members = [1, 2, 3];
  const base = await roomCodeAt(members, 1);
  // 伺服器把 2 的名字改成別人:看到假名字的那台和其他人不同
  const renamed = await roomCodeAt(members, 1, { 2: { ...dev(2), name: '房主' } });
  assert.notEqual(renamed.code, base.code);
  // 新裝置加入
  const grown = await roomCodeAt([1, 2, 3, 4], 1);
  assert.notEqual(grown.code, base.code);
  // 有裝置離開:剩下的資料是原本的子集合(畫面上維持「已核對」靠的是這點)
  const shrunk = await roomCodeAt([1, 2], 1);
  assert.ok(shrunk.lines.every((line) => base.lines.includes(line)));
  assert.equal(await computeRoomSas([]), null);
});
