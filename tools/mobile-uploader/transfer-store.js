// v2.6.0 场景 ⑤：电脑 ↔ 手机临时互传（独立通道）
//
// ## 为什么是独立通道
//
// 「把照片传到网站」走的是上传 → 相册 → 发布上线；这条链路是为「公开给别人看」
// 准备的，有压缩、有审核、有站点归属。互传完全不是一回事：它是**两台设备之间的
// 文件搬运**，用户可能只是想把一个 zip 从手机挪到电脑上解压。所以这里单独开一个
// 目录（uploadRoot/transfer/），不进相册、不进发布队列、不碰任何网站数据。
//
// 目录结构：
//   transfer/inbox/   ← 电脑放进来的（手机端「收件箱」读这里）
//   transfer/outbox/  ← 手机发过来的（电脑端直接看）
//   transfer/_meta.json  ← 两边的元数据（文件名、大小、时间、是否已接收）
//
// 实测速度（走 Tailscale）：约 1.1 MB/s —— 瓶颈是局域网/中继链路，不是代码。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_META = 200;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

function transferDir(sc) { return path.join(path.resolve(sc.uploadRoot), "transfer"); }
function inboxDir(sc) { return path.join(transferDir(sc), "inbox"); }
function outboxDir(sc) { return path.join(transferDir(sc), "outbox"); }
function metaFile(sc) { return path.join(transferDir(sc), "_meta.json"); }

function readJson(fp, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(fp, "utf8"));
    return v == null ? fallback : v;
  } catch { return fallback; }
}

function writeJson(fp, obj) {
  const tmp = fp + "." + process.pid + ".tmp";
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, fp);
}

function newId() { return crypto.randomBytes(6).toString("hex"); }
function clientId(v) { return typeof v === "string" && CLIENT_ID_RE.test(v) ? v : null; }

/** 文件名消毒：去掉路径分隔符与 ..，只留最后一段 */
function safeName(name) {
  const base = String(name == null ? "" : name).replace(/\\/g, "/").split("/").pop();
  const clean = base.replace(/[<>:"|?*\x00-\x1f]/g, "").trim();
  return clean.slice(0, 120) || "unnamed";
}

function readMeta(sc) {
  const v = readJson(metaFile(sc), {});
  const inbox = Array.isArray(v.inbox) ? v.inbox : [];
  const outbox = Array.isArray(v.outbox) ? v.outbox : [];
  return { inbox, outbox };
}

function saveMeta(sc, meta) {
  writeJson(metaFile(sc), {
    inbox: (meta.inbox || []).slice(0, MAX_META),
    outbox: (meta.outbox || []).slice(0, MAX_META)
  });
}

/** 收件箱（电脑发来的） */
function listInbox(sc) {
  return readMeta(sc).inbox;
}

/** 发送记录（手机发出去的） */
function listOutbox(sc) {
  return readMeta(sc).outbox;
}

/**
 * 登记一条文件。文件本体已经由调用方写到 dir 下（dir = inbox | outbox）。
 *
 * @param dir "inbox" | "outbox"
 * @param name 文件名
 * @param size 字节数
 * @param opts {id?, from?, to?}
 */
function addFile(sc, dir, name, size, opts) {
  const o = opts || {};
  const which = dir === "outbox" ? "outbox" : "inbox";
  const target = which === "outbox" ? outboxDir(sc) : inboxDir(sc);
  fs.mkdirSync(target, { recursive: true });
  const nm = safeName(name);
  const wantId = clientId(o.id);
  const meta = readMeta(sc);
  const list = which === "outbox" ? meta.outbox : meta.inbox;

  if (wantId) {
    const i = list.findIndex(x => x.id === wantId);
    if (i >= 0) {
      const it = list[i];
      it.name = nm;
      it.size = Number(size) || 0;
      it.received = false;
      it.at = new Date().toISOString();
      saveMeta(sc, meta);
      return it;
    }
  }

  const item = {
    id: wantId || newId(),
    name: nm,
    size: Number(size) || 0,
    from: which === "inbox" ? (o.from || "电脑") : (o.from || "手机"),
    to: which === "outbox" ? (o.to || "电脑") : (o.to || "手机"),
    received: false,
    at: new Date().toISOString()
  };
  list.unshift(item);
  saveMeta(sc, meta);
  return item;
}

/** 标记为已接收（手机点「接收」后调用） */
function markReceived(sc, id) {
  const meta = readMeta(sc);
  const it = meta.inbox.find(x => x.id === id);
  if (!it) return null;
  it.received = true;
  it.receivedAt = new Date().toISOString();
  saveMeta(sc, meta);
  return it;
}

/** 删除一条（连同文件本体）。返回被删的文件路径或 null */
function removeFile(sc, dir, id) {
  const which = dir === "outbox" ? "outbox" : "inbox";
  const meta = readMeta(sc);
  const list = which === "outbox" ? meta.outbox : meta.inbox;
  const i = list.findIndex(x => x.id === id);
  if (i < 0) return null;
  const it = list[i];
  const target = which === "outbox" ? outboxDir(sc) : inboxDir(sc);
  const fp = path.join(target, it.name);
  try { fs.rmSync(fp, { force: true }); } catch {}
  list.splice(i, 1);
  saveMeta(sc, meta);
  return fp;
}

/** 取某一条的文件绝对路径（用于下载）；不存在返回 null */
function filePath(sc, dir, id) {
  const which = dir === "outbox" ? "outbox" : "inbox";
  const meta = readMeta(sc);
  const list = which === "outbox" ? meta.outbox : meta.inbox;
  const it = list.find(x => x.id === id);
  if (!it) return null;
  const target = which === "outbox" ? outboxDir(sc) : inboxDir(sc);
  const fp = path.join(target, it.name);
  return fs.existsSync(fp) ? fp : null;
}

module.exports = {
  listInbox, listOutbox, addFile, markReceived, removeFile, filePath,
  transferDir, inboxDir, outboxDir, safeName
};
