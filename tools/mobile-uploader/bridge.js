// bridge.js — mobile-uploader bridge: pure node HTTP server (no deps)
// Multi-site: supports routing uploads/albums/thumbs per-site via ?site=<key>
// POST   /upload {origName,name,data(base64),tag,site}   legacy base64 path (fallback)
// POST   /upload_raw?name&tag&origName&site              binary body (fast path, progress-tracked)
// GET    /albums?site=<key>                              [{name, cover}] + fixedTags
// GET    /thumb?p=<rel>&site=<key>                       serve thumbnail
// GET    /history?site=<key>                             inbox items newest-first
// GET    /status?site=<key>                              summary
// GET    /info                                           {ips, port, token} for QR codes
// GET    /sites                                          [{key, name}] list of configured sites
// GET    /monitor-data                                   {inflight, recent, requests} polled by monitor
// GET    /monitor                                        desktop 监控窗 (QR + live uploads + delete)
// POST   /request {intent,text,site}                     手机端指令/发布请求
// GET    /requests?site=<key>                            pending 指令列表
// DELETE /monitor-item?id=<id>&site=<key>                remove staging file + inbox entry
// GET    /                               serve app/ (PWA)
// Mutations require: Authorization: Bearer <token>
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
const cp = require("child_process");

const MAX_BODY = 12 * 1024 * 1024;   // base64 cap (legacy path)
const MAX_RAW  = 200 * 1024 * 1024;  // raw cap (videos OK)

// ---- live upload tracker (feeds the desktop monitor window) ----
const inflight = new Map(); // id -> {id,name,received,total,site}
const recent = [];          // [{id,name,tag,received,ts,site}] newest first
const RECENT_MAX = 30;
function trackStart(id, name, total, siteName){ inflight.set(id, { id, name, received: 0, total: total || 0, ts: Date.now(), site: siteName || "" }); }
function trackAdd(id, n){ const t = inflight.get(id); if (t) t.received += n; }
function trackDone(id, name, tag, received, siteName){
  inflight.delete(id);
  recent.unshift({ id, name, tag, received, ts: Date.now(), site: siteName || "" });
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
}

function safeName(n){
  const base = path.basename(String(n)).replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, "_");
  return base.slice(0, 80) || "upload.jpg";
}
function tsId(){
  const d = new Date();
  const p = x => String(x).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${String(d.getMilliseconds()).padStart(3,"0")}`;
}
function readInbox(root){
  const p = path.join(root, "_inbox.json");
  let raw;
  try { raw = fs.readFileSync(p, "utf8"); }
  catch { return { ok: true, arr: [] }; }
  try { return { ok: true, arr: JSON.parse(raw) }; }
  catch { return { ok: false, error: "清单损坏" }; }
}
function writeInbox(root, arr){
  fs.writeFileSync(path.join(root, "_inbox.json"), JSON.stringify(arr, null, 2), "utf8");
}
function readReq(root){ // 手机端发来的指令/发布请求
  const p = path.join(root, "_requests.json");
  try { const arr = JSON.parse(fs.readFileSync(p, "utf8")); return Array.isArray(arr) ? arr : []; }
  catch { return []; }
}
function writeReq(root, arr){ fs.writeFileSync(path.join(root, "_requests.json"), JSON.stringify(arr, null, 2), "utf8"); }
function appendInbox(root, entry){
  const r = readInbox(root);
  let inbox;
  if (r.ok) { inbox = r.arr; }
  else {
    try { fs.renameSync(path.join(root, "_inbox.json"), path.join(root, "_inbox.json.corrupt-" + tsId())); } catch {}
    inbox = [];
  }
  inbox.push(entry);
  writeInbox(root, inbox);
}
function lanIPs(){
  const out = [];
  for (const ifs of Object.values(os.networkInterfaces()))
    for (const i of ifs || []) if (i.family === "IPv4" && !i.internal) out.push(i.address);
  try {
    const r = cp.execFileSync("C:\\Program Files\\Tailscale\\tailscale.exe", ["ip", "-4"], { encoding: "utf8", timeout: 3000 });
    r.split(/\r?\n/).forEach(line => {
      line = line.trim();
      if (/^100\.\d+\.\d+\.\d+$/.test(line)) out.push(line);
    });
  } catch (e) {}
  return [...new Set(out)];
}
function json(res, code, obj){ res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); }

// ---- 媒体预览（App 上传历史缩略图 / 原文件播放） ----
const MEDIA_IMG_RE = /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i;
const MEDIA_VID_RE = /\.(mp4|m4v|mov|webm|avi|mkv|3gp)$/i;
const MIME_BY_EXT = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".gif": "image/gif", ".bmp": "image/bmp", ".heic": "image/heic", ".heif": "image/heif",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".avi": "video/x-msvideo", ".mkv": "video/x-matroska", ".3gp": "video/3gpp",
  ".apk": "application/vnd.android.package-archive"
};
function isFile(p){ try { return fs.statSync(p).isFile(); } catch { return false; } }

// inbox 的 file 字段可能带上传根目录名（如 "待上传/xxx.jpg"），多路尝试且限定在上传目录内
function resolveUploadFile(sc, file){
  const rel = String(file || "").replace(/\\/g, "/");
  if (!rel) return null;
  const root = path.resolve(sc.uploadRoot);
  const base = path.basename(root);
  const cands = [];
  if (rel.startsWith(base + "/")) cands.push(path.join(root, rel.slice(base.length + 1)));
  cands.push(path.join(root, rel));
  if (rel.includes("/")) cands.push(path.join(root, rel.split("/").slice(1).join("/")));
  for (const c of cands){
    const fp = path.resolve(c);
    if (!fp.startsWith(root + path.sep)) continue;
    if (isFile(fp)) return fp;
  }
  return null;
}

// 已归档到相册的原始文件（inbox.result.target 相对 albumsDir）
function resolvePlaceMedia(sc, e){
  const t = e && e.result && e.result.target;
  if (!t) return null;
  const fp = path.resolve(path.join(sc.siteRoot, sc.albumsDir, t));
  return isFile(fp) ? fp : null;
}

function locateMedia(sc, id){
  let e = null;
  try { const r = readInbox(sc.uploadRoot); if (r.ok) e = r.arr.find(x => x && x.id === id) || null; } catch {}
  if (!e) return null;
  const nm = String(e.name || e.file || "");
  const kind = MEDIA_IMG_RE.test(nm) ? "image" : (MEDIA_VID_RE.test(nm) ? "video" : null);
  if (!kind) return null;
  const file = resolveUploadFile(sc, e.file) || resolvePlaceMedia(sc, e);
  if (!file) return null;
  let thumb = null;
  if (kind === "image"){
    try {
      const noExt = (s) => String(s).replace(/\.[^.]+$/, "");
      const cands = [];
      // ①thumbsDir + 原文件相对 siteRoot 的路径（去扩展名）
      cands.push(noExt(path.relative(sc.siteRoot, file).split(path.sep).join("/")));
      // ②thumbsDir + 相册内 target（如 daily/相册A/图 或 相册A/图）
      const t = e.result && e.result.target;
      if (t) cands.push(noExt(String(t).replace(/\\/g, "/")));
      // ②b 真实布局：.thumbs/<albumsDir 名>/<相册>/<图>
      if (t) cands.push(noExt(path.basename(sc.albumsDir) + "/" + String(t).replace(/\\/g, "/")));
      // ③只有文件名
      cands.push(noExt(path.basename(file)));
      for (const c of cands){
        const tp = path.resolve(path.join(sc.siteRoot, sc.thumbsDir, c + ".webp"));
        if (isFile(tp)) { thumb = tp; break; }
      }
    } catch {}
  }
  return { entry: e, kind, file, thumb };
}

function ffmpegBin(){
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  try {
    const toolsDir = path.resolve(__dirname, "..", "..", "tools", "ffmpeg");
    for (const d of fs.readdirSync(toolsDir)){
      const p = path.join(toolsDir, d, "bin", "ffmpeg.exe");
      if (isFile(p)) return p;
    }
  } catch {}
  return "ffmpeg";
}

// 视频首帧抽到 <thumbsDir>/.vthumb/<id>.jpg 并缓存
function videoThumb(sc, id, file){
  const dir = path.join(sc.siteRoot, sc.thumbsDir, ".vthumb");
  const out = path.join(dir, safeName(id) + ".jpg");
  if (isFile(out)) return out;
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  try {
    cp.execFileSync(ffmpegBin(), ["-ss", "0.5", "-i", file, "-frames:v", "1", "-vf", "scale='min(720,iw)':-2", "-q:v", "4", "-y", out],
      { timeout: 20000, stdio: "ignore" });
  } catch {}
  return isFile(out) ? out : null;
}

// 图片兜底缩略图（webp 缺失时）：ffmpeg 压到 720 宽，缓存到 <thumbsDir>/.ithumb/<id>.jpg
function imageThumb(sc, id, file){
  const dir = path.join(sc.siteRoot, sc.thumbsDir, ".ithumb");
  const out = path.join(dir, safeName(id) + ".jpg");
  if (isFile(out)) return out;
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  try {
    cp.execFileSync(ffmpegBin(), ["-i", file, "-frames:v", "1", "-vf", "scale='min(720,iw)':-2", "-q:v", "5", "-y", out],
      { timeout: 20000, stdio: "ignore" });
  } catch {}
  return isFile(out) ? out : null;
}

// 带 Range 的静态响应（视频拖动播放需要）
function serveFileRange(req, res, fp){
  let size = 0;
  try { size = fs.statSync(fp).size; } catch { return json(res, 404, { error: "not found" }); }
  const type = MIME_BY_EXT[path.extname(fp).toLowerCase()] || "application/octet-stream";
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
  if (m && (m[1] !== "" || m[2] !== "")){
    let start = m[1] === "" ? NaN : parseInt(m[1], 10);
    let end = m[2] === "" ? NaN : parseInt(m[2], 10);
    if (isNaN(start)) { start = Math.max(0, size - (end || 0)); end = size - 1; }
    else if (isNaN(end)) end = size - 1;
    if (start > end || start >= size){ res.writeHead(416, { "Content-Range": "bytes */" + size }); res.end(); return; }
    end = Math.min(end, size - 1);
    res.writeHead(206, {
      "Content-Type": type, "Content-Range": "bytes " + start + "-" + end + "/" + size,
      "Content-Length": end - start + 1, "Accept-Ranges": "bytes", "Cache-Control": "max-age=3600"
    });
    fs.createReadStream(fp, { start: start, end: end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "max-age=3600"
  });
  fs.createReadStream(fp).pipe(res);
}

// ---- build multi-site config map (backward compatible with old single-site format) ----
function buildSites(cfg){
  if (cfg.sites && typeof cfg.sites === "object") {
    const sites = {};
    for (const [key, sc] of Object.entries(cfg.sites)) {
      sites[key] = {
        key,
        name: sc.name || key,
        siteRoot: sc.siteRoot || path.resolve(__dirname, "..", ".."),
        uploadRoot: sc.uploadRoot,
        albumsMode: sc.albumsMode || "dirs",
        albumsDir: sc.albumsDir || "content/daily",
        thumbsDir: sc.thumbsDir || "content/.thumbs",
        fixedTags: sc.fixedTags || []
      };
    }
    return sites;
  }
  // Old single-site format — wrap in "personal" site for backward compat
  return {
    personal: {
      key: "personal",
      name: "个人网站",
      siteRoot: cfg.siteRoot || path.resolve(__dirname, "..", ".."),
      uploadRoot: cfg.uploadRoot,
      albumsMode: "dirs",
      albumsDir: "content/daily",
      thumbsDir: "content/.thumbs",
      fixedTags: ["作品", "日常"]
    }
  };
}

const MONITOR_HTML = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>上传监控</title><style>
body{margin:0;font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;background:#222236;color:#eee;padding:16px;box-sizing:border-box}
h1{font-size:16px;margin:0 0 4px}
h2{font-size:14px;margin:14px 0 4px;color:#9aa}
.sub{color:#9aa;font-size:12px;margin-bottom:12px}
.qrs{display:flex;flex-wrap:wrap;gap:14px;margin-bottom:14px}
.qr{background:#1a1a2a;border:1px solid #333;border-radius:10px;padding:10px;text-align:center}
.qr img{width:150px;height:150px;image-rendering:pixelated;background:#fff;padding:6px;border-radius:6px;margin-bottom:6px}
.qr .lbl{font-size:12px;color:#9aa}
.qr .tip{font-size:10px;color:#667;margin-top:2px;word-break:break-all}
.item{display:flex;align-items:center;gap:10px;background:#1a1a2a;border:1px solid #333;border-radius:8px;padding:8px 10px;margin:8px 0}
.item .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item .st{font-size:12px;white-space:nowrap}
.item .badge{font-size:10px;background:#345;border-radius:4px;padding:2px 6px;color:#adf;white-space:nowrap}
.bar{height:5px;background:#333;border-radius:3px;overflow:hidden;flex:1;min-width:80px}
.bar i{display:block;height:100%;background:#5ad676;transition:width .2s}
.ok{color:#5ad676}.bad{color:#e85555}.pend{color:#e8b442}
button{background:#3a5;border:none;color:#fff;border-radius:6px;padding:5px 12px;cursor:pointer}
button.rm{background:#8a3c3c}
.empty{color:#667;text-align:center;padding:24px 0}
#toasts{position:fixed;top:14px;right:14px;z-index:9;display:flex;flex-direction:column;gap:8px}
.toast{background:#1a3b2a;border:1px solid #3a6;color:#adf;border-radius:8px;padding:9px 14px;animation:fadein .25s}
@keyframes fadein{from{opacity:0;transform:translateY(-6px)}to{opacity:1}}
</style></head><body>
<h1>📲 上传监控</h1>
<div class="sub" id="sub">连接：</div>
  <div style="margin:10px 0"><button id="procBtn" style="background:#4CAF50;color:#fff;border:0;border-radius:6px;padding:8px 16px;font:inherit;cursor:pointer">🔄 一键处理</button><span id="procSt" style="font-size:12px;color:#9aa;margin-left:10px"></span></div>
  <div id="pubBox" style="display:none;margin:4px 0 10px;background:#1a1a2a;border:1px solid #3a5;border-radius:8px;padding:8px 12px;font-size:13px"><b>🚀 手机端自动发布：</b><span id="pubSt"></span></div>
<div class="qrs" id="qrs"></div>
<div id="list"></div>
<h2 id="reqh">📌 来自手机的指令</h2><div id="req"></div>
<div id="toasts"></div>
<script src="vendor/qrcode.js"></script>
<script>
var base = location.origin;
var seen = {};
function toast(m){ var t = document.createElement("div"); t.className = "toast"; t.textContent = m; document.getElementById("toasts").appendChild(t); setTimeout(function(){ t.remove(); }, 4000); }
function fmt(n){ if (n >= 1048576) return (n/1048576).toFixed(1) + "MB"; if (n >= 1024) return Math.round(n/1024) + "KB"; return n + "B"; }
function qrCard(url, label){
  var cell = document.createElement("div"); cell.className = "qr";
  var img = document.createElement("img");
  try { var q = qrcode(0, "M"); q.addData(url); q.make(); img.src = q.createDataURL(4, 6); } catch(e){ img.alt = "(qrcode error)"; }
  cell.appendChild(img);
  var l = document.createElement("div"); l.className = "lbl"; l.textContent = label; cell.appendChild(l);
  var t = document.createElement("div"); t.className = "tip"; t.textContent = url; cell.appendChild(t);
  document.getElementById("qrs").appendChild(cell);
}
function del(id, site){
  if (!confirm("删除这条已上传的内容？")) return;
  var qs = "?id=" + encodeURIComponent(id);
  if (site) qs += "&site=" + encodeURIComponent(site);
  fetch(base + "/monitor-item" + qs, { method: "DELETE" })
    .then(function(r){ return r.json(); }).then(function(j){ if (j && j.ok) toast("已删除该上传"); }).catch(function(){});
}
function render(d){
  document.getElementById("sub").textContent = "上传中 " + d.inflight.length + " · 最近 " + d.recent.length + " 项" + (d.requests && d.requests.length ? " · 指令 " + d.requests.length + " 条" : "");
  var list = document.getElementById("list"); list.innerHTML = "";
  d.inflight.forEach(function(it){
    var row = document.createElement("div"); row.className = "item";
    var nm = document.createElement("div"); nm.className = "nm"; nm.textContent = it.name + "（" + fmt(it.received) + (it.total ? " / " + fmt(it.total) : "") + "）";
    var bar = document.createElement("div"); bar.className = "bar";
    var i = document.createElement("i"); var pct = it.total ? Math.min(100, Math.round(it.received / it.total * 100)) : 0; i.style.width = pct + "%";
    bar.appendChild(i);
    var st = document.createElement("div"); st.className = "st pend"; st.textContent = "上传中 " + pct + "%";
    if (it.site) { var bd = document.createElement("span"); bd.className = "badge"; bd.textContent = it.site; row.appendChild(bd); }
    row.appendChild(nm); row.appendChild(bar); row.appendChild(st); list.appendChild(row);
  });
  if (!d.inflight.length){ var h = document.createElement("div"); h.className = "empty"; h.textContent = "— 当前没有上传中 —"; list.appendChild(h); }
  d.recent.forEach(function(it){
    var row = document.createElement("div"); row.className = "item";
    var nm = document.createElement("div"); nm.className = "nm"; nm.textContent = it.name + "（" + fmt(it.received) + "）";
    var st = document.createElement("div"); st.className = "st ok"; st.textContent = "已收到 · " + it.tag;
    var rm = document.createElement("button"); rm.className = "rm"; rm.textContent = "删除"; rm.onclick = function(){ del(it.id, it.site); };
    if (it.site) { var bd = document.createElement("span"); bd.className = "badge"; bd.textContent = it.site; row.appendChild(bd); }
    row.appendChild(nm); row.appendChild(st); row.appendChild(rm); list.appendChild(row);
  });
  var reqh = document.getElementById("reqh"), req = document.getElementById("req");
  if (!req) return;
  var reqs = d.requests || [];
  reqh.style.display = reqs.length ? "" : "none";
  req.innerHTML = "";
  if (!reqs.length){ var e = document.createElement("div"); e.className = "empty"; e.textContent = "— 手机还没发过指令 —"; req.appendChild(e); }
  reqs.forEach(function(it){
    var row = document.createElement("div"); row.className = "item";
    var nm = document.createElement("div"); nm.className = "nm";
    nm.textContent = (it.intent === "publish" ? "🚀 发布请求" : "📝 指令") + "：" + it.text;
    var st = document.createElement("div"); st.className = "st pend"; st.textContent = "待处理";
    if (it.site) { var bd = document.createElement("span"); bd.className = "badge"; bd.textContent = it.site; row.appendChild(bd); }
    row.appendChild(nm); row.appendChild(st); req.appendChild(row);
  });
}
// baseline: 记住当前已存在的 recent ids（不弹 toast），之后新增的才提示
fetch(base + "/monitor-data").then(function(r){ return r.json(); }).then(function(d){
  d.recent.forEach(function(it){ seen[it.id] = 1; });
}).catch(function(){});
fetch(base + "/info").then(function(r){ return r.json(); }).then(function(j){
  if (j && j.ips && j.ips.length){
    j.ips.forEach(function(ip){
      qrCard("http://" + ip + ":" + j.port + "/?t=" + j.token, "扫码连接（" + ip + "）");
      qrCard("http://" + ip + ":" + j.port + "/download/%E4%B8%8A%E4%BC%A0%E5%99%A8.apk", "下载上传器 App（" + ip + "）");
    });
  } else { qrCard("", "(获取本机地址失败)"); }
}).catch(function(){});
setInterval(function(){
  fetch(base + "/monitor-data").then(function(r){ return r.json(); }).then(function(d){
    render(d);
    var ps = document.getElementById("procSt"), pb = document.getElementById("procBtn");
    if (ps && pb){
      if (d.lastOp && d.lastOp.ts){
        pb.disabled = false;
        ps.textContent = d.lastOp.fatal ? "上次：❌ 致命 " + d.lastOp.fatal
          : "上次：" + d.lastOp.ts + " — 归位 " + (d.lastOp.placed || []).length + " · 未识别 " + (d.lastOp.unclassified || []).length + " · 失败 " + (d.lastOp.failed || []).length
            + (d.lastOp.build ? " · 构建 " + (d.lastOp.build.build || "?") : "");
      } else { ps.textContent = ""; }
    }
    var pub = d.publish || {}, pbx = document.getElementById("pubBox"), pst = document.getElementById("pubSt");
    if (pbx && pst){
      if (pub.running){ pbx.style.display = ""; pst.textContent = "处理/发布进行中…"; }
      else if (pub.report){
        pbx.style.display = "";
        pst.textContent = pub.report.ok
          ? "✅ 已上线" + (pub.report.version ? " v" + pub.report.version : "") + "（" + (pub.report.msg || "推送成功") + "）"
          : "❌ " + (pub.report.msg || "发布失败") + "（内容已留本地，下次勾选发布会补推）";
        pbx.style.borderColor = pub.report.ok ? "#3a5" : "#a55";
      } else { pbx.style.display = "none"; }
    }
  }).catch(function(){});
}, 1000);
setInterval(function(){
  fetch(base + "/monitor-data").then(function(r){ return r.json(); }).then(function(d){
    d.recent.forEach(function(it){ if (!seen[it.id]){ seen[it.id] = 1; toast("✓ 上传完成：" + it.name + (it.site ? "（" + it.site + "）" : "")); } });
  }).catch(function(){});
}, 1500);

document.getElementById("procBtn").addEventListener("click", function(){
  var pb = this, ps = document.getElementById("procSt");
  pb.disabled = true; ps.textContent = "启动中…";
  fetch(base + "/process").then(function(r){ return r.json(); }).then(function(j){
    if (j && j.ok){ ps.textContent = "处理中…完成后自动显示结果"; }
    else { pb.disabled = false; ps.textContent = (j && j.msg) || "启动失败"; }
  }).catch(function(){ pb.disabled = false; ps.textContent = "桥接未连接"; });
});
</script>
</body></html>`;

function startServer(cfg){
  const token = process.env.BRIDGE_TOKEN || cfg.token, bindPort = cfg.bindPort || 0;
  const maxRaw = cfg.maxRaw || MAX_RAW;
  const SITES = buildSites(cfg);
  const defaultSiteKey = cfg.defaultSite || Object.keys(SITES)[0];
  // ai-assistant 远程桥端口（测试可用 ASSISTANT_BRIDGE_PORT 或 cfg.assistantBridgePort 覆盖）
  const assistantBridgePort = Number(process.env.ASSISTANT_BRIDGE_PORT || cfg.assistantBridgePort || 8392);
  // 服务遥控桥端口（启动器 remote-bridge.js；测试可 REMOTE_BRIDGE_PORT 或 cfg.remoteBridgePort 覆盖）
  const remoteBridgePort = Number(process.env.REMOTE_BRIDGE_PORT || cfg.remoteBridgePort || 8393);
  // 条件加载记账引擎（缺失不影响照片上传功能）
  let ledgerEngine = null;
  if (cfg.ledgerEnginePath) {
    try { ledgerEngine = require(cfg.ledgerEnginePath); }
    catch (e) { console.error("[bridge] ledger-engine load failed:", e.message); }
  }

  // ---- 一键处理状态：待上传/_process-report.json 懒读缓存 ----
  let procRunning = false, opReportTs = 0, opReport = null;
  let polishRunning = false, polishReport = null;
  let publishRunning = false, publishReport = null; // 手机端「推新至线上」自动发布（auto-publish.js）
  let lastAutoRun = null; // { ts, publish, finished } 手机端自动处理最近一次运行（区分「已处理·本地」与「已上线」）
  function readOpReport(root){
    if (!root) return null;
    const p = path.join(root, "_process-report.json");
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs !== opReportTs){ opReportTs = st.mtimeMs; opReport = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); }
    } catch { opReport = null; opReportTs = 0; }
    return opReport;
  }

  // 手机自动发布：node tools/auto-publish.js --repo <siteRoot>（无人值守，失败不回滚）
  function runPublish(repo, srcTail){
    // 测试隔离：单元测试只验证 /publish-status 的字段与状态流转，不该真的 build + git push
    // （本机 github:443 有间歇性 SNI 封锁，真实发布会挂很久，把 publishRunning 卡成 true）
    if (process.env.BRIDGE_PUBLISH_DISABLED === "1"){
      publishReport = { ts: Date.now(), ok: false, code: 0, version: null, msg: "publish disabled（BRIDGE_PUBLISH_DISABLED=1）", tail: srcTail || "" };
      return;
    }
    const tools = path.resolve(__dirname, "..", "..", "tools");
    const apj = path.join(tools, "auto-publish.js");
    if (!fs.existsSync(apj)){
      publishReport = { ts: Date.now(), ok: false, code: 1, version: null, msg: "缺少 tools/auto-publish.js", tail: srcTail || "" };
      return;
    }
    publishRunning = true;
    publishReport = null;
    // 本次发布是否被看门狗判超时（超时后 kill 仍会触发 exit，别用 exit 的报告覆盖超时原因）
    let timedOut = false, publishTimer = null;
    try {
      const s = cp.spawn(process.execPath, [apj, "--repo", repo], { cwd: tools, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      const keep = (d) => { out = (out + d.toString()).slice(-4000); };
      if (s.stdout) s.stdout.on("data", keep);
      if (s.stderr) s.stderr.on("data", keep);
      s.on("error", (e) => {
        if (publishTimer){ clearTimeout(publishTimer); publishTimer = null; }
        publishRunning = false;
        publishReport = { ts: Date.now(), ok: false, code: -1, version: null, msg: "发布进程启动失败：" + String((e && e.message) || e), tail: srcTail || "" };
      });
      s.on("exit", (code) => {
        if (publishTimer){ clearTimeout(publishTimer); publishTimer = null; }
        publishRunning = false;
        if (timedOut) return;
        const lines = out.trim().split(/\r?\n/).filter(Boolean);
        const fin = lines[lines.length - 1] || "";
        const okLine = /^PUBLISH_OK /.test(fin), failLine = /^PUBLISH_FAIL /.test(fin);
        const ver = (fin.match(/version=([\d.]+)/) || [])[1] || null;
        const ok = code === 0 && okLine;
        publishReport = {
          ts: Date.now(),
          ok,
          code,
          version: ver,
          msg: failLine ? fin.replace(/^PUBLISH_FAIL ?/, "") : (okLine ? fin : out.trim().split(/\r?\n/).slice(-3).join(" | ")),
          tail: out.slice(-1200) || (srcTail || "")
        };
        // v1.8.3: 发布成功 → 该站所有已处理条目打 publishedAt（「已上传网站」标记）
        if (ok) {
          try {
            const sc = Object.values(SITES).find((s) => s.siteRoot === repo);
            if (sc && sc.uploadRoot) {
              const r0 = readInbox(sc.uploadRoot);
              if (r0.ok && Array.isArray(r0.arr)) {
                let changed = false;
                for (const it of r0.arr) {
                  if (it && it.status === "processed" && !it.publishedAt) { it.publishedAt = Date.now(); changed = true; }
                }
                if (changed) writeInbox(sc.uploadRoot, r0.arr);
              }
            }
          } catch (e) { /* 打标失败不影响发布报告 */ }
        }
      });
      s.unref();
      // 看门狗：auto-publish.js 要 build + git push，github:443 间歇性 SNI 封锁时会挂很久。
      // 没有超时的话 publishRunning 永远为 true：/publish-status 一直显示 publishing，
      // 之后所有 publish 请求都被 !publishRunning 挡掉，只能重启桥接才能恢复。
      const guardMs = Number(process.env.BRIDGE_PUBLISH_TIMEOUT_MS || 0) || 10 * 60 * 1000;
      publishTimer = setTimeout(() => {
        publishTimer = null;
        timedOut = true;
        try { s.kill(); } catch {}
        publishRunning = false;
        publishReport = { ts: Date.now(), ok: false, code: -1, version: null, msg: "发布超时（" + Math.round(guardMs / 1000) + " 秒未返回），已终止本次发布", tail: out.slice(-1200) || (srcTail || "") };
      }, guardMs);
      if (publishTimer.unref) publishTimer.unref();
    } catch (e) {
      publishRunning = false;
      publishReport = { ts: Date.now(), ok: false, code: 1, version: null, msg: String(e.message), tail: srcTail || "" };
    }
  }

  // Resolve site config from request: ?site=<key> or X-Site header or default
  function resolveSite(req){
    const u = (() => { try { return new URL(req.url, "http://x"); } catch { return null; } })();
    let key = null;
    if (u) key = u.searchParams.get("site");
    if (!key) key = req.headers["x-site"];
    if (!key || !SITES[key]) key = defaultSiteKey;
    return SITES[key];
  }

  const srv = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Site");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    const auth = req.headers["authorization"] || "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    // 也接受 ?t=<token>（系统播放器/浏览器无法加 Authorization 头时用）
    let qtok = "";
    try { qtok = new URL(req.url, "http://x").searchParams.get("t") || ""; } catch {}
    const authed = (tok === token || qtok === token) && !!token;
    function deny(code, msg){ try { req.resume(); } catch {}; json(res, code, { error: msg }); return; }
    const url = () => { try { return new URL(req.url, "http://x"); } catch { return null; } };
    // URL 解码：先按 UTF-8（decodeURIComponent），失败再按 GBK（Windows 老客户端/curl 把中文按 GBK 编码成 %XX）
    function decodeFlex(s, fb){
      if (typeof s !== "string") return fb;
      try { return decodeURIComponent(s); } catch {}
      // 百分号转义本身必须合法：%ZZ、末尾单个 %、%A 这类不是 GBK 编码，是真正的畸形 URI。
      // 直接返回 fb 让调用方回 400——否则会被当成字面量拼进路径，最后只是 404，掩盖了客户端错误。
      for (let i = 0; i < s.length; i++){
        if (s[i] === "%"){
          if (!/^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) return fb;
          i += 2;
        }
      }
      try {
        const bytes = [];
        const re = /%[0-9A-Fa-f]{2}|./g;
        for (let m; (m = re.exec(s)); ){
          if (m[0][0] === "%"){ bytes.push(parseInt(m[0].slice(1), 16)); }
          else { const b = Buffer.from(m[0], "latin1"); for (const x of b) bytes.push(x); }
        }
        return new TextDecoder("gbk").decode(Buffer.from(bytes));
      } catch { return fb; }
    }

    // GET /info — addresses + port + token for the monitor QR codes
    if (req.method === "GET" && req.url.split("?")[0] === "/info"){
      const port = srv.address() ? srv.address().port : bindPort;
      json(res, 200, { ips: lanIPs(), port, token });
      return;
    }

    // GET /sites — list of configured sites (for the app to build site selector)
    if (req.method === "GET" && req.url.split("?")[0] === "/sites"){
      json(res, 200, {
        sites: Object.values(SITES).map(s => ({ key: s.key, name: s.name })),
        default: defaultSiteKey
      });
      return;
    }

    // GET /albums?site=<key> — [{name, cover}] + fixedTags
    if (req.method === "GET" && req.url.split("?")[0] === "/albums"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      let albums = [];
      if (sc.albumsMode === "profile") {
        // Couple-site: read album names from profile.json
        try {
          const profile = JSON.parse(fs.readFileSync(path.join(sc.siteRoot, "content", "profile.json"), "utf8"));
          const al = (profile.photos && profile.photos.albums) || [];
          albums = al.map(a => ({ name: a.title || a.name || "未命名", cover: null }));
        } catch {}
      } else {
        // Personal-site: list directories in albumsDir (content/daily)
        try {
          const dailyDir = path.join(sc.siteRoot, sc.albumsDir);
          for (const name of fs.readdirSync(dailyDir)) {
            try { if (!fs.statSync(path.join(dailyDir, name)).isDirectory()) continue; } catch { continue; }
            let cover = null;
            try {
              const imgs = fs.readdirSync(path.join(dailyDir, name)).filter(f => /\.(jpg|jpeg|png|webp)$/i.test(f));
              let first = imgs[0];
              try {
                const ct = fs.readFileSync(path.join(dailyDir, name, "_cover.txt"), "utf8").trim().replace(/\.[^.]+$/, "");
                const hit = imgs.find(f => f.replace(/\.[^.]+$/, "") === ct);
                if (hit) first = hit;
              } catch {}
              if (first) cover = sc.albumsDir.replace(/^content\//, "") + "/" + name + "/" + first.replace(/\.[^.]+$/, "") + ".webp";
            } catch {}
            albums.push({ name, cover });
          }
        } catch {}
        albums.sort((a, b) => a.name.localeCompare(b.name, "zh"));
      }
      json(res, 200, { albums, fixedTags: sc.fixedTags });
      return;
    }

    // GET /thumb?p=<rel>&site=<key> — serve a thumbnail
    if (req.method === "GET" && req.url.split("?")[0] === "/thumb"){
      const u = url(); if (!u) return deny(400, "bad uri");
      let p = decodeFlex(u.searchParams.get("p") || "", "");
      if (!p){ json(res, 404, { error: "no thumb" }); return; }
      const sc = resolveSite(req);
      const base = path.join(sc.siteRoot, sc.thumbsDir);
      const fp = path.resolve(base, p);
      if (fp !== base && !fp.startsWith(base + path.sep)){ return deny(400, "bad path"); }
      try {
        if (fs.statSync(fp).isFile()){
          res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "max-age=3600" });
          fs.createReadStream(fp).pipe(res); return;
        }
      } catch {}
      json(res, 404, { error: "no thumb" });
      return;
    }

    // GET /assistant/* — 代理到 ai-assistant 远程桥。白名单路由，双向 token。
    const ASSISTANT_ROUTES = new Set(["/health", "/today", "/ask", "/control", "/listen", "/reminders", "/results", "/chat-export", "/history", "/wallet", "/wallet/transfer", "/wallet/hongbao", "/wallet/hongbao/action", "/wallet/spend", "/tts", "/tts/status", "/voice", "/llm-config"]);
    if (req.url.split("?")[0].startsWith("/assistant")) {
      if (!authed) { return deny(401, "unauthorized"); }
      const sub = decodeFlex(req.url.split("?")[0].replace(/^\/assistant/, "") || "/", "/");
      const subPath = sub.split("?")[0];
      if (!ASSISTANT_ROUTES.has(subPath)) { return deny(400, "unknown assistant route: " + subPath); }
      // query string 要原样透传（/results?since=、/reminders?since= 都是增量拉取的关键参数）
      const qIdx = req.url.indexOf("?");
      const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
      const target = `http://127.0.0.1:${assistantBridgePort}${sub}${qs}`;
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": req.headers["content-type"] || "application/json",
      };
      const proxyReq = http.request(target, { method: req.method, headers }, (proxyRes) => {
        // v1.7.2：透传上游 Content-Type（/voice 返回 audio/mpeg，其它是 json）
        const ctype = proxyRes.headers["content-type"] || "application/json; charset=utf-8";
        res.writeHead(proxyRes.statusCode || 502, { "Content-Type": ctype });
        proxyRes.pipe(res);
      });
      proxyReq.on("error", (err) => json(res, 502, { error: `assistant bridge unreachable: ${err.message}` }));
      req.pipe(proxyReq);
      return;
    }

    // /remote/* — 代理到启动器服务遥控桥。白名单路由，双向 token。
    const REMOTE_ROUTES = new Set(["/health", "/services", "/services/start", "/services/stop", "/services/log", "/services/task"]);
    if (req.url.split("?")[0].startsWith("/remote")) {
      if (!authed) { return deny(401, "unauthorized"); }
      // /remote/services/:key/(start|stop|log|task) → 前缀命中 /remote + 段校验
      const u0 = req.url.split("?")[0];
      const rm = u0.match(/^\/remote\/services\/[^/]+\/(start|stop|log|task)$/);
      const simple = u0 === "/remote/health" || u0 === "/remote/services";
      if (!simple && !rm) { return deny(400, "unknown remote route: " + u0); }
      const sub = u0.replace(/^\/remote/, "") || "/";
      const target = `http://127.0.0.1:${remoteBridgePort}${sub}`;
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": req.headers["content-type"] || "application/json",
      };
      const proxyReq = http.request(target, { method: req.method, headers }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, { "Content-Type": "application/json; charset=utf-8" });
        proxyRes.pipe(res);
      });
      proxyReq.on("error", (err) => json(res, 502, { error: `remote bridge unreachable: ${err.message}` }));
      req.pipe(proxyReq);
      return;
    }

    // GET /ledgerimg?f=<文件名> — serve a ledger attachment image (from uploadRoot/ledgerimg/)
    if (req.method === "GET" && req.url.split("?")[0] === "/ledgerimg"){
      const u = url(); if (!u) return deny(400, "bad uri");
      let f = decodeFlex(u.searchParams.get("f") || "", "");
      if (!f){ json(res, 404, { error: "no image" }); return; }
      const sc = resolveSite(req);
      const base = path.join(sc.uploadRoot, "ledgerimg");
      const fp = path.resolve(base, f);
      if (fp !== base && !fp.startsWith(base + path.sep)){ return deny(400, "bad path"); }
      try {
        if (fs.statSync(fp).isFile()){
          res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=3600" });
          fs.createReadStream(fp).pipe(res); return;
        }
      } catch {}
      json(res, 404, { error: "no image" });
      return;
    }

    // GET /mediafile?id=<inboxId>&site=<key> — serve the original file (image/video), Range supported
    if (req.method === "GET" && req.url.split("?")[0] === "/mediafile"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const id = decodeFlex(u.searchParams.get("id") || "", "");
      if (!id){ json(res, 404, { error: "no id" }); return; }
      const sc = resolveSite(req);
      const hit = locateMedia(sc, id);
      if (!hit){ json(res, 404, { error: "not found" }); return; }
      serveFileRange(req, res, hit.file);
      return;
    }

    // GET /mediathumb?id=<inboxId>&site=<key> — 历史缩略图（图片用 webp 缩略图或原图；视频抽首帧）
    if (req.method === "GET" && req.url.split("?")[0] === "/mediathumb"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const id = decodeFlex(u.searchParams.get("id") || "", "");
      if (!id){ json(res, 404, { error: "no id" }); return; }
      const sc = resolveSite(req);
      const hit = locateMedia(sc, id);
      if (!hit){ json(res, 404, { error: "not found" }); return; }
      if (hit.kind === "image"){
        const src = hit.thumb || imageThumb(sc, id, hit.file) || hit.file;
        serveFileRange(req, res, src);
        return;
      }
      const vt = videoThumb(sc, id, hit.file);
      if (!vt){ json(res, 404, { error: "no video frame" }); return; }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=86400" });
      fs.createReadStream(vt).pipe(res);
      return;
    }

    // GET /history?site=<key> — inbox newest-first
    if (req.method === "GET" && req.url.split("?")[0] === "/history"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const r = readInbox(sc.uploadRoot);
      if (!r.ok){ return json(res, 500, { error: r.error }); }
      const items = r.arr.slice().reverse().map(e => {
        let size = null;
        try { const s = fs.statSync(path.join(sc.uploadRoot, e.file)); if (s.isFile()) size = s.size; } catch {}
        return { id: e.id, name: e.name || e.file, tag: e.tag, status: e.status, ts: e.ts, size, site: e.site || sc.key,
                 processedAt: e.processedAt || null, published: !!(e.publishedAt) };
      });
      json(res, 200, { items });
      return;
    }

    // GET /monitor-data — polling feed for the monitor window (merges ALL sites)
    if (req.method === "GET" && req.url.split("?")[0] === "/monitor-data"){
      const allReqs = [];
      for (const sc of Object.values(SITES)) {
        try { allReqs.push(...readReq(sc.uploadRoot)); } catch {}
      }
      const sc0 = SITES[defaultSiteKey];
      json(res, 200, { inflight: [...inflight.values()], recent, requests: allReqs.slice(-8).reverse(), lastOp: sc0 ? readOpReport(sc0.uploadRoot) : null, publish: { running: publishRunning, report: publishReport } });
      return;
    }

    // GET /process — 一键处理（分类/压缩/归位/配文/构建），后台异步跑 tools/process-uploads.js
    if (req.method === "GET" && req.url.split("?")[0] === "/process"){
      if (!authed){ return deny(401, "unauthorized"); }
      if (procRunning){ json(res, 200, { ok: false, running: true, msg: "上一轮处理还没结束" }); return; }
      const pj = path.join(path.resolve(__dirname, "..", ".."), "tools", "process-uploads.js");
      if (!fs.existsSync(pj)){ json(res, 200, { ok: false, msg: "缺少 tools/process-uploads.js" }); return; }
      procRunning = true;
      try {
        const s = cp.spawn(process.execPath, [pj], { cwd: path.dirname(pj), detached: true, stdio: "ignore" });
        s.on("exit", () => { procRunning = false; opReport = null; opReportTs = 0; });
        s.unref();
      } catch (e) { procRunning = false; json(res, 200, { ok: false, msg: String(e.message) }); return; }
      json(res, 200, { ok: true, msg: "已启动一键处理，完成后自动显示结果" });
      return;
    }

    // POST /auto-process?publish=0|1&site=<key> — 手机端「推新至线上」触发：
    // 自动处理（同 /process），勾选 publish=1 时处理完成后自动发布上线（tools/auto-publish.js）
    if (req.method === "POST" && req.url.split("?")[0] === "/auto-process"){
      if (!authed){ return deny(401, "unauthorized"); }
      if (procRunning){ json(res, 200, { ok: false, running: true, msg: "上一轮处理还没结束" }); return; }
      const u = url(); if (!u) return deny(400, "bad uri");
      const publish = u.searchParams.get("publish") === "1";
      const sc = resolveSite(req);
      const pj = path.join(path.resolve(__dirname, "..", ".."), "tools", "process-uploads.js");
      if (!fs.existsSync(pj)){ json(res, 200, { ok: false, msg: "缺少 tools/process-uploads.js" }); return; }
      procRunning = true;
      lastAutoRun = { ts: Date.now(), publish, finished: false };
      try {
        const s = cp.spawn(process.execPath, [pj], { cwd: path.dirname(pj), detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        const keep = (d) => { out = (out + d.toString()).slice(-4000); };
        if (s.stdout) s.stdout.on("data", keep);
        if (s.stderr) s.stderr.on("data", keep);
        s.on("exit", (code) => {
          procRunning = false; opReport = null; opReportTs = 0;
          lastAutoRun.finished = true;
          const rep = readOpReport(sc.uploadRoot);
          const placed = rep && rep.placed ? rep.placed.length : 0;
          const fatal = !!(rep && rep.fatal);
          // 处理完且有内容归位 → 按勾选决定是否自动发布（失败不回滚，留待下次补推）
          if (publish && !fatal && placed > 0) runPublish(sc.siteRoot, out);
        });
        s.unref();
      } catch (e) { procRunning = false; json(res, 200, { ok: false, msg: String(e.message) }); return; }
      json(res, 200, { ok: true, publish, msg: "已启动自动处理" + (publish ? "，完成后自动推送上线" : "（仅本地，不推送）") });
      return;
    }

    // GET /polish — 一键润色：把带 #draft 标记的本地草稿交给云端模型改写，后台异步跑 tools/ai-caption.js --polish
    if (req.method === "GET" && req.url.split("?")[0] === "/polish"){
      if (!authed){ return deny(401, "unauthorized"); }
      if (polishRunning){ json(res, 200, { ok: false, running: true, msg: "上一轮润色还没结束" }); return; }
      const pj = path.join(path.resolve(__dirname, "..", ".."), "tools", "ai-caption.js");
      if (!fs.existsSync(pj)){ json(res, 200, { ok: false, msg: "缺少 tools/ai-caption.js" }); return; }
      polishRunning = true;
      try {
        const s = cp.spawn(process.execPath, [pj, "--repo", path.resolve(__dirname, "..", ".."), "--polish"], { cwd: path.dirname(pj), detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        const keep = (d) => { out = (out + d.toString()).slice(-4000); };
        if (s.stdout) s.stdout.on("data", keep);
        if (s.stderr) s.stderr.on("data", keep);
        s.on("exit", (code) => {
          polishRunning = false;
          const okN = (out.match(/\[✓\]/g) || []).length;
          const badN = (out.match(/\[✗\]/g) || []).length;
          polishReport = { ts: Date.now(), ok: code === 0, code, done: okN, failed: badN, tail: out.slice(-1500) };
          // 配文写回 .txt 后必须重建，否则 data.js 仍是旧草稿（网站/手机端看到的都是旧文案）
          if (okN > 0){
            try {
              const bj = path.join(path.resolve(__dirname, "..", ".."), "build.js");
              const bs = cp.spawn(process.execPath, [bj], { cwd: path.resolve(__dirname, "..", ".."), detached: true, stdio: "ignore" });
              bs.on("exit", (bc) => { polishReport.rebuild = bc === 0 ? "ok" : ("fail(" + bc + ")"); });
              bs.unref();
            } catch (e){ polishReport.rebuild = "error: " + e.message; }
          }
        });
        s.unref();
      } catch (e) { polishRunning = false; json(res, 200, { ok: false, msg: String(e.message) }); return; }
      json(res, 200, { ok: true, msg: "已启动润色，完成后自动显示结果" });
      return;
    }

    // GET /polish-status — 查润色进度/结果（手机端轮询）
    if (req.method === "GET" && req.url.split("?")[0] === "/polish-status"){
      if (!authed){ return deny(401, "unauthorized"); }
      json(res, 200, { running: polishRunning, report: polishReport });
      return;
    }

    // GET /publish-status — 查「推新至线上」进度/结果（手机端轮询）
    if (req.method === "GET" && req.url.split("?")[0] === "/publish-status"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      json(res, 200, {
        phase: procRunning ? "processing" : (publishRunning ? "publishing" : "idle"),
        running: procRunning || publishRunning,
        publishRunning,
        report: publishReport,
        autoRun: lastAutoRun,
        lastOp: readOpReport(sc.uploadRoot)   // 处理报告（区分「已处理·本地」与「已上线」）
      });
      return;
    }

    // GET /monitor — the desktop 监控窗 page
    if (req.method === "GET" && req.url.split("?")[0] === "/monitor"){
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(MONITOR_HTML);
      return;
    }

    // ── 记账路由 ──
    if (req.method === "GET" && req.url.split("?")[0] === "/ledger/results") {
      if (!authed) { return deny(401, "unauthorized"); }
      if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
      const asOf = new URL(req.url, "http://localhost").searchParams.get("asOf") || undefined;
      json(res, 200, ledgerEngine.getResults(asOf));
      return;
    }
    if (req.method === "GET" && req.url.split("?")[0] === "/ledger/records") {
      if (!authed) { return deny(401, "unauthorized"); }
      if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
      const u = new URL(req.url, "http://localhost");
      json(res, 200, ledgerEngine.getRecords({ type: u.searchParams.get("type") || undefined, month: u.searchParams.get("month") || undefined }));
      return;
    }
    // POST /ledger/records — 记账新建（统一记账通道，供 App/网页调用；/upload type=ledger 保留兼容）
    if (req.method === "POST" && req.url.split("?")[0] === "/ledger/records") {
      if (!authed) { return deny(401, "unauthorized"); }
      if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
      let body = "";
      req.on("data", c => { body += c; if (body.length > 65536) { deny(413, "too large"); body = ""; } });
      req.on("end", () => {
        if (!body) return;
        let j;
        try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        ledgerEngine.processRecord(j.record || j)
          .then(r => json(res, r && r.ok ? 201 : 400, r))
          .catch(e => json(res, 500, { error: String(e) }));
      });
      return;
    }
    if (req.method === "PATCH" && req.url.split("?")[0].startsWith("/ledger/records/")) {
      if (!authed) { return deny(401, "unauthorized"); }
      if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
      const recId = decodeURIComponent(req.url.split("?")[0].split("/").pop());
      let body = "";
      req.on("data", c => { body += c; if (body.length > 65536) { deny(413, "too large"); body = ""; } });
      req.on("end", () => {
        if (!body) return;
        let j;
        try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        ledgerEngine.updateRecord(recId, j)
          .then(r => json(res, 200, r))
          .catch(e => json(res, 500, { error: String(e) }));
      });
      return;
    }
    if (req.method === "DELETE" && req.url.split("?")[0].startsWith("/ledger/records/")) {
      if (!authed) { return deny(401, "unauthorized"); }
      if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
      const recId = decodeURIComponent(req.url.split("?")[0].split("/").pop());
      ledgerEngine.deleteRecord(recId)
        .then(r => json(res, 200, r))
        .catch(e => json(res, 500, { error: String(e) }));
      return;
    }
    // POST /crashlog — 接收 App 崩溃日志（base64 单文件），写入独立目录（cfg.crashLogDir
    // 或 默认 启动器/data/crashlogs/），不进相册待上传队列，不 appendInbox
    if (req.method === "POST" && req.url.split("?")[0] === "/crashlog"){
      if (!authed){ return deny(401, "unauthorized"); }
      const CRASH_MAX = 2 * 1024 * 1024; // crash log base64 上限 2MB
      let body = "", tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        body += c;
        if (body.length > CRASH_MAX + 1024){
          tooBig = true;
          res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}');
          body = "";
        }
      });
      req.on("end", () => {
        if (tooBig) return;
        let j;
        try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        if (!j || typeof j.data !== "string" || !j.data){ return deny(400, "missing data"); }
        if (j.data.length > CRASH_MAX){ return deny(413, "too large"); }
        const crashDir = cfg.crashLogDir || path.resolve(__dirname, "../../../启动器/data/crashlogs");
        try { fs.mkdirSync(crashDir, { recursive: true }); } catch {}
        const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
        const fname = `crash-${id}_${safeName(j.name || "crash.log")}`;
        try {
          const buf = Buffer.from(j.data, "base64");
          fs.writeFileSync(path.join(crashDir, fname), buf);
          json(res, 200, { ok: true, file: fname, bytes: buf.length });
        } catch (e){ json(res, 500, { error: String(e) }); }
      });
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/upload"){
      if (!authed){ return deny(401, "unauthorized"); }
      let body = "", tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        body += c;
        if (body.length > MAX_BODY + 1024){
          tooBig = true;
          res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}');
          body = "";
        }
      });
      req.on("end", () => {
        if (tooBig) return;
        let j;
        try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        // 记账图片：tag==='记账'（或 type==='ledger' 且带 data）时 base64 写专用目录 uploadRoot/ledgerimg/
        // （不 appendInbox，不进相册队列），返回 {ok, id, file}
        if (typeof j.data === 'string' && (j.tag === '记账' || j.type === 'ledger')) {
          const sc = j.site && SITES[j.site] ? SITES[j.site] : SITES[defaultSiteKey];
          const imgDir = path.join(sc.uploadRoot, 'ledgerimg');
          try { fs.mkdirSync(imgDir, { recursive: true }); } catch {}
          const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
          const fname = `${id}_${safeName(j.name || 'img.jpg')}`;
          try {
            const buf = Buffer.from(j.data, "base64");
            fs.writeFileSync(path.join(imgDir, fname), buf);
            json(res, 200, { ok: true, id, file: `ledgerimg/${fname}` });
          } catch (e){ json(res, 500, { error: String(e) }); }
          return;
        }
        if (j.type === 'ledger') {
          if (!ledgerEngine) { return deny(503, "ledger engine not available"); }
          ledgerEngine.processRecord(j.record || j)
            .then(r => json(res, 200, r))
            .catch(e => json(res, 500, { error: String(e) }));
          return;
        }
        if (!j || !j.name || typeof j.data !== "string"){ return deny(400, "missing name/data"); }
        if (j.data.length > MAX_BODY){ return deny(413, "too large"); }
        const sc = j.site && SITES[j.site] ? SITES[j.site] : SITES[defaultSiteKey];
        const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
        const fname = `${id}_${safeName(j.name)}`;
        try {
          const buf = Buffer.from(j.data, "base64");
          fs.writeFileSync(path.join(sc.uploadRoot, fname), buf);
          appendInbox(sc.uploadRoot, { id, file: fname, origName: j.origName || j.name, name: j.name, tag: j.tag || "日常", ts: id, status: "pending", site: sc.key, ...(j.cover ? { cover: true } : {}) });
          trackDone(id, j.name, j.tag || "日常", buf.length, sc.name);
          json(res, 200, { ok: true, id });
        } catch (e){ json(res, 500, { error: String(e) }); }
      });
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/upload_raw"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const name = (u.searchParams.get("name") || "").trim();
      if (!name){ return deny(400, "missing name"); }
      const tag = u.searchParams.get("tag") || "日常";
      const origName = u.searchParams.get("origName") || name;
      const cover = u.searchParams.get("cover") === "1";
      const sc = resolveSite(req);
      const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
      const fname = `${id}_${safeName(name)}`;
      const total = parseInt(req.headers["content-length"] || "0", 10);
      trackStart(id, name, total, sc.name);
      const chunks = []; let size = 0, tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        size += c.length; trackAdd(id, c.length);
        if (size > maxRaw){
          tooBig = true;
          res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}');
          chunks.length = 0; inflight.delete(id);
        } else { chunks.push(c); }
      });
      req.on("end", () => {
        if (tooBig) return;
        const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        try {
          fs.writeFileSync(path.join(sc.uploadRoot, fname), buf);
          appendInbox(sc.uploadRoot, { id, file: fname, origName, name, tag, ts: id, status: "pending", site: sc.key, ...(cover ? { cover: true } : {}) });
          trackDone(id, name, tag, buf.length, sc.name);
          json(res, 200, { ok: true, id });
        } catch (e){
          inflight.delete(id);
          json(res, 500, { error: String(e) });
        }
      });
      return;
    }

    // POST /request {intent,text,site} — 手机端把「发布」请求/备注/指令发到桌面
    if (req.method === "POST" && req.url.split("?")[0] === "/request"){
      if (!authed){ return deny(401, "unauthorized"); }
      let body = "", tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        body += c;
        if (body.length > 8192){
          tooBig = true;
          res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}');
          body = "";
        }
      });
      req.on("end", () => {
        if (tooBig) return;
        let j; try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        const text = String(j.text || "").trim();
        const intent = j.intent || "command";
        if (!text && intent !== "publish"){ return deny(400, "empty text"); }
        const sc = j.site && SITES[j.site] ? SITES[j.site] : SITES[defaultSiteKey];
        const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
        const arr = readReq(sc.uploadRoot);
        arr.push({ id, intent, text: text || "(无备注)", ts: id, status: "pending", site: sc.key });
        if (arr.length > 50) arr.splice(0, arr.length - 50);
        writeReq(sc.uploadRoot, arr);
        // publish 请求自动触发发布（无需等 agent 回话处理）
        if (intent === "publish" && !publishRunning){
          runPublish(sc.siteRoot, "");
        }
        json(res, 200, { ok: true, id });
      });
      return;
    }

    // ---- AI key 配置接口（写入 %LOCALAPPDATA%\MobileBridge\ai-key.json，供 ai-caption.js 读取）----
    const AIKEY_FILE = path.join(process.env.LOCALAPPDATA || "", "MobileBridge", "ai-key.json");
    const readAiKey = function () {
      try {
        const s = fs.readFileSync(AIKEY_FILE, "utf8").trim();
        if (!s) return "";
        return s.startsWith("{") ? (JSON.parse(s).key || "").trim() : s.trim();
      } catch { return ""; }
    };

    // GET /ai-key — 查状态（不回显完整 key）
    if (req.method === "GET" && req.url.split("?")[0] === "/ai-key"){
      if (!authed){ return deny(401, "unauthorized"); }
      const k = readAiKey();
      json(res, 200, { has: !!k, hint: k ? k.slice(0, 8) + "…" : "" });
      return;
    }

    // POST /ai-key {key} 或 {clear:true} — 保存 / 清除 key
    if (req.method === "POST" && req.url.split("?")[0] === "/ai-key"){
      if (!authed){ return deny(401, "unauthorized"); }
      let body = "", tooBig = false;
      req.on("data", c => { if (tooBig) return; body += c; if (body.length > 8192){ tooBig = true; res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}'); body = ""; } });
      req.on("end", () => {
        if (tooBig) return;
        let j; try { j = JSON.parse(body || "{}"); } catch { return deny(400, "bad json"); }
        try {
          if (j.clear){ try { fs.unlinkSync(AIKEY_FILE); } catch {} return json(res, 200, { ok: true, has: false }); }
          const key = String(j.key || "").trim();
          if (!key) return deny(400, "missing key");
          fs.mkdirSync(path.dirname(AIKEY_FILE), { recursive: true });
          fs.writeFileSync(AIKEY_FILE, JSON.stringify({ key }), "utf8");
          json(res, 200, { ok: true, has: true, hint: key.slice(0, 8) + "…" });
        } catch (e) { json(res, 500, { error: String(e && e.message || e) }); }
      });
      return;
    }

    // GET /requests?site=<key> — 查指令（最新在前）
    if (req.method === "GET" && req.url.split("?")[0] === "/requests"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      json(res, 200, { items: readReq(sc.uploadRoot).slice().reverse() });
      return;
    }

    if (req.method === "DELETE" && req.url.split("?")[0] === "/monitor-item"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const id = u.searchParams.get("id");
      if (!id){ return deny(400, "missing id"); }
      const sc = resolveSite(req);
      const r = readInbox(sc.uploadRoot);
      if (!r.ok){ return json(res, 500, { error: r.error }); }
      const idx = r.arr.findIndex(e => e.id === id);
      if (idx < 0){ return json(res, 404, { error: "not found" }); }
      try { fs.unlinkSync(path.join(sc.uploadRoot, r.arr[idx].file)); } catch {}
      r.arr.splice(idx, 1);
      writeInbox(sc.uploadRoot, r.arr);
      const ri = recent.findIndex(x => x.id === id); if (ri >= 0) recent.splice(ri, 1);
      inflight.delete(id);
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && req.url.split("?")[0] === "/status"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const r = readInbox(sc.uploadRoot);
      let sum;
      if (r.ok) {
        const inbox = r.arr;
        sum = { total: inbox.length, pending: 0, processed: 0, failed: 0 };
        for (const e of inbox) if (sum[e.status] != null) sum[e.status]++;
      } else {
        sum = { total: 0, pending: 0, processed: 0, failed: 0, error: r.error };
      }
      json(res, 200, sum);
      return;
    }

    // GET /download/* — 上传器安装包与版本清单（v1.8.7 BUG-6）
    // 必须走 serveFileRange 显式写 Content-Length：否则响应退化成 chunked，
    // App 端 body.contentLength() = -1 → 进度回调永不触发，进度条一直停在 0。
    // 同时支持 Range（断点/拖动）与 .apk 的正确 MIME。
    if (req.method === "GET" && req.url.split("?")[0].startsWith("/download/")){
      const u0 = req.url.split("?")[0];
      let rel;
      try { rel = decodeFlex(u0.slice("/download/".length), null); } catch { return deny(400, "bad uri"); }
      if (!rel){ return deny(400, "bad uri"); }
      const dlDir = path.join(__dirname, "app", "download");
      const fp = path.resolve(dlDir, rel);
      if (fp !== dlDir && !fp.startsWith(dlDir + path.sep)){ return deny(400, "bad path"); }
      serveFileRange(req, res, fp);
      return;
    }

    if (req.method === "GET"){
      const appDir = path.join(__dirname, "app");
      const u0 = req.url.split("?")[0];
      let rel;
      if (u0 === "/") { rel = "index.html"; }
      else { try { rel = decodeFlex(u0.slice(1), null); } catch { return deny(400, "bad uri"); } }
      if (rel == null){ return deny(400, "bad uri"); }
      const fp = path.join(appDir, rel);
      const inside = fp === appDir || fp.startsWith(appDir + path.sep);
      let isFile = false;
      try { isFile = inside && fs.statSync(fp).isFile(); } catch { isFile = false; }
      if (isFile){
        const ext = path.extname(fp).toLowerCase();
        const types = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".json":"application/json; charset=utf-8", ".png":"image/png", ".jpg":"image/jpeg", ".ico":"image/x-icon", ".webmanifest":"application/manifest+json; charset=utf-8" };
        // v1.8.7（BUG-6）：显式写 Content-Length——createReadStream 直发会退化成 chunked，
        // 客户端拿不到总长就没法算百分比（App 内更新进度条卡 0 的根因之一）
        let size = 0;
        try { size = fs.statSync(fp).size; } catch { return json(res, 404, { error: "not found" }); }
        // no-cache：手机浏览器很容易把旧 app.js 缓住，改了代码却看不到效果
        res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream", "Content-Length": size, "Cache-Control": "no-cache, must-revalidate" });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      json(res, 404, { error: "not found" });
      return;
    }

    return deny(405, "method not allowed");
  });
  srv.listen(bindPort);
  return srv;
}

module.exports = { startServer };

if (require.main === module) {
  const cfgPath = path.join(__dirname, "_bridge_config.json");
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); }
  catch (e) { console.error("无法读取配置 " + cfgPath + ": " + e.message); process.exit(1); }
  if (!cfg.token && !process.env.BRIDGE_TOKEN) { console.error("配置缺 token（请设置 _bridge_config.json 或环境变量 BRIDGE_TOKEN）"); process.exit(1); }
  const SITES = buildSites(cfg);
  // Ensure uploadRoot directories exist
  for (const sc of Object.values(SITES)) {
    if (sc.uploadRoot) {
      try { fs.mkdirSync(sc.uploadRoot, { recursive: true }); } catch {}
    }
  }
  const srv = startServer(cfg);
  srv.on("listening", () => {
    const a = srv.address();
    const siteList = Object.values(SITES).map(s => s.name + "(" + s.key + ")").join(", ");
    console.log("bridge listening http://0.0.0.0:" + a.port + " sites: " + siteList);
    console.log("monitor window: http://127.0.0.1:" + a.port + "/monitor");
    if (cfg.openMonitor !== false){
      try { cp.exec('cmd /c start "" "http://127.0.0.1:' + a.port + '/monitor"'); } catch {}
    }
  });
}
