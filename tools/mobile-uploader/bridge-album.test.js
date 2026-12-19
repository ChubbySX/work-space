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

// 测试隔离：这里只验证接口的文件操作与返回值，不能真的去 build + git push
process.env.BRIDGE_PUBLISH_DISABLED = '1';

/** 铺一个最小站点：一张图的全套痕迹 + 一张无关的图 */
function seed(tmp) {
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  const albumDir = path.join(siteRoot, 'content', 'daily', '测试相册');
  const thumbDir = path.join(siteRoot, 'content', '.thumbs', 'daily', '测试相册');
  const archive = path.join(uploadRoot, '已处理');
  // v2.1.2：移动/改名要有个「目标相册」，同时留一个空相册验证删除
  const album2Dir = path.join(siteRoot, 'content', 'daily', '目标相册');
  const thumb2Dir = path.join(siteRoot, 'content', '.thumbs', 'daily', '目标相册');
  const emptyDir = path.join(siteRoot, 'content', 'daily', '空相册');
  for (const d of [albumDir, thumbDir, album2Dir, thumb2Dir, emptyDir, archive]) fs.mkdirSync(d, { recursive: true });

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
  // 一张「搬得走的」：图 + 配文 + 缩略图 + 归档记录，用来验证移动搬全了
  write(path.join(albumDir, '搬走的.jpg'), 'x');
  write(path.join(albumDir, '搬走的.txt'), '搬走前的配文');
  write(path.join(thumbDir, '搬走的.webp'), 'x');
  write(path.join(archive, '搬走的.jpg'), 'x');
  // 归档原图是平铺的，文件名不带相册 —— 移动时绝不能动它
  write(path.join(album2Dir, '本来就在.jpg'), 'x');
  write(path.join(thumb2Dir, '本来就在.webp'), 'x');

  write(path.join(uploadRoot, '_inbox.json'), JSON.stringify([
    { id: '1', status: 'processed', file: '已处理/要删的.jpg', name: '要删的',
      site: 'personal', result: { target: '测试相册/要删的.jpg' } },
    { id: '2', status: 'processed', file: '已处理/要删的副本.jpg', name: '要删的副本',
      site: 'personal', result: { target: '测试相册/要删的副本.jpg' } },
    { id: '3', status: 'pending', file: '20261219_x.jpg', name: '别的' },
    { id: '4', status: 'processed', file: '已处理/搬走的.jpg', name: '搬走的',
      site: 'personal', result: { target: '测试相册/搬走的.jpg' } },
    { id: '5', status: 'processed', file: '已处理/本来就在.jpg', name: '本来就在',
      site: 'personal', result: { target: '目标相册/本来就在.jpg' } }
  ], null, 2));

  return {
    siteRoot, uploadRoot, albumDir, thumbDir, archive, album2Dir, thumb2Dir, emptyDir,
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
    assert.strictEqual(inbox.length, 4, '只该删掉 1 条 processed 记录');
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
    assert.strictEqual(inbox.length, 5, 'inbox 一条都不能动');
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

// ===================== v2.1.2 相册增删改 =====================

test('移动图片：图+配文+缩略图一起走，归档原图与归属记录只改前缀', async () => {
  await withServer(async ({ port, albumDir, thumbDir, archive, album2Dir, thumb2Dir, uploadRoot }) => {
    const r = await post(port, '/album/move', {
      site: 'personal', from: '测试相册', to: '目标相册', files: ['搬走的.jpg']
    });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.deepStrictEqual(j.moved, ['搬走的.jpg']);
    assert.deepStrictEqual(j.failed, []);

    // 源相册三件痕迹都没了
    assert.ok(!fs.existsSync(path.join(albumDir, '搬走的.jpg')), '源相册的图应搬走');
    assert.ok(!fs.existsSync(path.join(albumDir, '搬走的.txt')), '配文应跟着走');
    assert.ok(!fs.existsSync(path.join(thumbDir, '搬走的.webp')), '缩略图应跟着走');
    // 目标相册三件都在，且配文内容没丢
    assert.ok(fs.existsSync(path.join(album2Dir, '搬走的.jpg')));
    assert.strictEqual(fs.readFileSync(path.join(album2Dir, '搬走的.txt'), 'utf8'), '搬走前的配文');
    assert.ok(fs.existsSync(path.join(thumb2Dir, '搬走的.webp')));
    // 归档原图不动（用户明确：只改归属记录）
    assert.ok(fs.existsSync(path.join(archive, '搬走的.jpg')), '「已处理」里的原图不能动');
    // 归属记录的前缀被改写
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    const rec = inbox.find(x => x.name === '搬走的');
    assert.strictEqual(rec.result.target, '目标相册/搬走的.jpg');
    assert.strictEqual(j.inboxChanged, 1);
  });
});

test('移动时封面被搬走 → 源相册不再挂封面，目标相册接过去', async () => {
  await withServer(async ({ port, albumDir, album2Dir }) => {
    // seed 里封面是「要删的」，把它搬走
    const j = await post(port, '/album/move', {
      site: 'personal', from: '测试相册', to: '目标相册', files: ['要删的.jpg']
    }).then(r => r.json());
    assert.deepStrictEqual(j.coverMoved, ['要删的']);
    assert.ok(!fs.existsSync(path.join(albumDir, '_cover.txt')), '源相册的封面指针应清掉');
    assert.strictEqual(fs.readFileSync(path.join(album2Dir, '_cover.txt'), 'utf8').trim(), '要删的');
  });
});

test('目标相册不存在：不给 create 就拒绝，给了 create 就顺手建出来', async () => {
  await withServer(async ({ port, albumDir, siteRoot }) => {
    const r1 = await post(port, '/album/move', {
      site: 'personal', from: '测试相册', to: '还没建的相册', files: ['要删的.jpg']
    });
    assert.strictEqual(r1.status, 404);
    assert.strictEqual((await r1.json()).needCreate, true);
    assert.ok(fs.existsSync(path.join(albumDir, '要删的.jpg')), '拒绝时不能动源文件');

    const r2 = await post(port, '/album/move', {
      site: 'personal', from: '测试相册', to: '还没建的相册', files: ['要删的.jpg'], create: true
    });
    assert.strictEqual(r2.status, 200);
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', 'daily', '还没建的相册', '要删的.jpg')));
  });
});

test('新建相册 / 重名冲突 / 非法名字', async () => {
  await withServer(async ({ port, siteRoot, thumbDir }) => {
    const r1 = await post(port, '/album/create', { site: 'personal', name: '新相册' });
    assert.strictEqual(r1.status, 200);
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', 'daily', '新相册')));
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', '.thumbs', 'daily', '新相册')), '缩略图目录也要建');

    const r2 = await post(port, '/album/create', { site: 'personal', name: '新相册' });
    assert.strictEqual(r2.status, 409, '重名应报冲突而不是静默覆盖');

    for (const bad of ['../越界', 'a/b', 'a\\b', '', '..', '.隐藏']) {
      const r = await post(port, '/album/create', { site: 'personal', name: bad });
      assert.strictEqual(r.status, 400, `非法名字「${bad}」应被拒`);
    }
  });
});

test('相册改名：目录 + 缩略图目录同步，配文与图片原样，归属记录换前缀', async () => {
  await withServer(async ({ port, siteRoot, uploadRoot, thumbDir }) => {
    const j = await post(port, '/album/rename', {
      site: 'personal', from: '测试相册', to: '改过的相册'
    }).then(r => r.json());
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.thumbsMoved, true);
    const newDir = path.join(siteRoot, 'content', 'daily', '改过的相册');
    const newThumb = path.join(siteRoot, 'content', '.thumbs', 'daily', '改过的相册');
    assert.ok(fs.existsSync(newDir), '相册目录应改名');
    assert.ok(fs.existsSync(newThumb), '缩略图目录应跟着改名');
    assert.ok(!fs.existsSync(path.join(siteRoot, 'content', 'daily', '测试相册')), '旧目录不该还在');
    assert.ok(fs.existsSync(path.join(newDir, '要删的.jpg')), '图片应原样在新目录里');
    assert.ok(fs.existsSync(path.join(newThumb, '要删的.webp')), '缩略图应原样在新目录里');

    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    assert.strictEqual(inbox.find(x => x.name === '要删的').result.target, '改过的相册/要删的.jpg');
    assert.strictEqual(inbox.find(x => x.name === '搬走的').result.target, '改过的相册/搬走的.jpg');
    assert.strictEqual(inbox.find(x => x.name === '本来就在').result.target, '目标相册/本来就在.jpg', '别的相册不受影响');
  });
});

test('改到已存在的相册名要拒绝（不能把两个相册合并掉）', async () => {
  await withServer(async ({ port, siteRoot }) => {
    const r = await post(port, '/album/rename', { site: 'personal', from: '测试相册', to: '目标相册' });
    assert.strictEqual(r.status, 409);
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', 'daily', '测试相册')), '源相册不能被吞');
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', 'daily', '目标相册')));
  });
});

test('删相册：purge=false 只删网站侧，原图与上传记录都留着', async () => {
  await withServer(async ({ port, siteRoot, archive, uploadRoot }) => {
    const j = await post(port, '/album/drop', { site: 'personal', album: '测试相册', purge: false })
      .then(r => r.json());
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.removed, 3, '相册里 3 张图');
    assert.ok(!fs.existsSync(path.join(siteRoot, 'content', 'daily', '测试相册')));
    assert.ok(!fs.existsSync(path.join(siteRoot, 'content', '.thumbs', 'daily', '测试相册')));
    assert.ok(fs.existsSync(path.join(archive, '要删的.jpg')), '原图应保留');
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    assert.strictEqual(inbox.length, 5, '记录本身要留着');
    assert.ok(!inbox.find(x => x.name === '要删的').result, '归属字段应摘掉');
  });
});

test('删相册：purge=true 连电脑端原件与上传记录一起清', async () => {
  await withServer(async ({ port, siteRoot, archive, uploadRoot }) => {
    const j = await post(port, '/album/drop', { site: 'personal', album: '测试相册', purge: true })
      .then(r => r.json());
    assert.strictEqual(j.ok, true);
    assert.ok(j.purged >= 3, `应清掉至少 3 份归档，实际 ${j.purged}`);
    assert.ok(!fs.existsSync(path.join(archive, '要删的.jpg')));
    assert.ok(!fs.existsSync(path.join(archive, '搬走的.jpg')));
    assert.ok(fs.existsSync(path.join(archive, '要删的副本.jpg')) === false, '同相册的邻居图也被删了');
    const inbox = JSON.parse(fs.readFileSync(path.join(uploadRoot, '_inbox.json'), 'utf8'));
    assert.strictEqual(inbox.length, 2, '这个相册的 3 条记录作废，剩 pending + 别的相册');
    assert.ok(inbox.some(x => x.name === '别的'));
    assert.ok(inbox.some(x => x.name === '本来就在'), '别的相册的记录不能动');
  });
});

test('空相册也能删（不报错）', async () => {
  await withServer(async ({ port, siteRoot }) => {
    const j = await post(port, '/album/drop', { site: 'personal', album: '空相册' }).then(r => r.json());
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.removed, 0);
    assert.ok(!fs.existsSync(path.join(siteRoot, 'content', 'daily', '空相册')));
  });
});

test('v2.1.2 四个接口都不许匿名调用', async () => {
  await withServer(async ({ port }) => {
    for (const p of ['/album/create', '/album/rename', '/album/move', '/album/drop']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: 'personal', name: 'x', from: 'a', to: 'b', album: 'a', files: [] })
      });
      assert.strictEqual(r.status, 401, `${p} 应要求鉴权`);
    }
  });
});
