'use strict';
// bridge-remote.test.js — 8390 桥接 /remote/* 代理：白名单路由、双向 token、上游不可达 502
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startServer } = require('./bridge.js');

const TOKEN = 'remote-proxy-token';

// 假 remote 上游：记录收到的请求并回固定 JSON
let fakeLog = [];
const fakeUpstream = http.createServer((req, res) => {
  fakeLog.push({ method: req.method, url: req.url, auth: req.headers['authorization'] || '' });
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ proxied: true, method: req.method, url: req.url, body }));
  });
});

let fakePort, bridge, base;

before(async () => {
  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
  fakePort = fakeUpstream.address().port;
  // 用独立随机端口起真 bridge，remote 指向假上游
  bridge = startServer({ token: TOKEN, bindPort: 0, remoteBridgePort: fakePort });
  await new Promise((r) => bridge.on('listening', r));
  base = `http://127.0.0.1:${bridge.address().port}`;
});

after(() => {
  bridge.close();
  fakeUpstream.close();
});

async function req(method, p, token) {
  const headers = {};
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const r = await fetch(base + p, { method, headers });
  return { status: r.status, body: await r.json() };
}

test('A1 无 token → 401', async () => {
  const { status } = await req('GET', '/remote/health');
  assert.strictEqual(status, 401);
});

test('A2 错误 token → 401', async () => {
  const { status } = await req('GET', '/remote/health', 'wrong');
  assert.strictEqual(status, 401);
});

test('A3 /remote/health 转发并带 Bearer', async () => {
  fakeLog = [];
  const { status, body } = await req('GET', '/remote/health', TOKEN);
  assert.strictEqual(status, 200);
  assert.strictEqual(body.proxied, true);
  assert.strictEqual(fakeLog.length, 1);
  assert.strictEqual(fakeLog[0].auth, 'Bearer ' + TOKEN);
});

test('A4 /remote/services 转发', async () => {
  const { body } = await req('GET', '/remote/services', TOKEN);
  assert.strictEqual(body.proxied, true);
});

test('A5 /remote/services/:key/start POST 转发并透传 body', async () => {
  fakeLog = [];
  const r = await fetch(base + '/remote/services/%E4%B8%AA%E4%BA%BA%E7%BD%91%E7%AB%99-%E5%90%AF%E5%8A%A8%E9%A2%84%E8%A7%88/start', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ x: 1 }),
  });
  const body = await r.json();
  assert.strictEqual(r.status, 200);
  assert.strictEqual(body.proxied, true);
  assert.strictEqual(fakeLog.length, 1);
  assert.match(fakeLog[0].url, /^\/services\/%E4%B8%AA%E4%BA%BA%E7%BD%91%E7%AB%99-%E5%90%AF%E5%8A%A8%E9%A2%84%E8%A7%88\/start$/);
  assert.match(body.body, /"x":1/);
});

test('A6 白名单外路由 → 400 unknown remote route', async () => {
  const { status } = await req('GET', '/remote/evil', TOKEN);
  assert.strictEqual(status, 400);
});

test('A7 /remote/services/:key/log GET 转发', async () => {
  const { body } = await req('GET', '/remote/services/%E4%B8%8A%E4%BC%A0%E9%80%9A%E9%81%93-%E5%90%AF%E5%8A%A8%E6%A1%A5%E6%8E%A5/log', TOKEN);
  assert.strictEqual(body.proxied, true);
});

test('A8 上游不可达 → 502', async () => {
  // 指向一个没人监听的端口
  const dead = startServer({ token: TOKEN, bindPort: 0, remoteBridgePort: 1 });
  await new Promise((r) => dead.on('listening', r));
  const b = `http://127.0.0.1:${dead.address().port}`;
  const r = await fetch(b + '/remote/health', { headers: { Authorization: 'Bearer ' + TOKEN } });
  assert.strictEqual(r.status, 502);
  dead.close();
});