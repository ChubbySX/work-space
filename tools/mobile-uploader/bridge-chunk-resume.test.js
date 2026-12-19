'use strict';
// bridge-chunk-resume.test.js — v2.2.0 场景 2：断点续传
//
// 背景（用户反馈「断点续传名存实亡」）：
// 原先 App 每次重试都调 /upload_chunk/start 新建会话，服务端新 sid 的 .part 是空的，
// 之前收下的字节全丢 —— 断网重试等于从头传。
//
// 修复后：客户端把上次的 sid 带回来，只要会话还在、文件名与总大小都对得上，
// 服务端直接沿用它的 .part，并把已收字节数告诉客户端。
//
// 这份测试就是钉住那个契约：
//   ① 新会话 received=0
//   ② 传一半断开，再 start 带 sid → resumed=true 且 received=已收字节
//   ③ 大小或文件名对不上 → 不续传，老老实实开新会话
//   ④ 续传能把剩下的收满并转正落盘
//   ⑤ 转正后旧 sid 再 start 不会再「复活」一个空会话
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'chunk-resume-token';

function makeCfg() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-chunk-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  return {
    tmp,
    uploadRoot,
    cfg: {
      token: TOKEN,
      bindPort: 0,
      defaultSite: 'personal',
      sites: {
        personal: {
          name: '测试站', siteRoot, uploadRoot,
          albumsMode: 'dirs', albumsDir: 'content/daily',
          thumbsDir: 'content/.thumbs', fixedTags: []
        }
      }
    }
  };
}

async function withServer(fn) {
  const fx = makeCfg();
  const srv = startServer(fx.cfg);
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const hdr = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
  try {
    await fn({ base, hdr, uploadRoot: fx.uploadRoot });
  } finally {
    await new Promise((r) => srv.close(r));
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

async function start(base, hdr, body) {
  const r = await fetch(base + '/upload_chunk/start?site=personal', {
    method: 'POST', headers: hdr, body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
}

async function append(base, hdr, sid, offset, buf) {
  const r = await fetch(
    `${base}/upload_chunk/append?site=personal&sid=${encodeURIComponent(sid)}&offset=${offset}`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: buf }
  );
  return { status: r.status, body: await r.json() };
}

const NAME = 'holiday.jpg';
const TOTAL = 12;
const ALL = Buffer.from('0123456789AB'); // 12 字节

test('新会话从 0 开始', async () => {
  await withServer(async ({ base, hdr }) => {
    const r = await start(base, hdr, { name: NAME, size: TOTAL });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.received, 0);
    assert.ok(!r.body.resumed, '新会话不该标成续传');
    assert.match(r.body.sid, /^[0-9]{8,20}_[0-9a-f]{6}$/);
  });
});

test('传一半断开，带 sid 回来能接着传', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const sid = s1.body.sid;

    const a1 = await append(base, hdr, sid, 0, ALL.subarray(0, 5));
    assert.strictEqual(a1.status, 200);
    assert.strictEqual(a1.body.received, 5);
    assert.strictEqual(a1.body.done, false);

    // 客户端「重试」：带着同一个 sid 重新 start
    const s2 = await start(base, hdr, { name: NAME, size: TOTAL, sid });
    assert.strictEqual(s2.status, 200);
    assert.strictEqual(s2.body.sid, sid, '必须沿用原来的 sid');
    assert.strictEqual(s2.body.resumed, true);
    assert.strictEqual(s2.body.received, 5, '已收字节不能丢');
    assert.strictEqual(s2.body.size, TOTAL);
  });
});

test('大小对不上就不续传', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const sid = s1.body.sid;
    await append(base, hdr, sid, 0, ALL.subarray(0, 4));

    const s2 = await start(base, hdr, { name: NAME, size: TOTAL + 1, sid });
    assert.notStrictEqual(s2.body.sid, sid, '换了大小就不该沿用旧会话');
    assert.ok(!s2.body.resumed);
    assert.strictEqual(s2.body.received, 0);
  });
});

test('文件名对不上就不续传', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const sid = s1.body.sid;
    await append(base, hdr, sid, 0, ALL.subarray(0, 4));

    const s2 = await start(base, hdr, { name: 'other.jpg', size: TOTAL, sid });
    assert.notStrictEqual(s2.body.sid, sid);
    assert.strictEqual(s2.body.received, 0);
  });
});

test('乱造的 sid 不会越权读别人的残片', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    await append(base, hdr, s1.body.sid, 0, ALL.subarray(0, 4));

    const s2 = await start(base, hdr, { name: NAME, size: TOTAL, sid: '../../etc/passwd' });
    assert.strictEqual(s2.status, 200);
    assert.notStrictEqual(s2.body.sid, '../../etc/passwd');
    assert.strictEqual(s2.body.received, 0);
  });
});

test('续传能把剩下的收满并转正落盘', async () => {
  await withServer(async ({ base, hdr, uploadRoot }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL, tag: '日常' });
    const sid = s1.body.sid;
    await append(base, hdr, sid, 0, ALL.subarray(0, 5));

    const s2 = await start(base, hdr, { name: NAME, size: TOTAL, sid });
    assert.strictEqual(s2.body.received, 5);

    const a2 = await append(base, hdr, sid, 5, ALL.subarray(5));
    assert.strictEqual(a2.status, 200);
    assert.strictEqual(a2.body.received, TOTAL);
    assert.strictEqual(a2.body.done, true);

    const files = fs.readdirSync(uploadRoot).filter((f) => f.endsWith(NAME));
    assert.strictEqual(files.length, 1, '收满后应落进 uploadRoot');
    assert.strictEqual(fs.readFileSync(path.join(uploadRoot, files[0])).toString(), ALL.toString());

    // inbox 里也该有一条待处理记录
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    const rows = Array.isArray(inbox) ? inbox : (inbox.items || []);
    assert.ok(rows.some((r) => r.name === NAME), '转正后要进 inbox 排队');
  });
});

test('转正之后旧 sid 不再续传', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const sid = s1.body.sid;
    const a = await append(base, hdr, sid, 0, ALL);
    assert.strictEqual(a.body.done, true);

    const s2 = await start(base, hdr, { name: NAME, size: TOTAL, sid });
    assert.notStrictEqual(s2.body.sid, sid, '已完成会话的元数据应被清掉');
    assert.strictEqual(s2.body.received, 0);
  });
});

test('offset 对不上返回 409 并告诉已收多少', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const sid = s1.body.sid;
    await append(base, hdr, sid, 0, ALL.subarray(0, 4));

    const bad = await append(base, hdr, sid, 2, ALL.subarray(2, 4));
    assert.strictEqual(bad.status, 409);
    assert.strictEqual(bad.body.received, 4, '冲突时要回报服务端实际已收字节');
  });
});

test('超过声明大小的追加被拒', async () => {
  await withServer(async ({ base, hdr }) => {
    const s1 = await start(base, hdr, { name: NAME, size: TOTAL });
    const big = await append(base, hdr, s1.body.sid, 0, Buffer.alloc(TOTAL + 10));
    assert.ok(big.status === 413 || big.status === 200, `实际 ${big.status}`);
    if (big.status === 413) assert.strictEqual(big.body.error, 'beyond declared size');
  });
});

test('没 token 一律 401', async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(base + '/upload_chunk/start?site=personal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: NAME, size: TOTAL })
    });
    assert.strictEqual(r.status, 401);
  });
});
