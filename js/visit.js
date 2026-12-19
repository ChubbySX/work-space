/*
 * v2.0.0 #13 网站访问小报（周报模式）
 *
 * 用户确认的设计：访客不是每开一个页面就往你电脑 POST 一次，而是**本地攒一周**，
 * 满 7 天（或攒满 200 次）才发一次汇总。这样电脑没开、或访客只来一次，都不会产生
 * 任何请求；数据丢了也只丢一周，不会因为某次上传失败就完全断档。
 *
 * 统计口径（尽量少收集）：
 *   - 不采集 IP、不采集 UA 原文，只在服务端取 UA 里的浏览器大类
 *   - 页面按 pathname 归并，去掉 query 和 hash
 *   - 时间只记到天（本地时区），不记具体时刻
 *
 * 端点：POST http://<你的电脑>:8390/visit  body = { site, days: [{ day, hits, pages: {path: n} }] }
 */
(function () {
  "use strict";

  var KEY = "mu_visit_v1";       // localStorage 键
  var WEEK_MS = 7 * 24 * 3600 * 1000;
  var MAX_QUEUE = 200;           // 攒满这么多次就提前发，避免 localStorage 无限增长
  var ENDPOINT = "/visit";       // 相对当前站点根：仅当站点就部署在桥接上才有效

  // 桥接地址。留空 = 自动探测：只有当页面本身就是从桥接（8390）提供的，
  // 才往同源发；部署在 GitHub Pages 时自动探测失败 → 一个请求都不发。
  // 想强制指定就填完整地址，例如 "http://100.64.0.5:8390"。
  var BRIDGE = "";

  // v2.0.0 自检修复：原先只在 location.port === "8390" 时才算「在桥接上打开」，
  // 部署到 GitHub Pages 后一个请求都不发，/visit-stats 永远是 0（实测 total:0）。
  // 现在多一条路：页面里若有 window.__MU_BRIDGE__（构建时注入你电脑的地址）就用它。
  // 两者都没有仍然不发——绝不猜地址，也不往第三方泄漏访问数据。
  function bridgeBase() {
    if (BRIDGE) return BRIDGE.replace(/\/+$/, "");
    // 桥接默认端口；只有同源且端口对得上才认为是「在桥接上打开」
    if (location.port === "8390") return location.origin;
    var inj = window.__MU_BRIDGE__;
    if (typeof inj === "string" && /^https?:\/\//.test(inj)) return inj.replace(/\/+$/, "");
    return "";
  }

  function today() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      var j = raw ? JSON.parse(raw) : null;
      if (!j || typeof j !== "object") return { since: Date.now(), days: {} };
      if (!j.days || typeof j.days !== "object") j.days = {};
      if (!j.since) j.since = Date.now();
      return j;
    } catch (e) {
      return { since: Date.now(), days: {} };
    }
  }

  function save(j) {
    try { localStorage.setItem(KEY, JSON.stringify(j)); } catch (e) { /* 隐私模式下写不进，放弃统计 */ }
  }

  function countOf(j) {
    var n = 0;
    for (var k in j.days) if (Object.prototype.hasOwnProperty.call(j.days, k)) n += j.days[k].hits || 0;
    return n;
  }

  function bump() {
    var j = load();
    var d = today();
    var cur = j.days[d] || { hits: 0, pages: {} };
    cur.hits = (cur.hits || 0) + 1;
    var p = location.pathname || "/";
    cur.pages[p] = (cur.pages[p] || 0) + 1;
    j.days[d] = cur;
    save(j);
    if (countOf(j) >= MAX_QUEUE) flush();
  }

  /** 把攒着的数据发出去。成功才清空；失败原样留着等下一周。 */
  function flush() {
    var j = load();
    if (countOf(j) === 0) return;
    if (Date.now() - j.since < WEEK_MS && countOf(j) < MAX_QUEUE) return; // 还没攒够一周
    var base = bridgeBase();
    if (!base) {
      // 页面不是从桥接打开的（例如 GitHub Pages）：不发任何请求，数据留在本地
      return;
    }
    var body = JSON.stringify({ site: (document.documentElement.getAttribute("data-site") || "personal"), days: j.days });
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", base + ENDPOINT, true);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          save({ since: Date.now(), days: {} });
        }
      };
      xhr.send(body);
    } catch (e) { /* 发不出去就留着 */ }
  }

  /**
   * v2.1.0：本地/局域网打开网站时，把桥接地址装进 window.__MU_BRIDGE__。
   *
   * js/bridge-local.js 由桥接启动时生成、且被 .gitignore 排除，永远不会推到 GitHub Pages。
   * 所以这段只在本机预览（127.0.0.1 / localhost）或局域网（10./172.16-31./192.168.）打开时
   * 才去加载；公网访客打开时这个文件 404，onerror 静默忽略，一个请求都不发。
   */
  function isLocalishHost(h) {
    if (!h) return false;
    if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
    if (/^192\.168\./.test(h)) return true;
    if (/^10\./.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    return false;
  }

  function ensureLocalBridge(done) {
    if (bridgeBase()) { done(); return; }
    if (!isLocalishHost(location.hostname)) return;   // 公网站点：不加载、不请求
    var s = document.createElement("script");
    s.src = "js/bridge-local.js";
    s.async = true;
    s.onload = function () { try { done(); } catch (e) {} };
    s.onerror = function () { /* 文件不在就是公网环境，什么也不做 */ };
    (document.head || document.documentElement).appendChild(s);
  }

  try {
    bump();
    // 每次进入页面顺带检查一次「是不是该发了」，不需要定时器
    ensureLocalBridge(flush);
  } catch (e) { /* 统计失败绝不能影响页面 */ }
})();
