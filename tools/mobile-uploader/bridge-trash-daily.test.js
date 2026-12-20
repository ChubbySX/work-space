'use strict';
// bridge-trash-daily.test.js — v2.3.0 新增路由的 HTTP 层测试
//
// 数据层（trash-store / daily-store）已在 trash-daily.test.js 单独覆盖，
// 这里只验证「路由接对了没有」：鉴权、方法分发、JSON 形状、以及
// 最容易被写错的两处顺序问题——
//   /todo/clear-done 必须排在 /todo/:id 之前（否则 "clear-done" 被当成 id）
//   /trash/restore|purge|empty 同理
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'trash-daily-test-token';
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

function makeCfg() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-trash-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  return {
    tmp, siteRoot, uploadRoot,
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
  try { await fn({ base, fx }); }
  finally {
    srv.close();
    try { fs.rmSync(fx.tmp, { recursive: true, force: true }); } catch {}
  }
}

const J = (r) => r.json();

test('新增路由都要求鉴权（无 token → 401）', async () => {
  await withServer(async ({ base }) => {
    for (const [m, p] of [
      ['GET', '/trash'], ['GET', '/todo'], ['GET', '/kit'],
      ['POST', '/trash/restore'], ['POST', '/trash/purge'], ['POST', '/trash/empty'],
      ['POST', '/todo'], ['POST', '/todo/clear-done'], ['POST', '/kit']
    ]) {
      const r = await fetch(base + p, { method: m, body: m === 'POST' ? '{}' : undefined });
      assert.strictEqual(r.status, 401, `${m} ${p} 应拒绝未鉴权`);
      await r.arrayBuffer();
    }
  });
});

test('待办：增 → 查 → 勾选 → 删，形状正确', async () => {
  await withServer(async ({ base }) => {
    let r = await fetch(base + '/todo', { method: 'POST', headers: H, body: JSON.stringify({ text: '买牛奶' }) });
    assert.strictEqual(r.status, 200);
    const { item } = await J(r);
    assert.ok(item.id, '应返回 id');
    assert.strictEqual(item.text, '买牛奶');
    assert.strictEqual(item.done, false);

    r = await fetch(base + '/todo', { headers: H });
    const list = (await J(r)).items;
    assert.strictEqual(list.length, 1);

    r = await fetch(base + '/todo/' + item.id, {
      method: 'PATCH', headers: H, body: JSON.stringify({ done: true })
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await J(r)).item.done, true);

    r = await fetch(base + '/todo/' + item.id, { method: 'DELETE', headers: H });
    assert.strictEqual(r.status, 200);
    r = await fetch(base + '/todo', { headers: H });
    assert.strictEqual((await J(r)).items.length, 0);
  });
});

test('待办：空文本 400，改不存在的 id 404', async () => {
  await withServer(async ({ base }) => {
    let r = await fetch(base + '/todo', { method: 'POST', headers: H, body: JSON.stringify({ text: '  ' }) });
    assert.strictEqual(r.status, 400);
    await r.arrayBuffer();
    r = await fetch(base + '/todo/nope', { method: 'PATCH', headers: H, body: JSON.stringify({ done: true }) });
    assert.strictEqual(r.status, 404);
    await r.arrayBuffer();
    r = await fetch(base + '/todo/nope', { method: 'DELETE', headers: H });
    assert.strictEqual(r.status, 404);
    await r.arrayBuffer();
  });
});

// 这条专门盯路由顺序：如果 /todo/:id 抢在 /todo/clear-done 前面，
// 这里会得到 404（找不到 id="clear-done"）而不是 200
test('/todo/clear-done 不被当成 id 解析', async () => {
  await withServer(async ({ base }) => {
    const a = (await J(await fetch(base + '/todo', { method: 'POST', headers: H, body: JSON.stringify({ text: 'A' }) }))).item;
    await fetch(base + '/todo', { method: 'POST', headers: H, body: JSON.stringify({ text: 'B' }) });
    await fetch(base + '/todo/' + a.id, { method: 'PATCH', headers: H, body: JSON.stringify({ done: true }) });

    const r = await fetch(base + '/todo/clear-done', { method: 'POST', headers: H, body: '{}' });
    assert.strictEqual(r.status, 200, '必须是 200（说明走的是 clear-done 分支）');
    const j = await J(r);
    assert.strictEqual(j.cleared, 1);

    const left = (await J(await fetch(base + '/todo', { headers: H }))).items;
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].text, 'B');
  });
});

test('速查卡：增 → 查 → 改 → 删', async () => {
  await withServer(async ({ base }) => {
    let r = await fetch(base + '/kit', {
      method: 'POST', headers: H,
      body: JSON.stringify({ title: '家的Wi-Fi', kind: 'wifi', fields: { '密码': '12345678', '名称': 'TP-LINK' } })
    });
    assert.strictEqual(r.status, 200);
    const item = (await J(r)).item;
    assert.strictEqual(item.kind, 'wifi');
    assert.strictEqual(item.fields['密码'], '12345678');

    r = await fetch(base + '/kit/' + item.id, {
      method: 'PATCH', headers: H, body: JSON.stringify({ title: '家里Wi-Fi' })
    });
    assert.strictEqual((await J(r)).item.title, '家里Wi-Fi');

    r = await fetch(base + '/kit', { headers: H });
    assert.strictEqual((await J(r)).items.length, 1);

    r = await fetch(base + '/kit/' + item.id, { method: 'DELETE', headers: H });
    assert.strictEqual(r.status, 200);
    r = await fetch(base + '/kit', { headers: H });
    assert.strictEqual((await J(r)).items.length, 0);
  });
});

test('速查卡：无标题 400', async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(base + '/kit', { method: 'POST', headers: H, body: JSON.stringify({ fields: {} }) });
    assert.strictEqual(r.status, 400);
    await r.arrayBuffer();
  });
});

test('回收站：删除照片 → 进回收站 → 还原 → 回到原相册', async () => {
  await withServer(async ({ base, fx }) => {
    // 造一张「网站上已有的照片」+ 电脑端已处理的原图
    const albumDir = path.join(fx.siteRoot, 'content/daily/杭州行');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, 'IMG_1.jpg'), 'site-version');
    const archDir = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(path.join(archDir, 'IMG_1.jpg'), 'original');

    let r = await fetch(base + '/album/delete', {
      method: 'POST', headers: H,
      body: JSON.stringify({ album: '杭州行', files: ['IMG_1.jpg'], purge: true })
    });
    assert.strictEqual(r.status, 200);
    const del = await J(r);
    assert.strictEqual(del.removed.length, 1);
    assert.ok(!fs.existsSync(path.join(albumDir, 'IMG_1.jpg')), '网站成品应删掉');
    // 关键：原图不是被 unlink，而是进了回收站
    assert.ok(!fs.existsSync(path.join(archDir, 'IMG_1.jpg')), '已处理里的原图应被移走');
    assert.ok(del.trashed.length >= 1, '应返回被回收的 id');

    r = await fetch(base + '/trash', { headers: H });
    const t = await J(r);
    assert.ok(t.items.length >= 1);
    assert.strictEqual(t.retentionDays, 30);
    const kept = t.items.find(x => x.name === 'IMG_1.jpg' && x.origin === 'processed');
    assert.ok(kept, '回收站里应有 origin=processed 的原图');

    r = await fetch(base + '/trash/restore', {
      method: 'POST', headers: H, body: JSON.stringify({ ids: [kept.id] })
    });
    assert.strictEqual((await J(r)).restored, 1);
    // origin=processed → 必须回「已处理」，不能跑去相册
    assert.ok(fs.existsSync(path.join(archDir, 'IMG_1.jpg')), '应还原回已处理目录');
    assert.strictEqual(fs.readFileSync(path.join(archDir, 'IMG_1.jpg'), 'utf8'), 'original');
    assert.ok(!fs.existsSync(path.join(albumDir, 'IMG_1.jpg')), '不应被还原成网站上的照片');
  });
});

test('回收站 M1：还原后上传历史必须补回来（含 publishedAt）', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content/daily/杭州行');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '杭州行_001.jpg'), 'site-version');
    const archDir = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(path.join(archDir, '杭州行_001.jpg'), 'original');

    // 预置两条历史：一条要删的（带 processedAt/publishedAt），一条无关的
    const inboxPath = path.join(fx.uploadRoot, '_inbox.json');
    fs.writeFileSync(inboxPath, JSON.stringify([
      { id: 'keep-1', file: '别的.jpg', name: '别的', status: 'processed', ts: 'keep-1' },
      { id: 'h1', file: '已处理/杭州行_001.jpg', name: '杭州行_001', status: 'processed',
        ts: 'h1', site: 'personal', processedAt: 111, publishedAt: 222 }
    ], null, 2), 'utf8');

    let r = await fetch(base + '/album/delete', {
      method: 'POST', headers: H,
      body: JSON.stringify({ album: '杭州行', files: ['杭州行_001.jpg'], purge: true })
    });
    assert.strictEqual(r.status, 200);
    assert.ok((await J(r)).trashed.length >= 1, '原图应进回收站');

    let items = (await J(await fetch(base + '/history', { headers: H }))).items;
    assert.ok(!items.some(x => x.id === 'h1'), '删除后历史里不该再有这条');
    assert.ok(items.some(x => x.id === 'keep-1'), '无关记录不能被误删');

    const kept = (await J(await fetch(base + '/trash', { headers: H }))).items
      .find(x => x.origin === 'processed');
    assert.ok(kept, '回收站里应有 origin=processed 的原图');
    r = await fetch(base + '/trash/restore', {
      method: 'POST', headers: H, body: JSON.stringify({ ids: [kept.id] })
    });
    const res = await J(r);
    assert.strictEqual(res.restored, 1);
    assert.strictEqual(res.historyRestored, 1, '应补回 1 条历史');

    // 关键断言：还原的图在上传历史里重新可查，且仍是「已上传网站」
    items = (await J(await fetch(base + '/history', { headers: H }))).items;
    const back = items.find(x => x.id === 'h1');
    assert.ok(back, '还原后历史里应重新出现这条');
    assert.strictEqual(back.status, 'processed');
    assert.strictEqual(back.published, true, 'publishedAt 必须保留，否则历史显示成未发布');
    assert.strictEqual(back.processedAt, 111, 'processedAt 也应原样回来');

    // file 字段必须指向真实落盘位置（撞名改名后也不能指向不存在的文件）
    const raw = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
    const rec = raw.find(x => x.id === 'h1');
    assert.strictEqual(rec.file, '已处理/杭州行_001.jpg');
    assert.ok(fs.existsSync(path.join(fx.uploadRoot, rec.file)), 'file 应指向真实存在的文件');
  });
});

test('回收站 M1：还原时撞名改名 → 历史 file 跟着指向新名字', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content/daily/相册');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '撞名_001.jpg'), 'site');
    const archDir = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(path.join(archDir, '撞名_001.jpg'), 'original');

    const inboxPath = path.join(fx.uploadRoot, '_inbox.json');
    fs.writeFileSync(inboxPath, JSON.stringify([
      { id: 'x1', file: '已处理/撞名_001.jpg', name: '撞名_001', status: 'processed', ts: 'x1', publishedAt: 9 }
    ], null, 2), 'utf8');

    await fetch(base + '/album/delete', {
      method: 'POST', headers: H,
      body: JSON.stringify({ album: '相册', files: ['撞名_001.jpg'], purge: true })
    });
    // 回收站期间用户又往「已处理」放了同名的，还原时必须改名而不是覆盖
    fs.writeFileSync(path.join(archDir, '撞名_001.jpg'), 'newer');

    const kept = (await J(await fetch(base + '/trash', { headers: H }))).items
      .find(x => x.origin === 'processed');
    assert.ok(kept);
    const res = await J(await fetch(base + '/trash/restore', {
      method: 'POST', headers: H, body: JSON.stringify({ ids: [kept.id] })
    }));
    assert.strictEqual(res.historyRestored, 1);

    // 快照里的旧 file 已不存在（改名了），历史必须指向新名字
    const raw = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
    const rec = raw.find(x => x.id === 'x1');
    assert.ok(rec, '历史记录应回来');
    assert.notStrictEqual(rec.file, '已处理/撞名_001.jpg', '撞名改名后 file 不能照抄旧值');
    assert.ok(fs.existsSync(path.join(fx.uploadRoot, rec.file)),
      `历史 file 必须指向真实文件，实际=${rec.file}`);
    // 原有文件不能被覆盖
    assert.strictEqual(fs.readFileSync(path.join(archDir, '撞名_001.jpg'), 'utf8'), 'newer');
  });
});

test('回收站：彻底删除与清空', async () => {
  await withServer(async ({ base, fx }) => {
    const archDir = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(archDir, { recursive: true });
    const albumDir = path.join(fx.siteRoot, 'content/daily/相册');
    fs.mkdirSync(albumDir, { recursive: true });
    const names = ['a.jpg', 'b.jpg', 'c.jpg'];
    for (const n of names) {
      fs.writeFileSync(path.join(albumDir, n), 'x');
      fs.writeFileSync(path.join(archDir, n), 'x');
    }
    await fetch(base + '/album/delete', {
      method: 'POST', headers: H,
      body: JSON.stringify({ album: '相册', files: names, purge: true })
    });

    let items = (await J(await fetch(base + '/trash', { headers: H }))).items;
    assert.strictEqual(items.length, 3, '三张原图都应在回收站');

    // 彻底删一条
    let r = await fetch(base + '/trash/purge', {
      method: 'POST', headers: H, body: JSON.stringify({ ids: [items[0].id] })
    });
    assert.strictEqual((await J(r)).purged, 1);
    items = (await J(await fetch(base + '/trash', { headers: H }))).items;
    assert.strictEqual(items.length, 2);

    // 清空剩下的
    r = await fetch(base + '/trash/empty', { method: 'POST', headers: H, body: '{}' });
    assert.strictEqual((await J(r)).purged, 2);
    items = (await J(await fetch(base + '/trash', { headers: H }))).items;
    assert.strictEqual(items.length, 0);
  });
});

test('回收站：还原不存在的 id 进 skipped，不报错', async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(base + '/trash/restore', {
      method: 'POST', headers: H, body: JSON.stringify({ ids: ['deadbeef'] })
    });
    assert.strictEqual(r.status, 200);
    const j = await J(r);
    assert.strictEqual(j.restored, 0);
    assert.strictEqual(j.skipped, 1);
  });
});

test('回收站：ids 为空 → 400', async () => {
  await withServer(async ({ base }) => {
    for (const p of ['/trash/restore', '/trash/purge']) {
      const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify({ ids: [] }) });
      assert.strictEqual(r.status, 400, p + ' 空 ids 应 400');
      await r.arrayBuffer();
    }
  });
});

// ---- v2.3.0 #9：回收站缩略图 /trash/thumb ----
// 这条路由存在的原因：App 回收站列表要显示图，但 /thumb?p= 只从 siteRoot/content/.thumbs
// 取，回收站的文件在 <uploadRoot>/.trash/<id>/ 下，两边 id 体系也不同。

test('回收站缩略图：要求鉴权', async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(base + '/trash/thumb?id=abc');
    assert.strictEqual(r.status, 401);
    await r.arrayBuffer();
  });
});

test('回收站缩略图：缺 id → 400，未知 id → 404', async () => {
  await withServer(async ({ base }) => {
    let r = await fetch(base + '/trash/thumb', { headers: H });
    assert.strictEqual(r.status, 400, '缺 id 应 400');
    await r.arrayBuffer();

    r = await fetch(base + '/trash/thumb?id=deadbeefdeadbeef', { headers: H });
    assert.strictEqual(r.status, 404, '不存在的 id 应 404');
    await r.arrayBuffer();
  });
});

test('回收站缩略图：能取到原图字节与正确的 Content-Type', async () => {
  await withServer(async ({ base, fx }) => {
    // 造一条回收站条目：直接落盘 .trash/<id>/<name> + meta.json
    const id = 'a1b2c3d4e5f60718';
    const dir = path.join(fx.uploadRoot, '.trash', id);
    fs.mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    fs.writeFileSync(path.join(dir, '杭州行_001.jpg'), bytes);
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      id, name: '杭州行_001.jpg', album: '杭州行', site: 'personal',
      deletedAt: new Date().toISOString(),
      expireAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      origin: 'album', size: bytes.length
    }));

    const r = await fetch(base + '/trash/thumb?id=' + id, { headers: H });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    assert.strictEqual(r.headers.get('content-length'), String(bytes.length));
    const got = Buffer.from(await r.arrayBuffer());
    assert.ok(got.equals(bytes), '返回字节应与原文件一致');
  });
});

test('回收站缩略图：id 里带路径穿越 → 404（不泄漏站点外文件）', async () => {
  await withServer(async ({ base }) => {
    for (const bad of ['../meta', '..%2F..%2Fetc%2Fpasswd', '/etc/passwd']) {
      const r = await fetch(base + '/trash/thumb?id=' + encodeURIComponent(bad), { headers: H });
      assert.strictEqual(r.status, 404, bad + ' 应被挡下');
      await r.arrayBuffer();
    }
  });
});

// ---- v2.3.0 #9：删整相册也要进回收站 ----
// 这条用例守的是一个真实的缺口：/album/drop 原先对相册目录直接 fs.rmSync，
// 原图连同 .txt/_cover.txt 一起消失，用户点「删除」后没有任何找回入口。
// 现在改成逐张 moveToTrash，所以这里必须断言「相册目录没了，但图还能在回收站里找到」。

test('删整相册：原图进回收站，回收站里能查到', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content', 'daily', '杭州行');
    fs.mkdirSync(albumDir, { recursive: true });
    const imgs = ['杭州行_001.jpg', '杭州行_002.jpg', '杭州行_003.jpg'];
    for (const n of imgs) {
      fs.writeFileSync(path.join(albumDir, n), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    }
    fs.writeFileSync(path.join(albumDir, '杭州行_001.txt'), '雷峰塔下拍的');
    fs.writeFileSync(path.join(albumDir, '_cover.txt'), '杭州行_001\n');

    let r = await fetch(base + '/album/drop', {
      method: 'POST', headers: H, body: JSON.stringify({ site: 'personal', album: '杭州行', purge: true })
    });
    assert.strictEqual(r.status, 200);
    const j = await J(r);
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.removed, 3, '应报告删掉 3 张图');
    assert.strictEqual((j.trashed || []).length, 3, '3 张图都应进回收站');
    assert.deepStrictEqual(j.trashFailed || [], [], '不该有进回收站失败的');
    assert.ok(!fs.existsSync(albumDir), '相册目录应已删除');

    // 回收站里确实有 3 条，且都能取到原图
    r = await fetch(base + '/trash?site=personal', { headers: H });
    const list = (await J(r)).items;
    assert.strictEqual(list.length, 3, '回收站应有 3 条');
    for (const it of list) {
      const tr = await fetch(base + '/trash/thumb?id=' + it.id, { headers: H });
      assert.strictEqual(tr.status, 200, it.name + ' 的缩略图应可取');
      await tr.arrayBuffer();
    }
  });
});

test('删整相册：purge=false 时不动回收站（只删网站上的目录）', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content', 'daily', '空相册');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, 'a.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

    const r = await fetch(base + '/album/drop', {
      method: 'POST', headers: H, body: JSON.stringify({ site: 'personal', album: '空相册', purge: false })
    });
    assert.strictEqual(r.status, 200);
    const j = await J(r);
    assert.deepStrictEqual(j.trashed || [], [], '不彻底删时不该进回收站');
    assert.strictEqual(j.purged, 0, '不彻底删时不该清电脑端原件');

    const list = (await (await fetch(base + '/trash?site=personal', { headers: H })).json()).items;
    assert.strictEqual(list.length, 0, '回收站应仍为空');
  });
});

test('删整相册：归档目录里的同名原图也进回收站（origin=processed）', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content', 'daily', '青岛');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '青岛_001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    // 「已处理」与 uploadRoot 同级
    const processed = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(processed, { recursive: true });
    fs.writeFileSync(path.join(processed, '青岛_001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]));

    const r = await fetch(base + '/album/drop', {
      method: 'POST', headers: H, body: JSON.stringify({ site: 'personal', album: '青岛', purge: true })
    });
    const j = await J(r);
    // 相册里 1 张 + 归档里 1 张
    assert.strictEqual((j.trashed || []).length, 2, '相册图与归档图都应进回收站');

    const list = (await (await fetch(base + '/trash?site=personal', { headers: H })).json()).items;
    const origins = list.map(x => x.origin).sort();
    assert.deepStrictEqual(origins, ['album', 'processed'], 'origin 应区分相册图与归档图');
  });
});

// 下面两条守的是「moveToTrash 失败时不能顺手把文件永久删掉」。
// 手法：把图片做成只读？不——Windows 上只读仍可删。改用更直接的方式：
// 把 .trash 目录本身做成一个**文件**，mkdirSync 必失败 → moveToTrash 返回 null。
test('删整相册：回收站建不起来时，图片必须留在原处（不能被顺手删掉）', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content', 'daily', '保住我');
    fs.mkdirSync(albumDir, { recursive: true });
    const imgs = ['保住我_001.jpg', '保住我_002.jpg'];
    for (const n of imgs) fs.writeFileSync(path.join(albumDir, n), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    // 缩略图也造一个，用来验证「失败时缩略图不该被删」
    const thumbDir = path.join(fx.siteRoot, 'content', '.thumbs', 'daily', '保住我');
    fs.mkdirSync(thumbDir, { recursive: true });
    fs.writeFileSync(path.join(thumbDir, '保住我_001.webp'), Buffer.from('RIFF'));

    // 把 .trash 占成一个文件 → entryDir 下 mkdirSync 必然失败
    fs.writeFileSync(path.join(fx.uploadRoot, '.trash'), 'not a dir');

    const r = await fetch(base + '/album/drop', {
      method: 'POST', headers: H, body: JSON.stringify({ site: 'personal', album: '保住我', purge: true })
    });
    assert.strictEqual(r.status, 200, '操作本身不算出错（没删成由 trashFailed 表达）');
    const j = await J(r);
    assert.deepStrictEqual(j.trashed || [], [], '一张都没进回收站');
    assert.strictEqual((j.trashFailed || []).length, 2, '两张都应报进回收站失败');
    // removed 不能说谎：图还在原处，就不能报「删了 2 张」
    assert.strictEqual(j.removed, 0, 'removed 应为 0（一张都没删掉）');

    for (const n of imgs) {
      assert.ok(fs.existsSync(path.join(albumDir, n)), n + ' 必须还在原处，不能被 rmSync 顺手删掉');
    }
    assert.ok(fs.existsSync(path.join(thumbDir, '保住我_001.webp')), '缩略图应跟相册同进退，不该被删');
  });
});

test('删整相册：removed 只数相册里的图，不把归档图算进去', async () => {
  await withServer(async ({ base, fx }) => {
    const albumDir = path.join(fx.siteRoot, 'content', 'daily', '混合');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '混合_001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    // 归档里有 2 张同名原图（含 _2 后缀），它们也进回收站，但不属于「相册里的图」
    const processed = path.join(fx.uploadRoot, '已处理');
    fs.mkdirSync(processed, { recursive: true });
    fs.writeFileSync(path.join(processed, '混合_001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]));
    fs.writeFileSync(path.join(processed, '混合_001_2.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]));

    const j = await J(await fetch(base + '/album/drop', {
      method: 'POST', headers: H, body: JSON.stringify({ site: 'personal', album: '混合', purge: true })
    }));
    assert.strictEqual(j.removed, 1, 'removed 只算相册里的 1 张');
    assert.strictEqual((j.trashed || []).length, 3, '回收站里共 3 条（1 相册 + 2 归档）');
    assert.strictEqual(j.purged, 2, 'purged 只算归档目录的 2 张');
  });
});
