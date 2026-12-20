// v2.3.0 场景 #17 / #18：「日常」数据层（随手待办 + 常用信息速查卡）
//
// 两个东西都不大，但都是「随时加一条」的高频操作，所以：
//  - 存在站点自己的 uploadRoot 下（和 _inbox.json 同一个位置），按站点天然隔离
//  - 写入走「临时文件 + rename」的原子替换：手机上边加边断电也不会留下半截 JSON
//  - 每条都带 id 与 createdAt，App 端按 id 做增删改，不靠数组下标（下标会被并发写打乱）
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_ITEMS = 500;          // 单站上限，防 App 端被撑爆
const MAX_TEXT = 200;           // 单条文本上限

function todoFile(sc) { return path.join(path.resolve(sc.uploadRoot), "_todo.json"); }
function kitFile(sc) { return path.join(path.resolve(sc.uploadRoot), "_kit.json"); }

function readJson(fp, fallback) {
  try {
    const raw = fs.readFileSync(fp, "utf8");
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch { return fallback; }
}

/** 原子写：先写 .tmp 再 rename，避免读到写了一半的文件 */
function writeJson(fp, obj) {
  const tmp = fp + "." + process.pid + ".tmp";
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, fp);
}

function newId() { return crypto.randomBytes(6).toString("hex"); }

function clip(s, n = MAX_TEXT) {
  const t = String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim();
  return t.length > n ? t.slice(0, n) : t;
}

// ---------------- 待办 ----------------

function readTodos(sc) {
  const v = readJson(todoFile(sc), []);
  if (!Array.isArray(v)) return [];
  return v.filter(x => x && typeof x.id === "string" && typeof x.text === "string");
}

function saveTodos(sc, arr) {
  writeJson(todoFile(sc), arr.slice(0, MAX_ITEMS));
}

/** 加一条。返回新条目；文本为空返回 null。 */
function addTodo(sc, text, due) {
  const t = clip(text);
  if (!t) return null;
  const arr = readTodos(sc);
  const item = {
    id: newId(),
    text: t,
    done: false,
    due: due ? clip(due, 32) : "",
    createdAt: new Date().toISOString()
  };
  arr.unshift(item);
  saveTodos(sc, arr);
  return item;
}

/** 改一条：done / text / due 任意子集。返回改后的条目或 null。 */
function updateTodo(sc, id, patch) {
  const arr = readTodos(sc);
  const i = arr.findIndex(x => x.id === id);
  if (i < 0) return null;
  const it = arr[i];
  if (patch && typeof patch.done === "boolean") {
    it.done = patch.done;
    it.doneAt = patch.done ? new Date().toISOString() : null;
  }
  if (patch && typeof patch.text === "string") {
    const t = clip(patch.text);
    if (t) it.text = t;
  }
  if (patch && typeof patch.due === "string") it.due = clip(patch.due, 32);
  saveTodos(sc, arr);
  return it;
}

function deleteTodo(sc, id) {
  const arr = readTodos(sc);
  const next = arr.filter(x => x.id !== id);
  if (next.length === arr.length) return false;
  saveTodos(sc, next);
  return true;
}

/** 清掉已完成（「清掉已完成」按钮）。返回清掉的条数。 */
function clearDoneTodos(sc) {
  const arr = readTodos(sc);
  const next = arr.filter(x => !x.done);
  saveTodos(sc, next);
  return arr.length - next.length;
}

// ---------------- 速查卡 ----------------

// 卡片类型：wifi / address / id / bank / other。
// 类型只影响图标与副标题，不限制字段——用户想往 wifi 里塞备注也允许。
const KIT_KINDS = ["wifi", "address", "id", "bank", "other"];

function readKit(sc) {
  const v = readJson(kitFile(sc), []);
  if (!Array.isArray(v)) return [];
  return v.filter(x => x && typeof x.id === "string" && typeof x.title === "string");
}

function saveKit(sc, arr) {
  writeJson(kitFile(sc), arr.slice(0, MAX_ITEMS));
}

/**
 * 加一张卡。
 * fields 是 { key: value } 的扁平对象，key 只允许中英文、数字与下划线，
 * 这样 App 端渲染时不用管字段名里的特殊字符。
 */
function addKit(sc, title, kind, fields) {
  const t = clip(title, 60);
  if (!t) return null;
  const arr = readKit(sc);
  const clean = {};
  if (fields && typeof fields === "object") {
    for (const [k, v] of Object.entries(fields)) {
      if (!/^[\w\u4e00-\u9fa5]{1,24}$/.test(k)) continue;
      const val = clip(v, 500);
      if (val) clean[k] = val;
    }
  }
  const item = {
    id: newId(),
    title: t,
    kind: KIT_KINDS.includes(kind) ? kind : "other",
    fields: clean,
    createdAt: new Date().toISOString()
  };
  arr.unshift(item);
  saveKit(sc, arr);
  return item;
}

function updateKit(sc, id, patch) {
  const arr = readKit(sc);
  const i = arr.findIndex(x => x.id === id);
  if (i < 0) return null;
  const it = arr[i];
  if (patch && typeof patch.title === "string") {
    const t = clip(patch.title, 60);
    if (t) it.title = t;
  }
  if (patch && typeof patch.kind === "string" && KIT_KINDS.includes(patch.kind)) it.kind = patch.kind;
  if (patch && patch.fields && typeof patch.fields === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(patch.fields)) {
      if (!/^[\w\u4e00-\u9fa5]{1,24}$/.test(k)) continue;
      const val = clip(v, 500);
      if (val) clean[k] = val;
    }
    it.fields = clean;
  }
  saveKit(sc, arr);
  return it;
}

function deleteKit(sc, id) {
  const arr = readKit(sc);
  const next = arr.filter(x => x.id !== id);
  if (next.length === arr.length) return false;
  saveKit(sc, next);
  return true;
}

module.exports = {
  KIT_KINDS,
  readTodos, addTodo, updateTodo, deleteTodo, clearDoneTodos,
  readKit, addKit, updateKit, deleteKit
};
