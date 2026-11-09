'use strict';
// bridge-assistant-proxy.test.js — /assistant/* 代理：转发 8392 桥、无 token 拒、白名单外拒、上游不可达 502
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { startServer } = require('./bridge.js');

const TOKEN = 'proxy-test-token';

/** 假 ai-assistant 桥：/health 与 /ask 返回固定 JSON，其余 404。 */
function startFakeAssistant() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = req.url.split('?')[0];
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (u === '/health') { res.end(JSON.stringify({ ok: true, pid: 999, desktop: false })); return; }
      if (u === '/ask') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          let text = '';
          try { text = JSON.parse(body || '{}').text || ''; } catch {}
          res.end(JSON.stringify({ text: `fake-echo:${text}`, source: 'fake' }));
        });
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'fake 404' }));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function makeCfg(assistantBridgePort) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aprox-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  const cfg = {
    token: TOKEN,
    bindPort: 0,
    defaultSite: 'personal',
    assistantBridgePort,
    sites: {
      personal: {
        name: '测试站',
        siteRoot,
        uploadRoot,
        albumsMode: 'dirs',
        albumsDir: 'content/daily',
        thumbsDir: 'content/.thumbs',
        fixedTags: [],
      },
    },
  };
  return { tmp, cfg };
}

async function withSrv(fn) {
  const fake = await startFakeAssistant();
  const fakePort = fake.address().port;
  const fx = makeCfg(fakePort);
  const srv = startServer(fx.cfg);
  const port = srv.address().port;
  try { await fn({ ...fx, port, fakePort }); }
  finally {
    srv.close();
    fake.close();
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

const H = { Authorization: 'Bearer ' + TOKEN };

test('assistant 代理：无 token 401', async () => {
  await withSrv(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/assistant/health`);
    assert.strictEqual(r.status, 401);
  });
});

test('assistant 代理：白名单外路由 400', async () => {
  await withSrv(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/assistant/evil`, { headers: H });
    assert.strictEqual(r.status, 400);
    const b = await r.json();
    assert.match(b.error, /unknown assistant route/);
  });
});

test('assistant 代理：/health 转发成功', async () => {
  await withSrv(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/assistant/health`, { headers: H });
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.ok, true);
    assert.strictEqual(b.pid, 999);
  });
});

test('assistant 代理：POST /ask 转发 body 与响应', async () => {
  await withSrv(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/assistant/ask`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '今天几节课' }),
    });
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.text, 'fake-echo:今天几节课');
  });
});

test('assistant 代理：上游不可达 502（端口被封死）', async () => {
  // 用一个肯定没服务的端口（本机保留端口除外），验证 502 分支
  const fx = makeCfg(1); // port 1 几乎肯定无监听
  const srv = startServer(fx.cfg);
  const port = srv.address().port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/assistant/health`, { headers: H });
    assert.strictEqual(r.status, 502);
    const b = await r.json();
    assert.match(b.error, /assistant bridge unreachable/);
  } finally {
    srv.close();
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
});