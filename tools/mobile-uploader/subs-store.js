// v2.6.0 场景 ①：订阅 / 会员管家数据层
//
// 和 daily-store.js 同一套做法：按站点隔离、原子写、客户端可自带 id（离线创建保住 id）。
// 订阅的字段很少，但「取消 / 恢复」是高频操作，所以每条都带 updatedAt，
// 客户端靠它判断本地缓存有没有过期。
//
// 注意：这里**只记录**订阅，不做「自动续费」的开关——能不能续费是平台侧的事，
// App 只是把「下次扣费日」和「每月总额」算给用户看。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_ITEMS = 200;
const MAX_NAME = 60;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

function subsFile(sc) { return path.join(path.resolve(sc.uploadRoot), "_subs.json"); }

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

function clip(s, n) {
  const t = String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim();
  return t.length > n ? t.slice(0, n) : t;
}

/** 金额：正数，保留两位小数；非法一律 0 */
function money(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

function readSubs(sc) {
  const v = readJson(subsFile(sc), []);
  if (!Array.isArray(v)) return [];
  return v.filter(x => x && typeof x.id === "string" && typeof x.name === "string");
}

function saveSubs(sc, arr) {
  writeJson(subsFile(sc), arr.slice(0, MAX_ITEMS));
}

/**
 * 加一条，或（带 id 且已存在）就地更新 —— 与 daily-store 的 upsert 约定一致。
 * @param opts {id?, createdAt?, updatedAt?, active?}
 */
function addSub(sc, name, amount, cycle, nextDate, opts) {
  const o = opts || {};
  const nm = clip(name, MAX_NAME);
  const amt = money(amount);
  if (!nm || amt <= 0) return null;
  const arr = readSubs(sc);
  const wantId = clientId(o.id);
  const now = new Date().toISOString();
  const cyc = cycle === "year" ? "year" : "month";

  if (wantId) {
    const i = arr.findIndex(x => x.id === wantId);
    if (i >= 0) {
      const it = arr[i];
      it.name = nm;
      it.amount = amt;
      it.cycle = cyc;
      if (nextDate) it.nextDate = clip(nextDate, 32);
      if (o.active !== undefined) it.active = o.active === true;
      it.updatedAt = now;
      saveSubs(sc, arr);
      return it;
    }
  }

  const item = {
    id: wantId || newId(),
    name: nm,
    amount: amt,
    cycle: cyc,
    nextDate: nextDate ? clip(nextDate, 32) : "",
    active: o.active !== false,
    createdAt: o.createdAt && !isNaN(Date.parse(o.createdAt)) ? o.createdAt : now,
    updatedAt: now
  };
  arr.unshift(item);
  saveSubs(sc, arr);
  return item;
}

function updateSub(sc, id, patch) {
  const arr = readSubs(sc);
  const i = arr.findIndex(x => x.id === id);
  if (i < 0) return null;
  const it = arr[i];
  if (patch && typeof patch.name === "string") {
    const nm = clip(patch.name, MAX_NAME);
    if (nm) it.name = nm;
  }
  if (patch && patch.amount !== undefined) {
    const amt = money(patch.amount);
    if (amt > 0) it.amount = amt;
  }
  if (patch && (patch.cycle === "month" || patch.cycle === "year")) it.cycle = patch.cycle;
  if (patch && typeof patch.nextDate === "string") it.nextDate = clip(patch.nextDate, 32);
  if (patch && typeof patch.active === "boolean") it.active = patch.active;
  it.updatedAt = new Date().toISOString();
  saveSubs(sc, arr);
  return it;
}

function deleteSub(sc, id) {
  const arr = readSubs(sc);
  const next = arr.filter(x => x.id !== id);
  if (next.length === arr.length) return false;
  saveSubs(sc, next);
  return true;
}

module.exports = { readSubs, addSub, updateSub, deleteSub, subsFile };
