'use strict';
// bridge-download.test.js — v1.8.7（BUG-6）回归测试：/download/* 必须带 Content-Length
// 背景：旧实现走通用静态分支 createReadStream 直发 → 响应退化成 chunked，
// App 端 OkHttp body.contentLength() = -1 → 进度回调永不触发，下载进度条一直停在 0。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'download-test-token';
const DL_DIR = path.join(__dirname, 'app', 'download');
const APK = path.join(DL_DIR, '上传器.apk');
const VJSON = path.join(DL_DIR, 'app-version.json');

function makeCfg() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-download-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  return {
    tmp,
    cfg: {
      token: TOKEN,
      bindPort: 0,
      defaultSite: 'personal',
      sites: {
        personal: {
          name: '测试站', siteRoot, uploadRoot,
          albumsMode: 'dirs', albumsDir: 'content/daily', thumbsDir: 'content/.thumbs', fixedTags: []
        }
      }
    }
  };
}

async function withServer(fn) {
  const fx = makeCfg();
  const srv = startServer(fx.cfg);
  const port = srv.address().port;
  try { await fn({ port, tmp: fx.tmp }); }
  finally {
    srv.close();
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

const H = { Authorization: 'Bearer ' + TOKEN };

// /download/上传器.apk —— URL 里中文需编码（UTF-8 百分号编码）
const APK_URL_PATH = '/download/' + encodeURIComponent('上传器.apk');

test('download 与旧行为一致：静态下载不强制 token（浏览器可直接下 APK）', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}${APK_URL_PATH}`);
    assert.strictEqual(r.status, 200);
    await r.arrayBuffer();
  });
});

test('download APK 返回 200 + Content-Length（不再是 chunked）', async () => {
  await withServer(async ({ port }) => {
    const stat = fs.statSync(APK);
    const r = await fetch(`http://127.0.0.1:${port}${APK_URL_PATH}`, { headers: H });
    assert.strictEqual(r.status, 200);
    // 关键断言：有 Content-Length 才能算百分比
    assert.strictEqual(Number(r.headers.get('content-length')), stat.size);
    assert.strictEqual(r.headers.get('transfer-encoding'), null);
    assert.strictEqual(r.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.strictEqual(r.headers.get('accept-ranges'), 'bytes');
    await r.arrayBuffer();
  });
});

test('download APK 支持 Range（返回 206 + content-range）', async () => {
  await withServer(async ({ port }) => {
    const stat = fs.statSync(APK);
    const r = await fetch(`http://127.0.0.1:${port}${APK_URL_PATH}`, {
      headers: { ...H, Range: 'bytes=0-99' }
    });
    assert.strictEqual(r.status, 206);
    assert.strictEqual(r.headers.get('content-length'), '100');
    assert.match(r.headers.get('content-range') || '', new RegExp(`^bytes 0-99/${stat.size}$`));
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.length, 100);
    // 与文件头一致（同一份 APK 的 zip 魔数 PK）
    const head = fs.readFileSync(APK).subarray(0, 100);
    assert.ok(buf.equals(head));
  });
});

test('download app-version.json 返回 JSON + Content-Length', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/download/app-version.json`, { headers: H });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(Number(r.headers.get('content-length')), fs.statSync(VJSON).size);
    const j = JSON.parse(await r.text());
    assert.ok(j.versionCode >= 41, 'versionCode 应 >= 41，实际 ' + j.versionCode);
  });
});

test('download 路径穿越被拒（400/404）', async () => {
  await withServer(async ({ port }) => {
    for (const p of ['/download/../bridge.js', '/download/%2e%2e/bridge.js', '/download/..%2f..%2f_bridge_config.json']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: H });
      assert.ok(r.status === 400 || r.status === 404, p + ' → ' + r.status);
      await r.arrayBuffer();
    }
  });
});

test('download 不存在的文件返回 404', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/download/nope.apk`, { headers: H });
    assert.strictEqual(r.status, 404);
    await r.arrayBuffer();
  });
});

// ─── v1.9.2（BUG-7）：免鉴权自升级通道 ───────────────────────────────────
// 背景：v1.9.1 安全批给 /download/* 整体加了 authed，同时轮换了 token。
// 手机上的老版本 App 存的是旧 token，于是 /download/app-version.json 得 401，
// 「检查更新」静默失败（UpdateManager.checkRemote 的 catch 返回 null），
// 用户永远收不到新版本提示 —— 等于把自己锁死在旧版，只能手动重装。
// 故 app-version.json 与 上传器.apk 必须免鉴权；其余下载路径仍需 token。

test('download app-version.json 免 token（老版本 App 的自升级通道不能断）', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/download/app-version.json`);
    assert.strictEqual(r.status, 200, '免 token 拉版本清单必须 200，否则老版本升不上来');
    const j = JSON.parse(await r.text());
    assert.ok(j.versionCode > 0, 'versionCode 应为正数，实际 ' + j.versionCode);
    assert.ok(typeof j.versionName === 'string' && j.versionName.length > 0);
  });
});

test('download APK 免 token 也可下（浏览器/引导页直链）', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}${APK_URL_PATH}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(Number(r.headers.get('content-length')), fs.statSync(APK).size);
    await r.arrayBuffer();
  });
});

test('download 非公开文件仍必须带 token（免鉴权只放两个固定文件）', async () => {
  await withServer(async ({ port }) => {
    // 临时放一个「不该公开」的文件进下载目录，验证它免 token 拿不到
    const secret = path.join(DL_DIR, '_secret.test.txt');
    fs.writeFileSync(secret, 'should not be public');
    try {
      const noTok = await fetch(`http://127.0.0.1:${port}/download/_secret.test.txt`);
      assert.strictEqual(noTok.status, 401, '非公开下载文件免 token 必须 401');
      await noTok.arrayBuffer();

      const withTok = await fetch(`http://127.0.0.1:${port}/download/_secret.test.txt`, { headers: H });
      assert.strictEqual(withTok.status, 200, '带 token 应可下载');
      await withTok.arrayBuffer();
    } finally {
      try { fs.unlinkSync(secret); } catch {}
    }
  });
});

test('download 公开文件仍拒绝路径穿越（免 token 不放宽校验）', async () => {
  await withServer(async ({ port }) => {
    for (const p of ['/download/../bridge.js', '/download/%2e%2e/bridge.js']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.ok(r.status === 400 || r.status === 404, p + ' → ' + r.status);
      await r.arrayBuffer();
    }
  });
});
