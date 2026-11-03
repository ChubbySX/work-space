'use strict';
// bridge-ledger.test.js — bridge.js 记账集成测试（token 环境变量 + ledger-engine 条件加载 + 记账路由）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./bridge.js');

function getPort(server) { return server.address().port; }

const LEDGER_ENGINE_PATH = path.resolve(__dirname, '..', '..', '..', '记账', 'ledger-engine.js');
const DATA_PATH = path.join(path.dirname(LEDGER_ENGINE_PATH), 'data', 'ledger.json');

function withDataBackup(fn) {
  return async () => {
    let backed = false;
    if (fs.existsSync(DATA_PATH)) { fs.renameSync(DATA_PATH, DATA_PATH + '.test-backup'); backed = true; }
    try { await fn(); }
    finally {
      if (fs.existsSync(DATA_PATH)) { try { fs.unlinkSync(DATA_PATH); } catch {} }
      if (backed) { fs.renameSync(DATA_PATH + '.test-backup', DATA_PATH); }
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

test('POST /upload type=ledger creates a record', withDataBackup(async () => {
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

test('GET /ledger/results returns summarize', withDataBackup(async () => {
  const srv = startServer({ token: 'test-token', bindPort: 0, ledgerEnginePath: LEDGER_ENGINE_PATH });
  const port = getPort(srv);
  try {
    await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ledger', record: { type: 'income', date: '2026-11-03', amount: 5000 } })
    });
    const r = await fetch(`http://127.0.0.1:${port}/ledger/results`, {
      headers: { 'Authorization': 'Bearer test-token' }
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.ok(j.monthly);
    assert.strictEqual(j.current.income, 5000);
  } finally { srv.close(); }
}));

test('GET /ledger/records filters by type', withDataBackup(async () => {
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
