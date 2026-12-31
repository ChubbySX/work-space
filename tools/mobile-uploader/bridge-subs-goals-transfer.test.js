'use strict';
// bridge-subs-goals-transfer.test.js — v2.6.0 新增三组路由的桥接测试
//   /subs（订阅管家）· /goals（储蓄目标）· /transfer（电脑互传）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'test-token';

function getPort(server) { return server.address().port; }

function withServer(fn) {
  return async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sgt-'));
    const uploadRoot = path.join(tmp, 'upload');
    fs.mkdirSync(uploadRoot, { recursive: true });
    const srv = startServer({
      token: TOKEN,
      bindPort: 0,
      sites: { p: { name: 'p', key: 'p', uploadRoot } }
    });
    const port = getPort(srv);
    const base = `http://127.0.0.1:${port}`;
    const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const get = (p) => fetch(base + p, { headers: H });
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body || {}) });
    const patch = (p, body) => fetch(base + p, { method: 'PATCH', headers: H, body: JSON.stringify(body || {}) });
    const del = (p) => fetch(base + p, { method: 'DELETE', headers: H });
    try { await fn({ get, post, patch, del, uploadRoot }); }
    finally {
      srv.close();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  };
}

// ── 订阅管家 ──

test('/subs: 新增 + 列出 + 改（取消续费）+ 删', withServer(async ({ get, post, patch, del }) => {
  const r1 = await post('/subs', { name: '网易云音乐', amount: 15, cycle: 'month', nextDate: '2027-01-05' });
  assert.strictEqual(r1.status, 200);
  const j1 = await r1.json();
  assert.strictEqual(j1.ok, true);
  assert.strictEqual(j1.item.name, '网易云音乐');
  assert.strictEqual(j1.item.amount, 15);
  assert.strictEqual(j1.item.active, true);
  const id = j1.item.id;

  const list = await (await get('/subs')).json();
  assert.strictEqual(list.items.length, 1);

  // 取消订阅 = active false
  const p = await patch('/subs/' + id, { active: false });
  const jp = await p.json();
  assert.strictEqual(jp.item.active, false);

  // 非法金额不创建
  const bad = await post('/subs', { name: 'x', amount: 0 });
  assert.strictEqual(bad.status, 400);

  const d = await del('/subs/' + id);
  assert.strictEqual(d.status, 200);
  const after = await (await get('/subs')).json();
  assert.strictEqual(after.items.length, 0);
}));

test('/subs: 无 token 401', withServer(async ({ get }) => {
  const base = (await get('/subs')).url.replace(/\/subs$/, '');
  const r = await fetch(base + '/subs');
  assert.strictEqual(r.status, 401);
}));

// ── 储蓄目标 ──

test('/goals: 新增 + 优先级归一 + 存入 + 流水', withServer(async ({ get, post, patch }) => {
  const a = await (await post('/goals', { name: '买相机', target: 5000, icon: '📷' })).json();
  const b = await (await post('/goals', { name: '攒钱旅行', target: 3000, icon: '✈️' })).json();
  assert.strictEqual(a.item.prio, 1);
  assert.strictEqual(b.item.prio, 2);

  // 存入 500
  const d = await (await post('/goals/' + a.item.id + '/deposit', { amount: 500 })).json();
  assert.strictEqual(d.goal.saved, 500);
  assert.strictEqual(d.logItem.amount, 500);

  const list = await (await get('/goals')).json();
  assert.strictEqual(list.items.find(x => x.id === a.item.id).saved, 500);
  assert.strictEqual(list.log.length, 1);

  // 改优先级：把旅行提到第 1
  await patch('/goals/' + b.item.id, { prio: 1 });
  const list2 = await (await get('/goals')).json();
  assert.strictEqual(list2.items[0].id, b.item.id);
  assert.strictEqual(list2.items[0].prio, 1);

  // 存入不能超过目标
  const d2 = await (await post('/goals/' + a.item.id + '/deposit', { amount: 99999 })).json();
  assert.strictEqual(d2.goal.saved, 5000);

  // 存入 0 或负数被拒
  const bad = await post('/goals/' + a.item.id + '/deposit', { amount: 0 });
  assert.strictEqual(bad.status, 400);
}));

test('/goals: 无 token 401', withServer(async ({ get }) => {
  const base = (await get('/goals')).url.replace(/\/goals$/, '');
  const r = await fetch(base + '/goals');
  assert.strictEqual(r.status, 401);
}));

// ── 电脑互传 ──

test('/transfer: 登记 + 列出 + 标记接收 + 删', withServer(async ({ get, post, del, uploadRoot }) => {
  const inboxDir = path.join(uploadRoot, 'transfer', 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, '周报.docx'), 'hello');

  const r = await (await post('/transfer', { dir: 'inbox', name: '周报.docx', size: 5, from: '电脑' })).json();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.item.name, '周报.docx');
  assert.strictEqual(r.item.received, false);

  const list = await (await get('/transfer')).json();
  assert.strictEqual(list.inbox.length, 1);
  assert.strictEqual(list.outbox.length, 0);

  const recv = await (await post('/transfer/recv', { id: r.item.id })).json();
  assert.strictEqual(recv.item.received, true);

  const d = await del('/transfer?dir=inbox&id=' + r.item.id);
  assert.strictEqual(d.status, 200);
  const list2 = await (await get('/transfer')).json();
  assert.strictEqual(list2.inbox.length, 0);
  assert.strictEqual(fs.existsSync(path.join(inboxDir, '周报.docx')), false);
}));

test('/transfer: 文件名消毒防路径穿越', withServer(async ({ post }) => {
  const r = await (await post('/transfer', { dir: 'outbox', name: '../../evil.txt', size: 1 })).json();
  assert.strictEqual(r.item.name, 'evil.txt');
}));
