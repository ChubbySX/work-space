'use strict';
// bridge-ledger.test.js — bridge.js 记账集成测试（token 环境变量 + ledger-engine 条件加载 + 记账路由）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./bridge.js');

function getPort(server) { return server.address().port; }

const LEDGER_ENGINE_PATH = path.resolve(__dirname, '..', '..', '..', '记账', 'ledger-engine.js');

// 每个写数据的测试用临时文件，绝不碰真实 ledger.json
function withTempData(fn) {
  return async () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bridge-ledger-'));
    const tmpData = path.join(tmpDir, 'ledger.json');
    process.env.LEDGER_DATA_PATH = tmpData;
    try { await fn(); }
    finally {
      delete process.env.LEDGER_DATA_PATH;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  };
}

// ── Task 2: token 环境变量 + 条件加载 ──

test('token from BRIDGE_TOKEN env overrides config token', async () => {
  process.env.BRIDGE_TOKEN = 'env-secret-token';
  const srv = startServer({ token: 'config-token', bindPort: 0 });
  const port = getPort(srv);
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer env-secret-token', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.notStrictEqual(r1.status, 401);
    const r2 = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer config-token', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.strictEqual(r2.status, 401);
  } finally {
    srv.close();
    delete process.env.BRIDGE_TOKEN;
  }
});

test('bridge starts without ledgerEnginePath (graceful degradation)', async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0 });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/info`);
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.ok(j.ips);
    assert.ok(j.port);
  } finally { srv.close(); }
});

test('bridge starts with invalid ledgerEnginePath (does not crash)', async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0, ledgerEnginePath: '/nonexistent/path.js' });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/info`);
    assert.strictEqual(r.status, 200);
  } finally { srv.close(); }
});

// ── Task 3: 记账路由 ──

test('POST /upload type=ledger creates a record', withTempData(async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0, ledgerEnginePath: LEDGER_ENGINE_PATH });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', record: { type: 'income', date: '2026-11-03', amount: 5000, category: '工资' } })
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.ok(j.ok);
    assert.ok(j.id);
    assert.strictEqual(j.record.type, 'income');
  } finally { srv.close(); }
}));

test('GET /ledger/results returns summarize', withTempData(async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0, ledgerEnginePath: LEDGER_ENGINE_PATH });
  const port = getPort(srv);
  try {
    await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', record: { type: 'income', date: '2026-11-03', amount: 5000 } })
    });
    // asOf 显式传 2026-11：否则默认取「当前月」，跨月后 current 变成空月份，断言必挂
    const r = await fetch(`http://127.0.0.1:${port}/ledger/results?asOf=2026-11-15`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.ok(j.monthly);
    assert.strictEqual(j.current.income, 5000);
  } finally { srv.close(); }
}));

test('GET /ledger/records filters by type', withTempData(async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0, ledgerEnginePath: LEDGER_ENGINE_PATH });
  const port = getPort(srv);
  try {
    await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', record: { type: 'income', date: '2026-11-03', amount: 1000 } })
    });
    await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', record: { type: 'expense', date: '2026-11-03', amount: 200 } })
    });
    const r = await fetch(`http://127.0.0.1:${port}/ledger/records?type=income`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 200);
    const arr = await r.json();
    assert.strictEqual(arr.length, 1);
    assert.strictEqual(arr[0].type, 'income');
  } finally { srv.close(); }
}));

test('ledger endpoints return 503 without ledgerEngine', async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0 });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/ledger/results`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 503);
  } finally { srv.close(); }
});

// ── Task 3: 记账图片上传 /ledgerimg ──

test('POST /upload type=ledger with data writes ledgerimg (not inbox) and returns file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bridge-ledgerimg-'));
  const photoB64 = Buffer.from('fake-png-bytes-0123456789').toString('base64');
  const srv = startServer({ token: 'test-token', bindPort: 0, uploadRoot: tmpDir });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', tag: '记账', name: 'photo.jpg', data: photoB64 })
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.ok(j.ok);
    assert.ok(j.id);
    assert.ok(j.file);
    assert.ok(j.file.startsWith('ledgerimg/'), `file should be under ledgerimg/, got ${j.file}`);
    // 图片真实落盘
    const diskPath = path.join(tmpDir, ...j.file.split('/'));
    assert.ok(fs.existsSync(diskPath));
    assert.strictEqual(fs.readFileSync(diskPath).toString(), 'fake-png-bytes-0123456789');
    // 不进相册队列（_inbox.json 不出现）
    assert.ok(!fs.existsSync(path.join(tmpDir, '_inbox.json')));
  } finally { srv.close(); try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('GET /ledgerimg?f= reads back the uploaded image', async () => {
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bridge-ledgerimg-'));
  const photoB64 = Buffer.from('hello-image-bytes').toString('base64');
  const srv = startServer({ token: 'test-token', bindPort: 0, uploadRoot: tmpDir });
  const port = getPort(srv);
  try {
    const up = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', tag: '记账', name: 'photo.jpg', data: photoB64 })
    });
    const j = await up.json();
    const fname = j.file.split('/')[1];
    const r = await fetch(`http://127.0.0.1:${port}/ledgerimg?f=${encodeURIComponent(fname)}`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 200);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.toString(), 'hello-image-bytes');
    assert.strictEqual(r.headers.get('content-type') || '', 'image/jpeg');
  } finally { srv.close(); try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('GET /ledgerimg?f= rejects path traversal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bridge-ledgerimg-'));
  const srv = startServer({ token: 'test-token', bindPort: 0, uploadRoot: tmpDir });
  const port = getPort(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/ledgerimg?f=${encodeURIComponent('../ledger.json')}`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 400);
  } finally { srv.close(); try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});
