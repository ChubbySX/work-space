// v2.3.0 回收站 / 待办 / 速查卡 的数据层测试
//
// 这层测试只碰 trash-store.js 与 daily-store.js，不需要起 HTTP 服务：
// 两个模块都是「传 sc（站点配置）进来，返回结果」的纯函数风格，
// 用临时目录当 uploadRoot 就能完整验证，跑得比起服务快一个数量级。
//
// 重点验证三件容易出错的事：
//  1. 还原时按 origin 放回**原来那个目录**（不能一律丢回相册）
//  2. 过期条目自动清掉（30 天自动彻底删除）
//  3. id 校验挡得住 ../ 穿越
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const trash = require("./trash-store");
const daily = require("./daily-store");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log("  ok   " + name); }
  catch (e) { fail++; console.log("  FAIL " + name + "\n       " + e.message); }
}

/** 造一个临时站点：uploadRoot 独立，siteRoot 也独立，避免碰到真实数据 */
function mkSite() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mu-trash-"));
  const siteRoot = path.join(base, "site");
  const uploadRoot = path.join(base, "upload");
  fs.mkdirSync(siteRoot, { recursive: true });
  fs.mkdirSync(uploadRoot, { recursive: true });
  return {
    base,
    sc: {
      key: "test",
      siteRoot,
      uploadRoot,
      albumsDir: "content/daily",
      thumbsDir: "content/.thumbs"
    }
  };
}

function touch(fp, body = "x") {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, body);
}

console.log("=== 回收站 ===");

t("移进回收站后原位置消失、列表里出现", () => {
  const { sc } = mkSite();
  const src = path.join(sc.siteRoot, "content/daily/杭州行/IMG_1.jpg");
  touch(src);
  const m = trash.moveToTrash(sc, src, { album: "杭州行", origin: "album" });
  assert.ok(m && m.id, "应返回 meta");
  assert.ok(!fs.existsSync(src), "原文件应已移走");
  const list = trash.listTrash(sc);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, "IMG_1.jpg");
  assert.strictEqual(list[0].album, "杭州行");
  assert.strictEqual(list[0].origin, "album");
});

t("过期时间 = 删除时间 + 30 天", () => {
  const { sc } = mkSite();
  const src = path.join(sc.siteRoot, "a.jpg");
  touch(src);
  const m = trash.moveToTrash(sc, src, { origin: "album" });
  const span = Date.parse(m.expireAt) - Date.parse(m.deletedAt);
  assert.strictEqual(span, 30 * 24 * 60 * 60 * 1000);
});

t("还原回相册：文件回到 albumsDir/<相册名>/", () => {
  const { sc } = mkSite();
  const src = path.join(sc.siteRoot, "content/daily/杭州行/IMG_2.jpg");
  touch(src, "hello");
  const m = trash.moveToTrash(sc, src, { album: "杭州行", origin: "album" });
  const target = path.join(sc.siteRoot, sc.albumsDir, m.album);
  assert.ok(trash.restoreFromTrash(sc, m.id, target), "还原应成功");
  assert.ok(fs.existsSync(src), "文件应回到原目录");
  assert.strictEqual(fs.readFileSync(src, "utf8"), "hello", "内容不应损坏");
  assert.strictEqual(trash.listTrash(sc).length, 0, "还原后回收站应清空");
});

t("还原「已压缩」的中间产物回已压缩目录，而不是相册", () => {
  const { sc } = mkSite();
  // 已压缩在 uploadRoot 的同级目录（与 process-uploads.js 的 STAGE/DONE 一致）
  const src = path.join(path.dirname(sc.uploadRoot), "已压缩", "IMG_3.jpg");
  touch(src, "compressed");
  const m = trash.moveToTrash(sc, src, { album: "", origin: "compressed" });
  assert.strictEqual(m.origin, "compressed");
  // bridge 的 restoreDirOf 对 compressed 给的就是这个目录
  const target = path.join(path.dirname(path.resolve(sc.uploadRoot)), "已压缩");
  assert.ok(trash.restoreFromTrash(sc, m.id, target));
  assert.ok(fs.existsSync(src), "应回到已压缩目录");
  assert.ok(!fs.existsSync(path.join(sc.siteRoot, sc.albumsDir, "IMG_3.jpg")), "不应跑进相册");
});

t("还原时目标已存在同名文件 → 加 _restored 后缀，不覆盖", () => {
  const { sc } = mkSite();
  const src = path.join(sc.siteRoot, "content/daily/杭州行/IMG_4.jpg");
  touch(src, "trashed");
  const m = trash.moveToTrash(sc, src, { album: "杭州行", origin: "album" });
  const target = path.join(sc.siteRoot, sc.albumsDir, m.album);
  touch(path.join(target, "IMG_4.jpg"), "existing");   // 回收站期间又放了同名的
  assert.ok(trash.restoreFromTrash(sc, m.id, target));
  assert.strictEqual(fs.readFileSync(path.join(target, "IMG_4.jpg"), "utf8"), "existing", "原文件不能被覆盖");
  assert.strictEqual(fs.readFileSync(path.join(target, "IMG_4_restored.jpg"), "utf8"), "trashed", "应另存为 _restored");
});

t("已过期条目：listTrash 顺手清掉，不再返回", () => {
  const { sc } = mkSite();
  const src = path.join(sc.siteRoot, "old.jpg");
  touch(src);
  const m = trash.moveToTrash(sc, src, { origin: "album" });
  // 把 expireAt 改到过去
  const metaPath = path.join(trash.trashRoot(sc), m.id, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  meta.expireAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(metaPath, JSON.stringify(meta));

  const list = trash.listTrash(sc);
  assert.strictEqual(list.length, 0, "过期条目不应出现在列表里");
  assert.ok(!fs.existsSync(path.join(trash.trashRoot(sc), m.id)), "过期目录应被删掉");
});

t("id 穿越防护：../ 与绝对路径都被拒", () => {
  const { sc } = mkSite();
  assert.strictEqual(trash.metaOf(sc, "../../etc/passwd"), null);
  assert.strictEqual(trash.purgeOne(sc, "../.."), false);
  assert.strictEqual(trash.restoreFromTrash(sc, "../x", sc.uploadRoot), false);
});

t("彻底删除单条与清空", () => {
  const { sc } = mkSite();
  for (let i = 0; i < 3; i++) {
    const src = path.join(sc.siteRoot, `p${i}.jpg`);
    touch(src);
    trash.moveToTrash(sc, src, { origin: "album" });
  }
  assert.strictEqual(trash.listTrash(sc).length, 3);
  const first = trash.listTrash(sc)[0];
  assert.ok(trash.purgeOne(sc, first.id));
  assert.strictEqual(trash.listTrash(sc).length, 2);
  assert.strictEqual(trash.purgeAll(sc), 2);
  assert.strictEqual(trash.listTrash(sc).length, 0);
});

t("不存在的文件移进回收站返回 null（不抛异常）", () => {
  const { sc } = mkSite();
  assert.strictEqual(trash.moveToTrash(sc, path.join(sc.siteRoot, "nope.jpg"), { origin: "album" }), null);
});

console.log("\n=== 待办 ===");

t("新增 → 列表第一条是新加的", () => {
  const { sc } = mkSite();
  assert.ok(daily.addTodo(sc, "买牛奶"));
  daily.addTodo(sc, "交电费");
  const list = daily.readTodos(sc);
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].text, "交电费", "新条目应在最前");
  assert.strictEqual(list[0].done, false);
});

t("空文本被拒", () => {
  const { sc } = mkSite();
  assert.strictEqual(daily.addTodo(sc, "   "), null);
  assert.strictEqual(daily.addTodo(sc, null), null);
});

t("勾选完成带 doneAt，取消勾选清空 doneAt", () => {
  const { sc } = mkSite();
  const it = daily.addTodo(sc, "还书");
  const done = daily.updateTodo(sc, it.id, { done: true });
  assert.strictEqual(done.done, true);
  assert.ok(done.doneAt, "应记完成时间");
  const undone = daily.updateTodo(sc, it.id, { done: false });
  assert.strictEqual(undone.done, false);
  assert.strictEqual(undone.doneAt, null);
});

t("改文本 / 删单条 / 清空已完成", () => {
  const { sc } = mkSite();
  const a = daily.addTodo(sc, "A");
  const b = daily.addTodo(sc, "B");
  assert.strictEqual(daily.updateTodo(sc, a.id, { text: "A2" }).text, "A2");
  assert.ok(daily.deleteTodo(sc, b.id));
  assert.strictEqual(daily.readTodos(sc).length, 1);

  const c = daily.addTodo(sc, "C");
  daily.updateTodo(sc, c.id, { done: true });
  assert.strictEqual(daily.clearDoneTodos(sc), 1, "应清掉 1 条已完成");
  assert.strictEqual(daily.readTodos(sc).length, 1, "未完成的 A2 应保留");
});

t("超长文本被截断到 200 字", () => {
  const { sc } = mkSite();
  const it = daily.addTodo(sc, "x".repeat(500));
  assert.strictEqual(it.text.length, 200);
});

t("换行被压成空格（单行展示）", () => {
  const { sc } = mkSite();
  const it = daily.addTodo(sc, "第一行\n第二行");
  assert.strictEqual(it.text, "第一行 第二行");
});

t("改不存在的 id 返回 null", () => {
  const { sc } = mkSite();
  assert.strictEqual(daily.updateTodo(sc, "nope", { done: true }), null);
  assert.strictEqual(daily.deleteTodo(sc, "nope"), false);
});

console.log("\n=== 速查卡 ===");

t("新增卡片，非法字段名被过滤", () => {
  const { sc } = mkSite();
  const it = daily.addKit(sc, "家的Wi-Fi", "wifi", {
    "密码": "12345678",
    "名称": "TP-LINK",
    "bad-key!": "应被过滤",
    "": "空键应被过滤"
  });
  assert.ok(it);
  assert.deepStrictEqual(Object.keys(it.fields).sort(), ["名称", "密码"].sort());
  assert.strictEqual(it.kind, "wifi");
});

t("未知 kind 退化成 other", () => {
  const { sc } = mkSite();
  assert.strictEqual(daily.addKit(sc, "X", "weird", {}).kind, "other");
});

t("改标题 / 改字段 / 删卡", () => {
  const { sc } = mkSite();
  const it = daily.addKit(sc, "身份证", "id", { "号码": "3301" });
  assert.strictEqual(daily.updateKit(sc, it.id, { title: "身份证号" }).title, "身份证号");
  const upd = daily.updateKit(sc, it.id, { fields: { "号码": "3302", "有效期": "2030" } });
  assert.strictEqual(upd.fields["号码"], "3302");
  assert.strictEqual(upd.fields["有效期"], "2030");
  assert.ok(daily.deleteKit(sc, it.id));
  assert.strictEqual(daily.readKit(sc).length, 0);
});

t("数据落盘可复读（模拟重启桥接）", () => {
  const { sc } = mkSite();
  daily.addTodo(sc, "持久化测试");
  daily.addKit(sc, "银行", "bank", { "卡号": "6222" });
  // 清掉 require 缓存模拟重启，直接读文件内容
  const todoRaw = JSON.parse(fs.readFileSync(path.join(sc.uploadRoot, "_todo.json"), "utf8"));
  const kitRaw = JSON.parse(fs.readFileSync(path.join(sc.uploadRoot, "_kit.json"), "utf8"));
  assert.strictEqual(todoRaw[0].text, "持久化测试");
  assert.strictEqual(kitRaw[0].title, "银行");
});

t("损坏的 JSON 不会让读取崩掉（返回空数组）", () => {
  const { sc } = mkSite();
  fs.writeFileSync(path.join(sc.uploadRoot, "_todo.json"), "{ 这不是 json", "utf8");
  assert.deepStrictEqual(daily.readTodos(sc), []);
});

console.log("\n" + (fail ? `✗ ${fail} 失败 / ` : "") + `${pass} 通过`);
process.exit(fail ? 1 : 0);
