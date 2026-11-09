'use strict';
// bridge-media.test.js — 历史预览端点：/mediathumb（图片缩略图 / 视频首帧）与 /mediafile（Range 原文件）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { startServer } = require('./bridge.js');

const TOKEN = 'media-test-token';
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function ffmpegBin() {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  try {
    const toolsDir = path.resolve(__dirname, '..', '..', 'tools', 'ffmpeg');
    for (const d of fs.readdirSync(toolsDir)) {
      const p = path.join(toolsDir, d, 'bin', 'ffmpeg.exe');
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return 'ffmpeg';
}

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-media-'));
  const siteRoot = path.join(tmp, 'site');
  const uploadRoot = path.join(tmp, 'up');
  const albumDir = path.join(siteRoot, 'content', 'daily', '相册A');
  const thumbDir = path.join(siteRoot, 'content', '.thumbs', '相册A');
  fs.mkdirSync(albumDir, { recursive: true });
  fs.mkdirSync(thumbDir, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });

  // 已归档图片 + 其 webp 缩略图
  fs.writeFileSync(path.join(albumDir, 'pic.jpg'), Buffer.concat([Buffer.from('FFD8FF', 'hex'), Buffer.alloc(64, 7)]));
  fs.writeFileSync(path.join(thumbDir, 'pic.webp'), Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 3)]));
  // 待处理图片
  fs.writeFileSync(path.join(uploadRoot, 'pending.png'), PNG_1PX);
  // 待处理视频
  let hasVideo = false;
  try {
    cp.execFileSync(ffmpegBin(), ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1', '-pix_fmt', 'yuv420p', '-y', path.join(uploadRoot, 'clip.mp4')],
      { timeout: 20000, stdio: 'ignore' });
    hasVideo = fs.existsSync(path.join(uploadRoot, 'clip.mp4'));
  } catch {}

  const inbox = [
    { id: 'id-img-done', file: '待上传/pic.jpg', name: 'pic.jpg', status: 'processed', site: 'personal', result: { target: '相册A/pic.jpg' } },
    { id: 'id-img-pending', file: '待上传/pending.png', name: 'pending.png', status: 'queued', site: 'personal' },
    { id: 'id-vid-pending', file: '待上传/clip.mp4', name: 'clip.mp4', status: 'queued', site: 'personal' },
    { id: 'id-odd', file: '待上传/note.txt', name: 'note.txt', status: 'queued', site: 'personal' }
  ];
  fs.writeFileSync(path.join(uploadRoot, '_inbox.json'), JSON.stringify(inbox, null, 2), 'utf8');

  const cfg = {
    token: TOKEN,
    bindPort: 0,
    defaultSite: 'personal',
    sites: {
      personal: {
        name: '测试站',
        siteRoot,
        uploadRoot,
        albumsMode: 'dirs',
        albumsDir: 'content/daily',
        thumbsDir: 'content/.thumbs',
        fixedTags: []
      }
    }
  };
  return { tmp, cfg, siteRoot, uploadRoot, hasVideo };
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

test('mediathumb 需要 token', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/mediathumb?id=id-img-done`);
    assert.strictEqual(r.status, 401);
  });
});

test('已归档图片返回 webp 缩略图', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/mediathumb?id=id-img-done`, { headers: H });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'image/webp');
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.length > 10);
    assert.strictEqual(buf.slice(0, 4).toString('latin1'), 'RIFF');
  });
});

test('待处理图片无 webp 时用 ffmpeg 现压 jpeg 缩略图', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/mediathumb?id=id-img-pending`, { headers: H });
    assert.strictEqual(r.status, 200);
    // ffmpeg 可用 → jpeg 缩略图；不可用时退回原图 png
    const type = r.headers.get('content-type');
    assert.ok(type === 'image/jpeg' || type === 'image/png', 'unexpected type ' + type);
    const buf = Buffer.from(await r.arrayBuffer());
    if (type === 'image/jpeg') {
      assert.strictEqual(buf.slice(0, 2).toString('hex'), 'ffd8');
    } else {
      assert.strictEqual(buf.slice(1, 4).toString('latin1'), 'PNG');
    }
  });
});

test('视频返回首帧 jpeg 并落盘缓存', async () => {
  await withServer(async ({ port, hasVideo, siteRoot }) => {
    if (!hasVideo) { return; }
    const r = await fetch(`http://127.0.0.1:${port}/mediathumb?id=id-vid-pending`, { headers: H });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.length > 200, '首帧应有内容');
    assert.strictEqual(buf[0], 0xFF);
    assert.strictEqual(buf[1], 0xD8);
    assert.ok(fs.existsSync(path.join(siteRoot, 'content', '.thumbs', '.vthumb', 'id-vid-pending.jpg')));
  });
});

test('mediafile 支持 Range（视频拖动播放）', async () => {
  await withServer(async ({ port, hasVideo }) => {
    if (!hasVideo) { return; }
    const r = await fetch(`http://127.0.0.1:${port}/mediafile?id=id-vid-pending`, {
      headers: { ...H, Range: 'bytes=0-99' }
    });
    assert.strictEqual(r.status, 206);
    assert.strictEqual(r.headers.get('content-type'), 'video/mp4');
    assert.match(r.headers.get('content-range') || '', /^bytes 0-99\/\d+$/);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.length, 100);
  });
});

test('mediafile 无 Range 返回 200 + 全长', async () => {
  await withServer(async ({ port }) => {
    const r = await fetch(`http://127.0.0.1:${port}/mediafile?id=id-img-done`, { headers: H });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    assert.ok(Number(r.headers.get('content-length')) > 0);
  });
});

test('未知 id 与非媒体类型返回 404', async () => {
  await withServer(async ({ port }) => {
    const a = await fetch(`http://127.0.0.1:${port}/mediathumb?id=nope`, { headers: H });
    assert.strictEqual(a.status, 404);
    const b = await fetch(`http://127.0.0.1:${port}/mediathumb?id=id-odd`, { headers: H });
    assert.strictEqual(b.status, 404);
  });
});