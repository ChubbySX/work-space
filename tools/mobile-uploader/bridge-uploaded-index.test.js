'use strict';
// bridge-uploaded-index.test.js — v2.0.0 自检修复：/uploaded-index 只返回「已上线」的指纹
//
// 背景（自检发现）：原先上传落盘就往 _fingerprints.json 记一笔，App 拿这份索引判重，
// 于是「传上去了但还没 process-uploads 处理 / 还没发布」的文件也被判「已存在·跳过」，
// 形成死锁——用户只能点「强制全传」。
// 修复后每条索引带 onSite 标记：上传时 false，inbox 里 status 变 processed 后翻成 true。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');
const { fingerprintOfBuffer } = require('./fingerprint');

const TOKEN = 'uploaded-index-token';

function makeCfg() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fp-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  return {
    tmp, uploadRoot,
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
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ base, uploadRoot: fx.uploadRoot });
  } finally {
    await new Promise((r) => srv.close(r));
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

async function getIndex(base) {
  const r = await fetch(base + '/uploaded-index?site=personal', {
    headers: { Authorization: 'Bearer ' + TOKEN }
  });
  return { status: r.status, body: await r.json() };
}

function writeIndex(uploadRoot, obj) {
  fs.writeFileSync(path.join(uploadRoot, '_fingerprints.json'), JSON.stringify(obj), 'utf8');
}
function writeInbox(uploadRoot, arr) {
  fs.writeFileSync(path.join(uploadRoot, '_inbox.json'), JSON.stringify(arr, null, 2), 'utf8');
}

test('U1 未处理的条目（onSite=false）不进 fps，但计入 pending', async () => {
  await withServer(async ({ base, uploadRoot }) => {
    const buf = Buffer.from('hello-world-a');
    const fp = fingerprintOfBuffer(buf);
    fs.writeFileSync(path.join(uploadRoot, 'a.jpg'), buf);
    writeIndex(uploadRoot, { [fp]: { file: 'a.jpg', name: 'a', ts: 1, onSite: false } });
    writeInbox(uploadRoot, [{ id: 'a', file: 'a.jpg', status: 'pending', ts: 1 }]);

    const { status, body } = await getIndex(base);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body.fps, [], '未处理的不该被判重');
    assert.strictEqual(body.pending, 1);
  });
});

test('U2 已处理的条目翻成 onSite=true 并出现在 fps 里', async () => {
  await withServer(async ({ base, uploadRoot }) => {
    const buf = Buffer.from('hello-world-b');
    const fp = fingerprintOfBuffer(buf);
    fs.mkdirSync(path.join(uploadRoot, '已处理'), { recursive: true });
    fs.writeFileSync(path.join(uploadRoot, '已处理/b.jpg'), buf);
    writeIndex(uploadRoot, { [fp]: { file: '已处理/b.jpg', name: 'b', ts: 1, onSite: false } });
    writeInbox(uploadRoot, [{ id: 'b', file: '已处理/b.jpg', status: 'processed', ts: 1 }]);

    const { body } = await getIndex(base);
    assert.deepStrictEqual(body.fps, [fp]);
    assert.strictEqual(body.pending, 0);

    // 落盘也要真的翻过去，不能每次重算
    const disk = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_fingerprints.json'), 'utf8'));
    assert.strictEqual(disk[fp].onSite, true);
  });
});

test('U3 混在一起时只返回已上线的那个', async () => {
  await withServer(async ({ base, uploadRoot }) => {
    const f1 = fingerprintOfBuffer(Buffer.from('mixed-1'));
    const f2 = fingerprintOfBuffer(Buffer.from('mixed-2'));
    writeIndex(uploadRoot, {
      [f1]: { file: 'x.jpg', name: 'x', ts: 1, onSite: false },
      [f2]: { file: 'y.jpg', name: 'y', ts: 1, onSite: false }
    });
    writeInbox(uploadRoot, [
      { id: 'x', file: 'x.jpg', status: 'processed', ts: 1 },
      { id: 'y', file: 'y.jpg', status: 'pending', ts: 2 }
    ]);

    const { body } = await getIndex(base);
    assert.deepStrictEqual(body.fps, [f1]);
    assert.strictEqual(body.count, 1);
    assert.strictEqual(body.pending, 1);
  });
});

test('U4 回填老数据时也按 status 区分 onSite', async () => {
  await withServer(async ({ base, uploadRoot }) => {
    // 索引为空 → 触发 ensureFpIndex 回填路径
    const doneBuf = Buffer.from('backfill-done');
    const pendBuf = Buffer.from('backfill-pending');
    fs.writeFileSync(path.join(uploadRoot, 'done.jpg'), doneBuf);
    fs.writeFileSync(path.join(uploadRoot, 'pend.jpg'), pendBuf);
    writeInbox(uploadRoot, [
      { id: 'd', file: 'done.jpg', origName: 'done.jpg', status: 'processed', ts: 1 },
      { id: 'p', file: 'pend.jpg', origName: 'pend.jpg', status: 'pending', ts: 2 }
    ]);

    const { body } = await getIndex(base);
    assert.strictEqual(body.fps.length, 1, '只有 processed 的那个算上线');
    assert.strictEqual(body.fps[0], fingerprintOfBuffer(doneBuf));
  });
});

test('U5 缺少 _inbox.json 时不报错，全部按未上线处理', async () => {
  await withServer(async ({ base, uploadRoot }) => {
    const fp = fingerprintOfBuffer(Buffer.from('no-inbox'));
    writeIndex(uploadRoot, { [fp]: { file: 'z.jpg', name: 'z', ts: 1, onSite: false } });
    // 故意不写 _inbox.json

    const { status, body } = await getIndex(base);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body.fps, []);
    assert.strictEqual(body.pending, 1);
  });
});
