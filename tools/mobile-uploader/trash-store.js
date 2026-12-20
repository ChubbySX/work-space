// v2.3.0 场景 #9：回收站存储
//
// 为什么单独一个模块而不是塞进 bridge.js：
// 回收站有「写入 → 到期清理 → 列表 → 还原/彻底删除」四个动作，每个都要做
// 路径校验和 30 天淘汰，混在 2600 行的 bridge.js 里容易和上传流程互相踩。
//
// 目录约定（放在站点自己的 uploadRoot 下，保证按站点隔离）：
//   <uploadRoot>/.trash/<uuid>/meta.json   删除时快照的信息
//   <uploadRoot>/.trash/<uuid>/<原文件名>   原图本体
//
// meta.json 字段：
//   { id, name, album, site, deletedAt, expireAt, origin, size }
//   origin 是删除前它待的目录（"album" | "processed" | "pending" | "compressed"），
//   还原时按 origin 放回去——否则用户还原一张「已压缩」的图，它会跑去相册里。
//   inboxRecord 是 v2.3.1 加的：删除时顺手把这条文件在 _inbox.json 里的**整条记录**存下来，
//   还原时原样补回去。为什么存整条而不是只存 file 字段：历史条目里有 publishedAt（App 靠它
//   显示「已上传网站 🌐」）和 processedAt，只重建最小记录的话，还原回来的图在历史里
//   会退回「已存本地」的灰状态——用户看着像没发布过。
//   为什么必须存快照而不是还原时重新推算：删除侧是按「同名基名」扫三个归档目录的，
//   同一个基名可能对应 inbox 里多条记录（重名加 _2/_3 后缀的历史），
//   还原时无法唯一反推是哪一条。存下来最省事也最准。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// 30 天：用户原话「点电脑端硬盘不占手机。30 天自动彻底删除」
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const ORIGINS = ["album", "processed", "pending", "compressed"];

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function trashRoot(sc) {
  return path.join(path.resolve(sc.uploadRoot), ".trash");
}

function entryDir(sc, id) {
  const root = trashRoot(sc);
  const dir = path.resolve(root, String(id));
  // 校验 id 只能是一段目录名，挡住 ../ 与绝对路径
  if (path.dirname(dir) !== root) return null;
  return dir;
}

function readMeta(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "meta.json"), "utf8");
    const m = JSON.parse(raw);
    if (!m || typeof m !== "object") return null;
    if (!m.id || !m.name) return null;
    return m;
  } catch { return null; }
}

function writeMeta(dir, meta) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
}

/** 把一个文件移进回收站。返回 meta；失败返回 null（调用方按「删不掉」处理）。 */
function moveToTrash(sc, srcPath, info) {
  if (!isFile(srcPath)) return null;
  const id = crypto.randomBytes(8).toString("hex");
  const dir = entryDir(sc, id);
  if (!dir) return null;
  let size = 0;
  try { size = fs.statSync(srcPath).size; } catch {}
  const now = Date.now();
  const meta = {
    id,
    name: path.basename(srcPath),
    album: info.album || "",
    site: sc.key || "",
    deletedAt: new Date(now).toISOString(),
    expireAt: new Date(now + RETENTION_MS).toISOString(),
    origin: ORIGINS.includes(info.origin) ? info.origin : "album",
    size,
    // v2.3.1：只有 origin=processed 的归档文件在 inbox 里才有一条 status=processed 记录，
    // 其余 origin（相册原图/待压缩/已压缩）没有，所以允许为 null。
    inboxRecord: info.inboxRecord && typeof info.inboxRecord === "object" ? info.inboxRecord : null
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    // rename 跨盘会 EXDEV，落到 copy+unlink
    try {
      fs.renameSync(srcPath, path.join(dir, meta.name));
    } catch (e) {
      if (e && e.code === "EXDEV") {
        fs.copyFileSync(srcPath, path.join(dir, meta.name));
        fs.unlinkSync(srcPath);
      } else throw e;
    }
    writeMeta(dir, meta);
    return meta;
  } catch {
    // 半途失败：尽力清掉刚建的目录，别留半个条目
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return null;
  }
}

/** 列出回收站（不含已过期的）。顺手把过期项真删了。 */
function listTrash(sc) {
  const root = trashRoot(sc);
  if (!fs.existsSync(root)) return [];
  const now = Date.now();
  const out = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  for (const n of names) {
    const dir = entryDir(sc, n);
    if (!dir) continue;
    const meta = readMeta(dir);
    if (!meta) continue;
    const exp = Date.parse(meta.expireAt) || 0;
    if (exp && exp <= now) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      continue;
    }
    let exists = false;
    try { exists = fs.statSync(path.join(dir, meta.name)).isFile(); } catch {}
    if (!exists) continue;
    out.push(meta);
  }
  out.sort((a, b) => (Date.parse(b.deletedAt) || 0) - (Date.parse(a.deletedAt) || 0));
  return out;
}

/**
 * 在 destDir 里找一个不冲突的文件名。
 *
 * 为什么不能只靠 rename 抛 EEXIST：Windows 与 Linux 的 rename 都是
 * **静默覆盖**目标文件，EEXIST 根本不会抛出来。回收站期间用户可能
 * 又往相册里放了一张同名的图，还原时如果直接 rename，就会把那张新图冲掉。
 * 所以必须先自己 stat 一遍再决定用哪个名字。
 */
function freeName(destDir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let cand = name;
  let i = 1;
  // 上限 999 只是防御死循环；正常两三次就能找到空位
  while (i < 1000) {
    try {
      fs.statSync(path.join(destDir, cand));
    } catch {
      return cand; // 不存在 → 就是它
    }
    cand = `${base}_restored${i > 1 ? i : ""}${ext}`;
    i++;
  }
  return `${base}_restored_${Date.now()}${ext}`;
}

/**
 * 还原：把文件挪回 origin 对应的目录。
 *
 * v2.3.1：返回值从 true 改成「还原后的绝对路径」（失败仍返回 false）。
 * 为什么：桥接还原完成后要把这条文件补回 _inbox.json，而补记录需要**真实落盘路径**——
 * freeName 遇到同名会改名成 xxx_restored.jpg，光有 id 推不出最终文件名。
 * 兼容性：调用方原本写 `if (!restoreFromTrash(...))` 判真假，字符串是 truthy、
 * 失败仍是 false，所以老调用点（含测试里的 assert.ok / strictEqual(..., false)）无需改动。
 */
function restoreFromTrash(sc, id, targetDir) {
  const dir = entryDir(sc, id);
  if (!dir) return false;
  const meta = readMeta(dir);
  if (!meta) return false;
  const src = path.join(dir, meta.name);
  if (!isFile(src)) return false;
  const tdir = path.resolve(targetDir);
  fs.mkdirSync(tdir, { recursive: true });
  const name = freeName(tdir, meta.name);
  const dest = path.resolve(tdir, name);
  if (!dest.startsWith(tdir + path.sep)) return false;
  try {
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      if (e && e.code === "EXDEV") {
        fs.copyFileSync(src, dest);
        fs.unlinkSync(src);
      } else throw e;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return dest;
  } catch { return false; }
}

/** 彻底删除一条。返回 true 表示成功。 */
function purgeOne(sc, id) {
  const dir = entryDir(sc, id);
  if (!dir) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

/** 清空回收站（还原全部之外的那个「彻底删除」）。返回删除条数。 */
function purgeAll(sc) {
  const list = listTrash(sc);
  let n = 0;
  for (const m of list) if (purgeOne(sc, m.id)) n++;
  return n;
}

/** 按 id 读 meta（还原路由要先知道 origin 才能决定放回哪）。 */
function metaOf(sc, id) {
  const dir = entryDir(sc, id);
  if (!dir) return null;
  return readMeta(dir);
}

/**
 * 取回收站里某一条的原文件路径（v2.3.0 #9 缩略图用）。
 *
 * 为什么单独开一个函数而不是让调用方自己拼路径：
 * 回收站目录名是 16 位 hex id，但文件名来自原图、可能是任意中文，
 * 两段都要校验，路径穿越的风险点不止一处，集中在这里挡一次。
 *
 * 返回绝对路径；不存在 / 校验不过返回 null（调用方按 404 处理）。
 */
function fileOf(sc, id) {
  const dir = entryDir(sc, id);
  if (!dir) return null;
  const meta = readMeta(dir);
  if (!meta) return null;
  const fp = path.resolve(dir, String(meta.name));
  // 文件名同样只能落在这个条目目录里（挡住 meta 被手改成 ../../x 的情况）
  if (path.dirname(fp) !== dir) return null;
  return isFile(fp) ? fp : null;
}

module.exports = {
  RETENTION_MS,
  trashRoot,
  moveToTrash,
  listTrash,
  metaOf,
  fileOf,
  restoreFromTrash,
  purgeOne,
  purgeAll
};
