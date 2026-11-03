'use strict';
// bridge-ledger.test.js — bridge.js 记账集成测试（token 环境变量 + ledger-engine 条件加载 + 记账路由）
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./bridge.js');

function getPort(server) { return server.address().port; }

// ── Task 2: token 环境变量 + 条件加载 ──

test('token from BRIDGE_TOKEN env overrides config token', async () => {
  process.env.BRIDGE_TOKEN = 'env-secret-token';
  const srv = startServer({ token: 'config-token', bindPort: 0 });
  const port = getPort(srv);
  try {
    // env-token should be accepted (not 401)
    const r1 = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer env-secret-token', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.notStrictEqual(r1.status, 401);
    // config-token should be rejected (401)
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
