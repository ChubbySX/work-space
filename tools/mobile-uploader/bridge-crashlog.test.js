'use strict';
// bridge-crashlog.test.js — 崩溃日志上传端点：POST /crashlog（base64 → 独立目录，不进相册队列）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'crash-test-token';

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-crash-'));
  const uploadRoot = path.join(tmp, 'up');
  const crashLogDir = path.join(tmp, 'crashlogs');
  fs.mkdirSync(uploadRoot, { recursive: true });
  fs.mkdirSync(crashLogDir, { recursive: true });
  const cfg = {
    token: TOKEN,
    bindPort: 0,
    defaultSite: 'personal',
    crashLogDir,
    sites: {
      personal: { name: '测试站', siteRoot: path.join(tmp, 'site'), uploadRoot, albumsMode: 'dirs', albumsDir: 'content/daily', thumbsDir: 'content/.thumbs', fixedTags: [] }
    }
  };
  return { tmp, cfg, crashLogDir, uploadRoot };
}

async function withServer(fn) {
  const fx = makeFixture();
  const srv = startServer(fx.cfg);
  const port = srv.address().port;
  try { await fn({ ...fx, port }); }
  finally {
    srv.close();
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

const H = { Authorization: 'Bearer ' + TOKEN };
const SAMPLE_CRASH = '=== CRASH 2026-11-10 21:00:00 ===\nthread: main\napp: v1.6.5 (13)\ndevice: Pixel 6 / 14\nexception: java.lang.NullPointerException: boom\n\tat com.chubbysx.uploader.UploadAdapter.onBind(UploadAdapter.kt:48)\n';

test('crashlog 需要 token', async () => {
  await withServer(async ({ port, crashLogDir }) => {
    const r = await fetch(`http://127.0.0.1:${port}/crashlog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'crash.log', data: Buffer.from(SAMPLE_CRASH).toString('base64') })
    });
    assert.strictEqual(r.status, 401);
    // 未授权不得落盘
    assert.strictEqual(fs.readdirSync(crashLogDir).length, 0);
  });
});

test('正常上传写入独立目录且不进相册队列', async () => {
  await withServer(async ({ port, crashLogDir, uploadRoot }) => {
    const r = await fetch(`http://127.0.0.1:${port}/crashlog`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'crash.log', data: Buffer.from(SAMPLE_CRASH).toString('base64') })
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.strictEqual(j.ok, true);
    assert.ok(j.file, '应返回文件名');
    // 落盘于独立目录
    const files = fs.readdirSync(crashLogDir);
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].startsWith('crash-'), '文件名应以 crash- 开头');
    assert.strictEqual(fs.readFileSync(path.join(crashLogDir, files[0]), 'utf8'), SAMPLE_CRASH);
    // 不进相册待上传队列（无 _inbox.json 创建）
    assert.strictEqual(fs.existsSync(path.join(uploadRoot, '_inbox.json')), false);
    assert.strictEqual(fs.readdirSync(uploadRoot).length, 0);
  });
});

test('坏 JSON 与缺 data 拒绝', async () => {
  await withServer(async ({ port }) => {
    let r = await fetch(`http://127.0.0.1:${port}/crashlog`, {
      method: 'POST', headers: H, body: 'not-json'
    });
    assert.strictEqual(r.status, 400);
    r = await fetch(`http://127.0.0.1:${port}/crashlog`, {
      method: 'POST', headers: H, body: JSON.stringify({ name: 'x.log' })
    });
    assert.strictEqual(r.status, 400);
  });
});

test('超大 body 拒绝', async () => {
  await withServer(async ({ port, crashLogDir }) => {
    const big = Buffer.alloc(3 * 1024 * 1024, 1);
    const r = await fetch(`http://127.0.0.1:${port}/crashlog`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'big.log', data: big.toString('base64') })
    });
    assert.ok(r.status === 413 || r.status === 400, '超大应被拒绝，实际 ' + r.status);
    assert.strictEqual(fs.readdirSync(crashLogDir).length, 0);
  });
});