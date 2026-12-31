'use strict';
/**
 * bridge-profile-thumb.test.js — v2.5.1 情侣站（profile 模式）缩略图回归测试。
 *
 * 背景：用户报「相册的图片空白」。实测两站后发现 personal 站全绿，
 * 只有 profile 模式（couple-site）坏了，而且是两个独立原因：
 *   ① /albums 把 cover 硬编码成 null → 相册列表层每一格都没有封面；
 *   ② 视频的缩略图文件名约定是 <基名>_poster.webp（make_posters.py 生成），
 *      但三处拼的是一律 <基名>.webp → /thumb 全部 404。
 *
 * 这组测试把两条都钉住：任何一条回退，相册页就会重新出现空白格子。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./bridge.js');

const TOKEN = 'profile-thumb-token';
process.env.BRIDGE_PUBLISH_DISABLED = '1';

/**
 * 铺一个情侣站：.thumbs 平铺，图片是 <基名>.webp、视频是 <基名>_poster.webp。
 * 相册顺序特意把**视频排在图片前面**，验证封面能跳过视频封面继续往后找。
 */
function seed(tmp) {
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  const photoDir = path.join(siteRoot, 'content', 'photos');
  const thumbDir = path.join(siteRoot, 'content', '.thumbs');
  for (const d of [photoDir, thumbDir, uploadRoot]) fs.mkdirSync(d, { recursive: true });

  const write = (p, s) => fs.writeFileSync(p, s, 'utf8');
  // 三个原文件（内容不重要，只看路径）
  write(path.join(photoDir, '丽江干杯.jpg'), 'x');
  write(path.join(photoDir, '蟑螂摆渡船.mp4'), 'x');
  write(path.join(photoDir, '床沿留恋.jpg'), 'x');
  // 缩略图：两张图 + 一个视频封面，平铺
  write(path.join(thumbDir, '丽江干杯.webp'), 'x');
  write(path.join(thumbDir, '床沿留恋.webp'), 'x');
  write(path.join(thumbDir, '蟑螂摆渡船_poster.webp'), 'x');
  // 故意留一张「视频没有封面」的，验证 thumb 回 null 而不是编个不存在的路径
  write(path.join(photoDir, '没封面的视频.mp4'), 'x');

  write(path.join(siteRoot, 'content', 'profile.json'), JSON.stringify({
    photos: {
      albums: [
        {
          name: '一起走过的城市',
          items: [
            { src: 'content/photos/蟑螂摆渡船.mp4', title: '蟑螂摆渡船' },
            { src: 'content/photos/丽江干杯.jpg', title: '丽江干杯' }
          ]
        },
        {
          name: '温柔时刻',
          items: [{ src: 'content/photos/床沿留恋.jpg', title: '床沿留恋' }]
        },
        {
          name: '空相册',
          items: []
        },
        {
          name: '只有没封面的视频',
          items: [{ src: 'content/photos/没封面的视频.mp4', title: '没封面的视频' }]
        }
      ]
    }
  }, null, 2));

  return {
    siteRoot, uploadRoot, photoDir, thumbDir,
    cfg: {
      token: TOKEN, bindPort: 0, defaultSite: 'couple',
      sites: {
        couple: {
          name: '情侣站', siteRoot, uploadRoot,
          albumsMode: 'profile', albumsDir: 'content/photos', thumbsDir: 'content/.thumbs', fixedTags: []
        }
      }
    }
  };
}

async function withServer(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-profile-'));
  const s = seed(tmp);
  const srv = startServer(s.cfg);
  await new Promise(r => srv.once('listening', r));
  const port = srv.address().port;
  try { await fn({ port, ...s }); }
  finally {
    await new Promise(r => srv.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

const get = (port, p) =>
  fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } });

test('/albums（profile）给出真实 cover，不再是 null', async () => {
  await withServer(async ({ port }) => {
    const r = await get(port, '/albums?site=couple');
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    const byName = Object.fromEntries(j.albums.map(a => [a.name, a.cover]));

    // 第一张是视频，但它有 _poster.webp —— 封面就取它，和 profile.json 里的顺序一致
    // （用户看到的就是他自己挑的第一张，不该因为「是视频」就跳过去找第二张）
    assert.strictEqual(byName['一起走过的城市'], '蟑螂摆渡船_poster.webp');
    assert.strictEqual(byName['温柔时刻'], '床沿留恋.webp');
    // 空相册没有封面 → null（App 据此不发请求）
    assert.strictEqual(byName['空相册'], null);
    // 只有没封面的视频 → null，绝不能编一个不存在的 <基名>.webp
    assert.strictEqual(byName['只有没封面的视频'], null);
  });
});

test('/albums 给出的 cover 都能被 /thumb 取到（200）', async () => {
  await withServer(async ({ port }) => {
    const j = await (await get(port, '/albums?site=couple')).json();
    const covers = j.albums.map(a => a.cover).filter(Boolean);
    assert.ok(covers.length >= 2, '至少要有两个相册有封面，否则这条测试没意义');
    for (const c of covers) {
      const r = await get(port, `/thumb?p=${encodeURIComponent(c)}&site=couple`);
      await r.arrayBuffer();
      assert.strictEqual(r.status, 200, `封面 ${c} 应该能取到`);
    }
  });
});

test('/album/timeline（profile）视频指向 _poster.webp 且能取到', async () => {
  await withServer(async ({ port }) => {
    const j = await (await get(port, '/album/timeline?site=couple')).json();
    const vid = j.photos.find(p => p.name === '蟑螂摆渡船.mp4');
    assert.ok(vid, '时间线里应该有这个视频');
    assert.strictEqual(vid.thumb, '蟑螂摆渡船_poster.webp', '视频缩略图必须是 _poster 约定');

    const r = await get(port, `/thumb?p=${encodeURIComponent(vid.thumb)}&site=couple`);
    await r.arrayBuffer();
    assert.strictEqual(r.status, 200);

    // 没有封面的视频给 null，不是拼一个会 404 的路径
    const noCover = j.photos.find(p => p.name === '没封面的视频.mp4');
    assert.strictEqual(noCover.thumb, null);
  });
});

test('/album/photos（profile）视频同样走 _poster.webp', async () => {
  await withServer(async ({ port }) => {
    const j = await (await get(
      port, '/album/photos?album=' + encodeURIComponent('一起走过的城市') + '&site=couple'
    )).json();
    const vid = j.photos.find(p => p.name === '蟑螂摆渡船.mp4');
    assert.strictEqual(vid.thumb, '蟑螂摆渡船_poster.webp');
    const img = j.photos.find(p => p.name === '丽江干杯.jpg');
    assert.strictEqual(img.thumb, '丽江干杯.webp', '图片仍走 <基名>.webp，不能被视频规则带偏');
  });
});

test('/search 的相册分组也带正确 thumb', async () => {
  await withServer(async ({ port }) => {
    const j = await (await get(port, '/search?q=' + encodeURIComponent('蟑螂') + '&site=couple')).json();
    const hit = (j.groups && j.groups.album || []).find(x => x.name === '蟑螂摆渡船.mp4');
    assert.ok(hit, '搜索应该能搜到这个视频');
    assert.strictEqual(hit.thumb, '蟑螂摆渡船_poster.webp');
  });
});
