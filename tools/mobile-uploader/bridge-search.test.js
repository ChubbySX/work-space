'use strict';
// bridge-search.test.js — v2.5.0 全局搜索（GET /search）与 search-logic.js
//
// 分两层测：
//   1. 纯逻辑层（search-logic.js）：直接构造数组，不碰文件系统，跑得快也不会因本机数据变红。
//   2. 路由层（startServer）：准备临时站点目录 + 临时账本，确认六组都真读到了数据、
//      鉴权生效、相册不受 /album/timeline 的 200 上限影响。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startServer } = require('./bridge.js');
const L = require('./search-logic');

const TOKEN = 'search-token';

// ---------- 纯逻辑层 ----------

test('dayKeyLocal 用本地日历日，不因时区把「晚上」算成第二天', () => {
  // 本地 2026-12-25 23:30 必须仍然是 12-25。若误用 toISOString（UTC），
  // 东八区会算成 12-25T15:30Z 之后 → 日期仍是 25，但在更西的时区就会变成 26。
  const d = new Date(2026, 11, 25, 23, 30, 0);
  assert.strictEqual(L.dayKeyLocal(d.getTime()), '2026-12-25');
  assert.strictEqual(L.dayKeyLocal(new Date(2026, 0, 1, 0, 0, 0).getTime()), '2026-01-01');
});

test('dayKeyOf 同时接受 YYYY-MM-DD 与 ISO 时间戳', () => {
  assert.strictEqual(L.dayKeyOf('2026-12-25'), '2026-12-25');
  assert.strictEqual(L.dayKeyOf('2026-12-25T10:00:00Z').length, 10);
  assert.strictEqual(L.dayKeyOf(''), '');
  assert.strictEqual(L.dayKeyOf(null), '');
  assert.strictEqual(L.dayKeyOf('不是日期'), '');
});

test('makeRange 两端包含，只给一端时另一端开放', () => {
  const r = L.makeRange('2026-12-01', '2026-12-25');
  assert.strictEqual(L.inRange('2026-12-01', r), true, '起始日应包含');
  assert.strictEqual(L.inRange('2026-12-25', r), true, '结束日应包含');
  assert.strictEqual(L.inRange('2026-11-30', r), false);
  assert.strictEqual(L.inRange('2026-12-26', r), false);
  assert.strictEqual(L.makeRange('', ''), null, '都不给=不限');
  const onlyFrom = L.makeRange('2026-12-01', '');
  assert.strictEqual(L.inRange('2030-01-01', onlyFrom), true);
});

test('没有时间戳的条目在设了范围时不出现', () => {
  const r = L.makeRange('2026-01-01', '2026-12-31');
  const data = { chat: [{ role: 'assistant', content: '海边', ts: '' }] };
  const out = L.aggregate(data, '海边', { range: r });
  assert.strictEqual(out.groups.chat.length, 0, '无法证明落在范围内就不返回');
});

test('空查询与超长查询都拒绝', () => {
  assert.strictEqual(L.aggregate({}, '').ok, false);
  assert.strictEqual(L.aggregate({}, '   ').ok, false);
  assert.strictEqual(L.aggregate({}, 'x'.repeat(L.MAX_QUERY_LEN + 1)).ok, false);
});

test('匹配不区分大小写，中文子串能命中', () => {
  const data = { todo: [{ id: 't1', text: 'Buy Coffee beans', createdAt: '2026-12-01T00:00:00Z' }] };
  assert.strictEqual(L.aggregate(data, 'COFFEE').groups.todo.length, 1);
  const data2 = { todo: [{ id: 't2', text: '买咖啡豆', createdAt: '2026-12-01T00:00:00Z' }] };
  assert.strictEqual(L.aggregate(data2, '咖啡').groups.todo.length, 1);
});

test('记账：item 物品名、category 分类、note 备注三个字段都能命中', () => {
  // 这条用例是真机验证时补的：早期只搜 category + note，
  // 「十周年折现」这种只写在 item 上的记录一条都搜不到。
  const data = {
    ledger: [
      { id: 'a1', type: 'installment', date: '2026-10-01', total: 5000, periods: 10, category: '上缴', item: '十周年折现', paidMonths: ['2026-11'] },
      { id: 'a2', type: 'income', date: '2026-11-01', amount: 2000, category: '生活费', item: '生活费' },
      { id: 'a3', type: 'expense', date: '2026-11-02', amount: 38.5, category: '餐饮', item: '海底捞', note: '和朋友一起吃' },
    ],
  };
  assert.strictEqual(L.aggregate(data, '十周年').groups.ledger.length, 1, '按 item');
  assert.strictEqual(L.aggregate(data, '生活费').groups.ledger.length, 1, '按 category 与 item 同名');
  assert.strictEqual(L.aggregate(data, '餐饮').groups.ledger.length, 1, '按 category');
  assert.strictEqual(L.aggregate(data, '朋友').groups.ledger.length, 1, '按 note');
  assert.strictEqual(L.aggregate(data, '海底捞').groups.ledger[0].title, '海底捞', '标题优先用物品名');
  // 分期用 total 作金额，收入/消费用 amount
  const inst = L.aggregate(data, '十周年').groups.ledger[0];
  assert.strictEqual(inst.amount, 5000);
  const inc = L.aggregate(data, '生活费').groups.ledger[0];
  assert.strictEqual(inc.type, 'income');
});

test('六个模块各自能命中，且字段齐全（module/id/title/snippet/ts）', () => {
  const data = {
    chat: [{ role: 'me', content: '周末去海边', ts: '2026-12-20T10:00:00Z' }],
    ledger: [{ id: 'l1', type: 'expense', date: '2026-12-21', amount: 38.5, category: '餐饮', note: '海边烧烤' }],
    todo: [{ id: 't1', text: '订海边民宿', done: false, createdAt: '2026-12-22T08:00:00Z' }],
    kit: [{ id: 'k1', title: '海边装备', kind: 'other', fields: { note: '泳衣' }, createdAt: '2026-12-23T08:00:00Z' }],
    trash: [{ id: 'x1', name: '海边.jpg', album: '旅行', deletedAt: '2026-12-24T08:00:00Z' }],
    album: [{ album: '旅行', name: '海边日落.jpg', base: '海边日落', caption: '海边的日落 #海边旅行', mtime: Date.parse('2026-12-25T08:00:00Z') }],
  };
  const r = L.aggregate(data, '海边');
  assert.strictEqual(r.ok, true);
  for (const k of ['chat', 'ledger', 'todo', 'kit', 'trash', 'album']) {
    assert.strictEqual(r.groups[k].length, 1, k + ' 应命中 1 条');
    const it = r.groups[k][0];
    for (const f of ['module', 'id', 'title', 'snippet', 'ts', 'day']) {
      assert.ok(it[f] !== undefined, k + ' 缺少字段 ' + f);
    }
    assert.strictEqual(it.module, k);
  }
  assert.strictEqual(r.total, 6);
});

test('相册：配文、相册名、文件名三种都能命中', () => {
  const photos = [
    { album: '旅行', name: 'IMG_001.jpg', base: 'IMG_001', caption: '海边的日落 #海边旅行', mtime: 1766500000000 },
    { album: '日常', name: '早餐.jpg', base: '早餐', caption: '', mtime: 1766500000001 },
  ];
  assert.strictEqual(L.aggregate({ album: photos }, '日落').groups.album.length, 1, '按配文');
  assert.strictEqual(L.aggregate({ album: photos }, '#海边旅行').groups.album.length, 1, '按标签');
  assert.strictEqual(L.aggregate({ album: photos }, '日常').groups.album.length, 1, '按相册名');
  assert.strictEqual(L.aggregate({ album: photos }, 'IMG_001').groups.album.length, 1, '按文件名');
  assert.strictEqual(L.aggregate({ album: photos }, '不存在').groups.album.length, 0);
});

test('相册：时间范围按 mtime 折算本地日', () => {
  const photos = [
    { album: 'A', name: 'a.jpg', base: 'a', caption: '海边', mtime: new Date(2026, 11, 25, 12, 0, 0).getTime() },
    { album: 'A', name: 'b.jpg', base: 'b', caption: '海边', mtime: new Date(2026, 10, 1, 12, 0, 0).getTime() },
  ];
  const r = L.aggregate({ album: photos }, '海边', { range: L.makeRange('2026-12-01', '2026-12-31') });
  assert.strictEqual(r.groups.album.length, 1);
  assert.strictEqual(r.groups.album[0].name, 'a.jpg');
});

test('聊天里的钱包卡按「转账/红包」参与匹配', () => {
  const data = {
    chat: [
      { role: 'me', ts: '2026-12-20T10:00:00Z', wallet: { kind: 'hongbao', note: '新年快乐', amount: 66 } },
      { role: 'me', ts: '2026-12-20T11:00:00Z', wallet: { kind: 'transfer', note: '房租', amount: 3000 } },
    ],
  };
  assert.strictEqual(L.aggregate(data, '红包').groups.chat.length, 1);
  assert.strictEqual(L.aggregate(data, '转账').groups.chat.length, 1);
  assert.strictEqual(L.aggregate(data, '新年').groups.chat.length, 1);
});

test('每模块封顶，且截断标记为 true', () => {
  const todos = [];
  for (let i = 0; i < 30; i++) {
    todos.push({ id: 't' + i, text: '海边' + i, createdAt: '2026-12-01T00:00:' + String(i).padStart(2, '0') + 'Z' });
  }
  const r = L.aggregate({ todo: todos }, '海边', { limit: 5 });
  assert.strictEqual(r.groups.todo.length, 5);
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(r.total, 5, 'total 必须与削完之后的实际条数一致');
});

test('按时间倒序返回', () => {
  const todos = [
    { id: 'a', text: '海边', createdAt: '2026-12-01T00:00:00Z' },
    { id: 'b', text: '海边', createdAt: '2026-12-10T00:00:00Z' },
  ];
  const r = L.aggregate({ todo: todos }, '海边');
  assert.strictEqual(r.groups.todo[0].id, 'b');
  assert.strictEqual(r.groups.todo[1].id, 'a');
});

test('缺模块时按空处理，不抛异常', () => {
  const r = L.aggregate({}, '海边');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.total, 0);
  assert.strictEqual(L.aggregate({ chat: null, ledger: '不是数组' }, '海边').ok, true);
});

test('snip 命中位置居中，两端加省略号', () => {
  const long = 'A'.repeat(200) + '海边' + 'B'.repeat(200);
  const s = L.snip(long, '海边', 10);
  assert.ok(s.includes('海边'));
  assert.ok(s.startsWith('…') && s.endsWith('…'));
  assert.ok(s.length < long.length);
});

// ---------- 路由层 ----------

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-search-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  const albumsDir = path.join(siteRoot, 'content', 'daily');
  fs.mkdirSync(path.join(albumsDir, '旅行'), { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  // 一个带配文的照片
  fs.writeFileSync(path.join(albumsDir, '旅行', '海边日落.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  fs.writeFileSync(path.join(albumsDir, '旅行', '海边日落.txt'), '海边的日落 #海边旅行', 'utf8');
  // 待办 / 速查卡
  fs.writeFileSync(path.join(uploadRoot, '_todo.json'), JSON.stringify([
    { id: 'todo-a1', text: '订海边民宿', done: false, due: '', createdAt: '2026-12-22T08:00:00Z' },
  ]), 'utf8');
  fs.writeFileSync(path.join(uploadRoot, '_kit.json'), JSON.stringify([
    { id: 'kit-a1', title: '海边装备', kind: 'other', fields: { note: '泳衣' }, createdAt: '2026-12-23T08:00:00Z' },
  ]), 'utf8');
  const cfg = {
    token: TOKEN, bindPort: 0, defaultSite: 'personal',
    sites: {
      personal: {
        key: 'personal', name: '测试站', siteRoot, uploadRoot,
        albumsMode: 'dirs', albumsDir: 'content/daily', thumbsDir: 'content/.thumbs',
        fixedTags: ['作品'],
      },
    },
  };
  return { tmp, siteRoot, uploadRoot, cfg };
}

function get(port, p, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /search 需要鉴权', async () => {
  const f = makeFixture();
  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const r = await get(srv.address().port, '/search?q=' + encodeURIComponent('海边'), '');
    assert.strictEqual(r.status, 401);
  } finally { srv.close(); }
});

test('GET /search 返回五组本地数据（聊天组因无 8392 为空但不报错）', async () => {
  const f = makeFixture();
  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const r = await get(srv.address().port, '/search?q=' + encodeURIComponent('海边'), TOKEN);
    assert.strictEqual(r.status, 200);
    const j = JSON.parse(r.body);
    assert.strictEqual(j.ok, true);
    assert.ok(Array.isArray(j.groups.chat), '聊天组即使取不到也必须是数组');
    assert.strictEqual(j.groups.todo.length, 1);
    assert.strictEqual(j.groups.kit.length, 1);
    assert.strictEqual(j.groups.album.length, 1);
    assert.strictEqual(j.groups.album[0].album, '旅行');
  } finally { srv.close(); }
});

test('GET /search 空查询返回 400', async () => {
  const f = makeFixture();
  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const r = await get(srv.address().port, '/search?q=', TOKEN);
    assert.strictEqual(r.status, 400);
  } finally { srv.close(); }
});

test('相册搜索不受 /album/timeline 的 200 张上限影响', async () => {
  const f = makeFixture();
  const dir = path.join(f.siteRoot, 'content', 'daily', '海量');
  fs.mkdirSync(dir, { recursive: true });
  // 造 260 张，其中 200 张更新的排前面，最老的那张（海边-最早）会落到 timeline 的 200 之外
  for (let i = 0; i < 260; i++) {
    fs.writeFileSync(path.join(dir, 'p' + i + '.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  }
  const oldest = path.join(dir, '海边最早.jpg');
  fs.writeFileSync(oldest, Buffer.from([0xff, 0xd8, 0xff]));
  fs.writeFileSync(path.join(dir, '海边最早.txt'), '海边最早的一张', 'utf8');
  const past = new Date(Date.now() - 400 * 86400 * 1000);
  fs.utimesSync(oldest, past, past);

  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const port = srv.address().port;
    // timeline 只给 200 张，里面没有最老那张
    const tl = JSON.parse((await get(port, '/album/timeline?limit=200', TOKEN)).body);
    assert.strictEqual(tl.photos.length, 200);
    assert.ok(!tl.photos.some((p) => p.name === '海边最早.jpg'), '前提：它确实在 200 之外');
    // 但搜索能搜到
    const s = JSON.parse((await get(port, '/search?q=' + encodeURIComponent('海边最早'), TOKEN)).body);
    assert.ok(s.groups.album.some((p) => p.name === '海边最早.jpg'), '搜索必须突破 200 上限');
  } finally { srv.close(); }
});

test('GET /search 支持 from/to 时间范围', async () => {
  const f = makeFixture();
  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const port = srv.address().port;
    const inRange = JSON.parse((await get(port,
      '/search?q=' + encodeURIComponent('海边') + '&from=2026-12-22&to=2026-12-22', TOKEN)).body);
    assert.strictEqual(inRange.groups.todo.length, 1, '当天应包含');
    const outRange = JSON.parse((await get(port,
      '/search?q=' + encodeURIComponent('海边') + '&from=2026-12-23&to=2026-12-31', TOKEN)).body);
    assert.strictEqual(outRange.groups.todo.length, 0, '范围外应为 0');
  } finally { srv.close(); }
});

test('回收站里的条目能被搜到', async () => {
  const f = makeFixture();
  // 手工造一个回收站条目：trash-store 的目录结构是 <uploadRoot>/.trash/<id>/meta.json + 文件
  // （注意是点开头的 .trash，不是 _trash——trashRoot() 里写死的是 ".trash"）
  const id = 'abc123def456';
  const dir = path.join(f.uploadRoot, '.trash', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '海边合影.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id, name: '海边合影.jpg', album: '旅行', site: 'personal',
    deletedAt: '2026-12-24T08:00:00Z',
    expireAt: new Date(Date.now() + 86400 * 1000).toISOString(),
    origin: 'album', size: 3, inboxRecord: null,
  }), 'utf8');
  const srv = startServer(f.cfg);
  await new Promise((r) => srv.once('listening', r));
  try {
    const j = JSON.parse((await get(srv.address().port, '/search?q=' + encodeURIComponent('海边合影'), TOKEN)).body);
    assert.strictEqual(j.groups.trash.length, 1);
    assert.strictEqual(j.groups.trash[0].album, '旅行');
  } finally { srv.close(); }
});
