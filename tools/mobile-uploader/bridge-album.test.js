'use strict';
/**
 * bridge-album.test.js — v2.1.1 相册删除接口回归测试。
 *
 * 背景：用户要求「App 相册里删图，电脑原件、网站图片、关联内容全部删除」。
 * 一张照片在磁盘上其实有 5 处痕迹，漏一处就会留孤儿文件：
 *   ① content/daily/<相册>/<名>.jpg     网站成品
 *   ② content/daily/<相册>/<名>.txt     配文旁车
 *   ③ content/.thumbs/daily/<相册>/<名>.webp  缩略图
 *   ④ content/daily/<相册>/_cover.txt   封面指针（指向这张图时才该删）
 *   ⑤ 待上传/已处理/<名>.<ext>          电脑端原图归档 + _inbox.json 里的记录
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'album-test-token';

/** 铺一个最小站点：一张图的全套痕迹 + 一张无关的图 */
function seed(tmp) {
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  const albumDir = path.join(siteRoot, 'content', 'daily', '测试相册');
  const thumbDir = path.join(siteRoot, 'content', '.thumbs', 'daily', '测试相册');
  const archive = path.join(uploadRoot, '已处理');
  for (const d of [albumDir, thumbDir, archive]) fs.mkdirSync(d, { recursive: true });

  const write = (p, s) => fs.writeFileSync(p, s, 'utf8');
  // 目标图「要删的」
  write(path.join(albumDir, '要删的.jpg'), 'x');
  write(path.join(albumDir, '要删的.txt'), '这是配文');
  write(path.join(thumbDir, '要删的.webp'), 'x');
  write(path.join(archive, '要删的.jpg'), 'x');
  // 封面指向目标图
  write(path.join(albumDir, '_cover.txt'), '要删的');
  // 邻居图「要留的」——名字前缀相同，专门用来抓「前缀误删」
  write(path.join(albumDir, '要删的副本.jpg'), 'x');
  write(path.join(thumbDir, '要删的副本.webp'), 'x');
  write(path.join(archive, '要删的副本.jpg'), 'x');

  write(path.join(uploadRoot, '_inbox.json'), JSON.stringify([
    { id: '1', status: 'processed', file: '已处理/要删的.jpg', name: '要删的' },
    { id: '2', status: 'processed', file: '已处理/要删的副本.jpg', name: '要删的副本' },
    { id: '3', status: 'pending', file: '20261219_x.jpg', name: '别的' }
  ], null, 2));

  return {
    siteRoot, uploadRoot, albumDir, thumbDir, archive,
    cfg: {
      token: TOKEN, bindPort: 0, defaultSite: 'personal',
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-album-'));
  const seed1 = seed(tmp);
  const srv = startServer(seed1.cfg);
  await new Promise(r => srv.once('listening', r));
  const port = srv.address().port;
  try { await fn({ port, ...seed1 }); }
  finally {
    await new Promise(r => srv.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

function post(port, p, body) {
  return fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body)
  });
}

test('purge=true 删掉一张图的全部五处痕迹', async () => {
  await withServer(async ({ port, albumDir, thumbDir, archive, uploadRoot }) => {
    const r = await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['要删的.jpg'], purge: true
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.deepStrictEqual(j.removed, ['要删的.jpg']);
    assert.deepStrictEqual(j.failed, []);

    assert.ok(!fs.existsSync(path.join(albumDir, '要删的.jpg')), '网站成品应删除');
    assert.ok(!fs.existsSync(path.join(albumDir, '要删的.txt')), '配文应删除');
    assert.ok(!fs.existsSync(path.join(thumbDir, '要删的.webp')), '缩略图应删除');
    assert.ok(!fs.existsSync(path.join(albumDir, '_cover.txt')), '指向它的封面指针应删除');
    assert.ok(!fs.existsSync(path.join(archive, '要删的.jpg')), '原图归档应删除');

    // inbox 里它的记录没了，别人的还在
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    assert.strictEqual(inbox.length, 2, '只该删掉 1 条 processed 记录');
    assert.ok(!inbox.some(x => x.name === '要删的'));
    assert.ok(inbox.some(x => x.name === '要删的副本'), '邻居的记录不能动');
    assert.ok(inbox.some(x => x.status === 'pending'), 'pending 记录不能动');
  });
});

test('前缀相同的邻居图不能被误删', async () => {
  await withServer(async ({ port, albumDir, thumbDir, archive }) => {
    await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['要删的.jpg'], purge: true
    }).then(r => r.json());
    assert.ok(fs.existsSync(path.join(albumDir, '要删的副本.jpg')), '网站邻居应保留');
    assert.ok(fs.existsSync(path.join(thumbDir, '要删的副本.webp')), '缩略图邻居应保留');
    assert.ok(fs.existsSync(path.join(archive, '要删的副本.jpg')), '归档邻居应保留');
  });
});

test('purge=false 只删网站侧，原图归档保留', async () => {
  await withServer(async ({ port, albumDir, thumbDir, archive, uploadRoot }) => {
    const j = await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['要删的.jpg'], purge: false
    }).then(r => r.json());
    assert.deepStrictEqual(j.removed, ['要删的.jpg']);
    assert.ok(!fs.existsSync(path.join(albumDir, '要删的.jpg')), '网站成品要删');
    assert.ok(!fs.existsSync(path.join(thumbDir, '要删的.webp')), '缩略图要删');
    assert.ok(fs.existsSync(path.join(archive, '要删的.jpg')), '原图必须留着，方便找回');
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    assert.strictEqual(inbox.length, 3, 'inbox 一条都不能动');
  });
});

test('不存在的文件按成功处理（重复点删除不该报错）', async () => {
  await withServer(async ({ port }) => {
    const j = await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['根本没有这张.jpg'], purge: true
    }).then(r => r.json());
    assert.deepStrictEqual(j.failed, [], 'ENOENT 不算失败');
    assert.deepStrictEqual(j.removed, ['根本没有这张.jpg']);
  });
});

test('路径穿越与非法扩展名被拒绝', async () => {
  await withServer(async ({ port }) => {
    const j1 = await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['../../etc/passwd'], purge: true
    }).then(r => r.json());
    assert.deepStrictEqual(j1.removed, [], '穿越路径不能删到');
    assert.strictEqual(j1.failed.length, 1);

    const j2 = await post(port, '/album/delete', {
      site: 'personal', album: '测试相册', files: ['脚本.sh'], purge: true
    }).then(r => r.json());
    assert.strictEqual(j2.failed.length, 1, '非图片扩展名应被拒');
  });
});

test('没鉴权返回 401', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/album/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'personal', album: '测试相册', files: ['要删的.jpg'] })
    });
    assert.strictEqual(r.status, 401);
  });
});
