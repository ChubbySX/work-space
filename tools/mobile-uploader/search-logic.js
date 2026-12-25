'use strict';
// search-logic.js — v2.5.0 全局搜索的纯逻辑层
//
// 六个模块的数据形态完全不同（聊天是 history.json 数组、记账是 ledger.records、
// 待办/速查卡是 _todo.json / _kit.json、回收站是每条目一个 meta.json、相册是目录扫描），
// 但「怎么匹配、怎么截片段、怎么判时间范围、怎么截断」必须是同一套，
// 否则用户会在不同分组里看到互相矛盾的结果。
//
// 本文件只做纯计算，**不碰文件系统**：数据由 bridge.js 读好再传进来。
// 这样单测可以直接构造数组，不必准备真实目录，也不会因为本机数据变化而红。

// 每个模块最多返回多少条，以及总量上限。
// 为什么要封顶：桥接是单线程的，搜一个「的」字如果要把六模块全量结果序列化回去，
// 会卡住所有并发请求（包括正在传的分片）。宁可少给几条，也不能拖死服务。
const MAX_PER_MODULE = 50;
const MAX_TOTAL = 300;
// 摘要片段在命中位置两侧各取多少字
const SNIPPET_RADIUS = 40;
// 查询串长度上限，防止有人拿超长串来打匹配
const MAX_QUERY_LEN = 100;

/** 安全地转成小写字符串，供不区分大小写的匹配用。 */
function lower(v) {
  return String(v == null ? "" : v).toLowerCase();
}

/** 本地日历日（YYYY-MM-DD）。
 *
 * 刻意不用 toISOString：那是 UTC，晚上 8 点之后会把「今天」算成明天，
 * 用户按日期筛选就会莫名其妙少一天。 */
function dayKeyLocal(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 把「已经是 YYYY-MM-DD 的字符串」或「ISO 时间戳」统一成本地日历日。 */
function dayKeyOf(v) {
  if (typeof v === 'number') return dayKeyLocal(v);
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const t = Date.parse(s);
  return isNaN(t) ? '' : dayKeyLocal(t);
}

/**
 * 构造时间范围。from / to 都是「本地日历日」，**两端都包含**。
 *
 * 边界说明（需求要求写死，不能靠猜）：
 *   - from=2026-12-01、to=2026-12-25 → 包含 12-01 与 12-25 当天的全部内容；
 *   - 只给 from → 到今为止；只给 to → 从最早开始；
 *   - 都不给 → 不限时间（返回 null）。
 * 没有时间戳的条目（例如老数据缺 ts）在设了范围时**不出现**，
 * 因为无法证明它落在范围内，宁可漏掉也不给出错误的时间归属。
 */
function makeRange(from, to) {
  const f = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '').trim()) ? String(from).trim() : '';
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '').trim()) ? String(to).trim() : '';
  if (!f && !t) return null;
  return { from: f || '0000-00-00', to: t || '9999-99-99' };
}

function inRange(day, range) {
  if (!range) return true;
  if (!day) return false;
  return day >= range.from && day <= range.to;
}

/** 命中判断：不区分大小写的子串匹配。
 *
 * 相册的「配文正文」与「#标签」走的是同一个匹配——标签本身就是配文里的一段文本
 * （ai-caption.js 写进 .txt 的格式是「1-2 句 + #标签」），
 * 所以搜 `海边` 能命中正文里的海边，也能命中 `#海边旅行`，不需要单独解析标签。 */
function hit(text, qLower) {
  if (!qLower) return false;
  return lower(text).indexOf(qLower) >= 0;
}

/** 截一段带省略号的摘要，命中位置尽量居中。 */
function snip(text, qLower, radius) {
  const t = String(text == null ? '' : text);
  if (!t) return '';
  const r = radius || SNIPPET_RADIUS;
  const i = qLower ? t.toLowerCase().indexOf(qLower) : -1;
  if (i < 0) return t.length > r * 2 ? t.slice(0, r * 2) + '…' : t;
  const s = Math.max(0, i - r);
  const e = Math.min(t.length, i + qLower.length + r);
  return (s > 0 ? '…' : '') + t.slice(s, e) + (e < t.length ? '…' : '');
}

/** 统一的结果条目工厂：保证每个分组返回的字段名一致，App 端一套渲染即可。 */
function item(module, id, title, snippet, ts, extra) {
  // ts 有两种来源：日期字符串（记账的 "2026-12-25"）与毫秒数（相册的 mtime）。
  // 一律归一成 ISO 字符串，否则 sort 里 Date.parse(数字字符串) 会得到 NaN，
  // 整个分组的时间排序就全乱（NaN 比较恒 false，顺序取决于原始顺序）。
  const tsStr = typeof ts === 'number'
    ? (isNaN(ts) ? '' : new Date(ts).toISOString())
    : String(ts == null ? '' : ts);
  const o = {
    module,
    id: String(id == null ? '' : id),
    title: String(title == null ? '' : title),
    snippet: String(snippet == null ? '' : snippet),
    ts: tsStr,
    day: dayKeyOf(tsStr),
  };
  if (extra) for (const k of Object.keys(extra)) o[k] = extra[k];
  return o;
}

/** 截断：先按时间倒序，再取前 n 条。返回是否发生过截断。 */
function take(list, n) {
  list.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0));
  return { items: list.slice(0, n), cut: list.length > n };
}

// ---------- 各模块 ----------

/** 聊天：history.json 的 {role, content, ts, mode} 数组。
 * 钱包卡没有正文，用「转账 / 红包」参与匹配，和 ChatLogic2.search 的做法一致。 */
function searchChat(items, q, n, range) {
  if (!Array.isArray(items)) return { items: [], cut: false };
  const out = [];
  for (const o of items) {
    if (!o || typeof o !== 'object') continue;
    const day = dayKeyOf(o.ts);
    if (!inRange(day, range)) continue;
    const w = o.wallet;
    const text = w
      ? [w.kind === 'hongbao' ? '红包' : '转账', w.note || '', w.amount ? String(w.amount) + '元' : ''].join(' ')
      : String(o.content || '');
    if (!hit(text, q)) continue;
    out.push(item('chat', String(o.ts || '') + ':' + String(o.role || ''), o.role === 'me' ? '我' : '上官',
      snip(text, q), o.ts, { role: o.role || '', mode: o.mode || '' }));
  }
  return take(out, n);
}

/** 记账：ledger.records 的 {id, type, date, amount|total, category, item, note}。
 *
 * 三个文本字段都要搜（都来自 core.js 的 sanitizeRecord 白名单）：
 *   category 分类（餐饮/交通…）、item 物品名、note 备注。
 * 早期版本只搜了 category + note，结果「十周年折现」「生活费」这类只写在 item 上的记录
 * 一条都搜不到——真机验证时才发现，必须三个都参与匹配。 */
function searchLedger(records, q, n, range) {
  if (!Array.isArray(records)) return { items: [], cut: false };
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const day = dayKeyOf(r.date);
    if (!inRange(day, range)) continue;
    const cat = String(r.category || '');
    const it = String(r.item || '');
    const note = String(r.note || '');
    const money = r.type === 'installment' ? r.total : r.amount;
    const typeName = r.type === 'installment' ? '分期' : (r.type === 'income' ? '收入' : '消费');
    const text = [it, cat, note, typeName, money != null ? String(money) + '元' : ''].join(' ');
    if (!hit(text, q)) continue;
    // 标题优先用物品名（最能说明这笔钱花在哪），没有才退回分类
    const title = it || cat || typeName;
    const body = hit(it, q) ? it : (hit(note, q) ? note : (hit(cat, q) ? cat : title));
    out.push(item('ledger', r.id, title, snip(body, q), r.date,
      { type: r.type || '', amount: money == null ? null : money, date: r.date || '', item: it, category: cat }));
  }
  return take(out, n);
}

/** 待办：_todo.json 的 {id, text, done, due, createdAt}。 */
function searchTodo(items, q, n, range) {
  if (!Array.isArray(items)) return { items: [], cut: false };
  const out = [];
  for (const o of items) {
    if (!o || typeof o !== 'object') continue;
    const day = dayKeyOf(o.createdAt);
    if (!inRange(day, range)) continue;
    const text = [String(o.text || ''), String(o.due || '')].join(' ');
    if (!hit(text, q)) continue;
    out.push(item('todo', o.id, String(o.text || ''), snip(String(o.text || ''), q), o.createdAt,
      { done: o.done === true, due: String(o.due || '') }));
  }
  return take(out, n);
}

/** 速查卡：_kit.json 的 {id, title, kind, fields, createdAt}。 */
function searchKit(items, q, n, range) {
  if (!Array.isArray(items)) return { items: [], cut: false };
  const out = [];
  for (const o of items) {
    if (!o || typeof o !== 'object') continue;
    const day = dayKeyOf(o.createdAt);
    if (!inRange(day, range)) continue;
    const title = String(o.title || '');
    // fields 是任意键值对，把值拼起来一起搜（比如「常用信息」里的银行卡号后四位）
    const vals = o.fields && typeof o.fields === 'object'
      ? Object.values(o.fields).map((v) => String(v == null ? '' : v)).join(' ')
      : '';
    const text = [title, vals].join(' ');
    if (!hit(text, q)) continue;
    out.push(item('kit', o.id, title, snip(hit(title, q) ? title : vals, q), o.createdAt,
      { kind: String(o.kind || '') }));
  }
  return take(out, n);
}

/** 回收站：每个条目一个 meta {name, album, site, deletedAt, expireAt, origin}。 */
function searchTrash(items, q, n, range) {
  if (!Array.isArray(items)) return { items: [], cut: false };
  const out = [];
  for (const o of items) {
    if (!o || typeof o !== 'object') continue;
    const day = dayKeyOf(o.deletedAt);
    if (!inRange(day, range)) continue;
    const name = String(o.name || '');
    const album = String(o.album || '');
    if (!hit([name, album].join(' '), q)) continue;
    out.push(item('trash', o.id || name, name, snip(album ? album + ' · ' + name : name, q), o.deletedAt,
      { album, origin: String(o.origin || '') }));
  }
  return take(out, n);
}

/** 相册：{album, name, base, thumb, caption, mtime}。
 *
 * 三种匹配方式（需求要求全要）：
 *   1. 配文正文 + #标签 —— 搜 caption；
 *   2. 相册名 / 文件名 —— 搜 album 与 name；
 *   3. 时间范围 —— 用 mtime 折算成本地日。
 * 注意这里**不受 /album/timeline 的 200 张上限影响**：照片数组由调用方全量给出。 */
function searchAlbum(photos, q, n, range) {
  if (!Array.isArray(photos)) return { items: [], cut: false };
  const out = [];
  for (const p of photos) {
    if (!p || typeof p !== 'object') continue;
    const day = dayKeyOf(p.mtime);
    if (!inRange(day, range)) continue;
    const album = String(p.album || '');
    const name = String(p.name || '');
    const caption = String(p.caption || '');
    if (!hit([caption, album, name].join(' '), q)) continue;
    // 摘要优先给配文（那是最有信息量的一段），配文没命中就退到相册名
    const body = hit(caption, q) ? caption : album + ' / ' + name;
    out.push(item('album', album + '/' + name, name, snip(body, q), p.mtime,
      { album, name, base: String(p.base || ''), thumb: String(p.thumb || '') }));
  }
  return take(out, n);
}

/**
 * 聚合入口。data = {chat, ledger, todo, kit, trash, album}，缺哪个就按空处理。
 * 返回 {ok, q, groups:{...}, total, truncated}。
 */
function aggregate(data, q, opts) {
  const o = opts || {};
  const raw = String(q == null ? '' : q).trim();
  if (!raw) return { ok: false, error: 'empty query' };
  if (raw.length > MAX_QUERY_LEN) return { ok: false, error: 'query too long' };
  const qLower = raw.toLowerCase();
  const n = Math.max(1, Math.min(MAX_PER_MODULE, o.limit || 20));
  const range = o.range || null;
  const d = data || {};
  const groups = {
    chat: searchChat(d.chat, qLower, n, range),
    ledger: searchLedger(d.ledger, qLower, n, range),
    todo: searchTodo(d.todo, qLower, n, range),
    kit: searchKit(d.kit, qLower, n, range),
    trash: searchTrash(d.trash, qLower, n, range),
    album: searchAlbum(d.album, qLower, n, range),
  };
  // 总量二次封顶：六个模块各自 50 条，加起来可能 300+，超了就从最大的分组往下削
  let total = 0;
  let truncated = false;
  for (const k of Object.keys(groups)) {
    if (groups[k].cut) truncated = true;
    total += groups[k].items.length;
  }
  if (total > MAX_TOTAL) {
    truncated = true;
    let over = total - MAX_TOTAL;
    // 从条目最多的分组开始削，保证每个分组都还留得下一些结果
    const order = Object.keys(groups).sort((a, b) => groups[b].items.length - groups[a].items.length);
    for (const k of order) {
      if (over <= 0) break;
      const cut = Math.min(over, Math.floor(groups[k].items.length / 2));
      if (cut > 0) { groups[k].items = groups[k].items.slice(0, groups[k].items.length - cut); over -= cut; }
    }
    // 削完之后必须重算 total——否则界面显示的条数和实际能滚动的条数对不上
    total = Object.keys(groups).reduce((s, k) => s + groups[k].items.length, 0);
  }
  return {
    ok: true,
    q: raw,
    from: range ? range.from : '',
    to: range ? range.to : '',
    at: new Date().toISOString(),
    total,
    truncated,
    groups: {
      chat: groups.chat.items,
      ledger: groups.ledger.items,
      todo: groups.todo.items,
      kit: groups.kit.items,
      trash: groups.trash.items,
      album: groups.album.items,
    },
  };
}

module.exports = {
  MAX_PER_MODULE, MAX_TOTAL, MAX_QUERY_LEN,
  dayKeyLocal, dayKeyOf, makeRange, inRange, hit, snip,
  searchChat, searchLedger, searchTodo, searchKit, searchTrash, searchAlbum,
  aggregate,
};
