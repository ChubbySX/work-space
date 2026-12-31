// v2.6.0 场景 ②：储蓄目标（心愿单）数据层
//
// 一条目标 = 名字 + 目标金额 + 已存金额 + 优先级。优先级是个整数，越小越靠前，
// App 端「上移」就是把两条的 prio 交换。
//
// 存入记录单独存一个数组（_goal_log.json）：它是流水，会一直变长，
// 和目标本体放在一个文件里会让「改个名字」也要重写整份流水。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_ITEMS = 200;
const MAX_LOG = 500;
const MAX_NAME = 60;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

function goalsFile(sc) { return path.join(path.resolve(sc.uploadRoot), "_goals.json"); }
function logFile(sc) { return path.join(path.resolve(sc.uploadRoot), "_goal_log.json"); }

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

function money(v) {
  const n = Number(v);
  if (!isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

function readGoals(sc) {
  const v = readJson(goalsFile(sc), []);
  if (!Array.isArray(v)) return [];
  const list = v.filter(x => x && typeof x.id === "string" && typeof x.name === "string");
  // 优先级永远是一段连续整数：读取时就归一，避免客户端看到 1,1,3 这种空洞
  list.sort((a, b) => (a.prio || 0) - (b.prio || 0));
  list.forEach((g, i) => { g.prio = i + 1; });
  return list;
}

function saveGoals(sc, arr) {
  writeJson(goalsFile(sc), arr.slice(0, MAX_ITEMS));
}

function readLog(sc) {
  const v = readJson(logFile(sc), []);
  return Array.isArray(v) ? v.slice(0, MAX_LOG) : [];
}

function saveLog(sc, arr) {
  writeJson(logFile(sc), arr.slice(0, MAX_LOG));
}

function addGoal(sc, name, target, opts) {
  const o = opts || {};
  const nm = clip(name, MAX_NAME);
  const tg = money(target);
  if (!nm || tg <= 0) return null;
  const arr = readGoals(sc);
  const wantId = clientId(o.id);
  const now = new Date().toISOString();

  if (wantId) {
    const i = arr.findIndex(x => x.id === wantId);
    if (i >= 0) {
      const g = arr[i];
      g.name = nm;
      g.target = tg;
      if (o.saved !== undefined) g.saved = Math.min(money(o.saved), tg);
      if (typeof o.prio === "number" && o.prio > 0) g.prio = Math.round(o.prio);
      saveGoals(sc, arr);
      return g;
    }
  }

  const item = {
    id: wantId || newId(),
    name: nm,
    target: tg,
    saved: money(o.saved),
    icon: clip(o.icon || "🎯", 8) || "🎯",
    prio: arr.length + 1,
    createdAt: o.createdAt && !isNaN(Date.parse(o.createdAt)) ? o.createdAt : now,
    updatedAt: now
  };
  arr.push(item);
  saveGoals(sc, arr);
  return item;
}

function updateGoal(sc, id, patch) {
  const arr = readGoals(sc);
  const i = arr.findIndex(x => x.id === id);
  if (i < 0) return null;
  const g = arr[i];
  if (patch && typeof patch.name === "string") {
    const nm = clip(patch.name, MAX_NAME);
    if (nm) g.name = nm;
  }
  if (patch && patch.target !== undefined) {
    const tg = money(patch.target);
    if (tg > 0) g.target = tg;
  }
  if (patch && patch.saved !== undefined) {
    g.saved = Math.min(money(patch.saved), g.target);
  }
  if (patch && typeof patch.icon === "string" && patch.icon.trim()) g.icon = clip(patch.icon, 8);
  if (patch && typeof patch.prio === "number" && patch.prio > 0) {
    // 换位而不是直接改数：优先级是一段连续整数，直接改会产生并列，
    // 读取时再归一就回到「先来后到」，用户点了上移却没动。
    const want = Math.round(patch.prio);
    const j = arr.findIndex(x => x.prio === want);
    if (j >= 0 && j !== i) {
      const other = arr[j];
      const tmp = g.prio;
      g.prio = want;
      other.prio = tmp;
    } else {
      g.prio = want;
    }
  }
  g.updatedAt = new Date().toISOString();
  saveGoals(sc, arr);
  return g;
}

function deleteGoal(sc, id) {
  const arr = readGoals(sc);
  const next = arr.filter(x => x.id !== id);
  if (next.length === arr.length) return false;
  saveGoals(sc, next);
  return true;
}

/**
 * 存入：给目标加钱并记一条流水。
 *
 * 这里只改目标本身，**不写记账**——「存入目标」那笔收入由 App 端在
 * 同一个操作里一并提交，两步都成功才算成功（App 端失败会回滚）。
 * 为什么不在桥接里偷偷写：记账的数据源是 ledger-engine，桥接只是转发，
 * 跨两个引擎的写入没有事务，写坏了不好查。
 *
 * @return {goal, logItem} 或 null（目标不存在 / 金额非法）
 */
function depositGoal(sc, id, amount, note) {
  const arr = readGoals(sc);
  const i = arr.findIndex(x => x.id === id);
  if (i < 0) return null;
  const amt = money(amount);
  if (amt <= 0) return null;
  const g = arr[i];
  g.saved = Math.min(g.saved + amt, g.target);
  g.updatedAt = new Date().toISOString();
  saveGoals(sc, arr);

  const log = readLog(sc);
  const item = {
    id: newId(),
    goalId: g.id,
    goalName: g.name,
    amount: amt,
    note: clip(note || "", 80),
    at: new Date().toISOString()
  };
  log.unshift(item);
  saveLog(sc, log);
  return { goal: g, logItem: item };
}

module.exports = {
  readGoals, addGoal, updateGoal, deleteGoal, depositGoal,
  readLog, goalsFile, logFile
};
