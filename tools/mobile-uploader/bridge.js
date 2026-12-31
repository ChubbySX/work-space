// bridge.js — mobile-uploader bridge: pure node HTTP server (no deps)
// Multi-site: supports routing uploads/albums/thumbs per-site via ?site=<key>
// POST   /upload {origName,name,data(base64),tag,site}   legacy base64 path (fallback)
// POST   /upload_raw?name&tag&origName&site              binary body (fast path, progress-tracked)
// GET    /albums?site=<key>                              [{name, cover}] + fixedTags
// GET    /thumb?p=<rel>&site=<key>                       serve thumbnail
// GET    /history?site=<key>                             inbox items newest-first
// GET    /status?site=<key>                              summary
// GET    /info                                           {ips, port}（不再回 token）
// GET    /sites                                          [{key, name}] list of configured sites
// GET    /monitor-data                                   {inflight, recent, requests} polled by monitor（需鉴权）
// GET    /monitor                                        desktop 监控窗 (QR + live uploads + delete，仅本机+鉴权)
// POST   /request {intent,text,site}                     手机端指令/发布请求
// GET    /requests?site=<key>                            pending 指令列表
// DELETE /monitor-item?id=<id>&site=<key>                remove staging file + inbox entry
// GET    /                               serve app/ (PWA)
// Mutations require: Authorization: Bearer <token>
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
const cp = require("child_process");
const net = require("net");
const { pipeline } = require("stream/promises"); // P1-15：stream.pipeline 替代 .pipe（流错误不再悬挂/漏清理）
// v2.0.0 #10 重复文件拦截：内容指纹（前 1 MB + 总长，与 App 端 Kotlin 实现逐字节一致）
const { HEAD_BYTES, fingerprintOfBuffer, fingerprintOfFile } = require("./fingerprint");
// v2.3.0：回收站（#9）与「日常」待办/速查卡（#17/#18）的数据层
const trash = require("./trash-store");
const daily = require("./daily-store");
// v2.6.0 场景 ①/②/⑤：订阅管家、储蓄目标、电脑互传的数据层
const subsStore = require("./subs-store");
const goalsStore = require("./goals-store");
const transferStore = require("./transfer-store");
// v2.5.0 全局搜索：六模块匹配的纯逻辑（不碰文件系统，便于单测）
const searchLogic = require("./search-logic");

const MAX_BODY = 12 * 1024 * 1024;   // base64 cap (legacy path)
const MAX_RAW  = 200 * 1024 * 1024;  // raw cap (videos OK)

// ---- live upload tracker (feeds the desktop monitor window) ----
const inflight = new Map(); // id -> {id,name,received,total,site}

// 缩略图任务的 in-flight 去重表（v2.1.1 修复）。
// videoThumb / imageThumb 都会在这里登记同一个 key 的 Promise：同一张图被
// 连点几次或列表一次性拉取时，只跑一次 ffmpeg，其余等同一个结果。
// 注：c8e862d（安全批）引入这两处使用时漏了声明，导致 webp 缺失的兜底路径
// 与视频首帧路径一进来就抛 ReferenceError（500）。正常相册浏览读现成 webp，
// 不走这里，所以线上一直没暴露——由 bridge-media.test.js 抓到。
const thumbJobs = new Map(); // key -> Promise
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
/**
 * v2.1.0：校验并归一「压缩档位」。
 *
 * App 的「上传前压缩预览」会让用户选四档（原图/高画质/标准/省流），
 * 这里把它翻成 compress_image.py 认识的三个维度（格式/长边/画质）。
 * 只接受白名单取值——这个字段最终会拼进命令行参数，绝不能原样透传。
 */
function normQuality(q){
  if (!q || typeof q !== "object") return null;
  const out = {};
  const fmt = String(q.fmt || "").toUpperCase();
  if (fmt === "JPG" || fmt === "WEBP") out.fmt = fmt === "WEBP" ? "WebP" : "JPG";
  const res = String(q.res || "");
  if (["2K", "1080p", "720p"].includes(res)) out.res = res;
  const qual = String(q.q || "");
  if (["高", "均衡", "极致"].includes(qual)) out.q = qual;
  return Object.keys(out).length ? out : null;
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
// P2 稳定性：headers 已发（如代理 502 前状态行已写）时只收尾，不再 writeHead——
// 否则抛 ERR_HTTP_HEADERS_SENT，未捕获会打崩进程
function json(res, code, obj){
  if (res.headersSent){ try { res.end(); } catch {} return; }
  try { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); } catch {}
}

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
    try {
      const real = fs.realpathSync(fp); // P1-12：realpath 归一 junction/大小写变体，防绕过前缀校验
      if (!real.startsWith(root + path.sep)) continue;
      if (isFile(real)) return real;
    } catch {}
  }
  return null;
}

// 已归档到相册的原始文件（inbox.result.target 相对 albumsDir）
function resolvePlaceMedia(sc, e){
  const t = e && e.result && e.result.target;
  if (!t) return null;
  const base = path.resolve(path.join(sc.siteRoot, sc.albumsDir));
  const fp = path.resolve(base, t);
  if (fp !== base && !fp.startsWith(base + path.sep)) return null; // 防 ../ 越界
  try {
    const real = fs.realpathSync(fp); // P1-12：realpath 归一后再校验
    return isFile(real) ? real : null;
  } catch { return null; }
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
    // v2.1.1 修复：原来只找 <仓库>/tools/ffmpeg，但这个目录不存在——
    // ffmpeg 实际装在**工作区根**的 tools/ffmpeg（和 personal-website 同级），
    // 于是每次都悄悄回退到字符串 "ffmpeg"，靠系统 PATH 撞运气。PATH 里没有
    // 或版本不对时，视频首帧与 webp 缺失的兜底缩略图就全是 404。
    // 现在按「越靠外越优先」的顺序试两处，谁先命中用谁。
    const candidates = [
      path.resolve(__dirname, "..", "..", "..", "tools", "ffmpeg"), // 工作区根/tools/ffmpeg
      path.resolve(__dirname, "..", "..", "tools", "ffmpeg")        // 旧位置（兼容）
    ];
    for (const toolsDir of candidates){
      let dirs = [];
      try { dirs = fs.readdirSync(toolsDir); } catch { continue; }
      for (const d of dirs){
        const p = path.join(toolsDir, d, "bin", "ffmpeg.exe");
        if (isFile(p)) return p;
      }
    }
  } catch {}
  return "ffmpeg";
}

/**
 * 让 ffmpeg 把 JPEG 吐到 stdout，由**本进程**写盘（v2.4.7）。
 *
 * 这个函数取代了 v2.1.1 引入的 runFfmpeg（那个版本让 ffmpeg 自己写盘）。
 * 注意 child_process.execFile **不传 callback 时返回 ChildProcess 对象而非 Promise**，
 * await 它会立刻完成 —— v2.1.1 就是踩了这个坑，导致 isFile(out) 在 ffmpeg 启动前
 * 就判 false、缩略图恒为 null。这里继续用 callback 版保证真的等进程结束。
 *
 * 不能让 ffmpeg 自己写的原因：本机的 tools/ffmpeg 目录下的 ffmpeg.exe 带着
 * Low Mandatory Level 完整性标签（icacls 可见 Mandatory Label\Low Mandatory Level），
 * 属于低完整性进程。
 * 低完整性进程只能写同样被标记为 Low 的目录 —— 工作区里
 * ai-assistant / couple-site / docs 恰好继承了 Low 标签所以写得进去，
 * 而 personal-website 没有（等于 Medium），于是 ffmpeg 直接报
 * "Error opening output files: Permission denied"（exit -13）。
 *
 * 症状是「相册里的视频永远没有封面」，且只在 personal-website 站点复现、
 * couple-site 正常，极易被误判成路径或权限 bug。node 自身是 Medium 完整性，
 * 写这些目录没问题，所以改成「ffmpeg 只管算（输出到 stdout）＋ node 落盘」。
 */
function runFfmpegJpeg(bin, args, out){
  return new Promise((resolve) => {
    const full = args.concat(["-f", "image2pipe", "-vcodec", "mjpeg", "-"]);
    cp.execFile(bin, full, { timeout: 20000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" }, (err, stdout) => {
      if (err){
        try {
          console.error("[thumb]", JSON.stringify({ bin, out, err: (err && (err.code || err.message)) || String(err) }));
        } catch {}
      }
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
      if (!buf.length) { resolve(false); return; }
      try {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        // 先写 .part 再 rename：半截 JPEG 留在缓存目录会被当成有效缩略图
        const tmp = out + ".part";
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, out);
        resolve(true);
      } catch (e){
        try { console.error("[thumb-write]", JSON.stringify({ out, err: (e && e.code) || String(e) })); } catch {}
        resolve(false);
      }
    });
  });
}

// 视频首帧抽到 <thumbsDir>/.vthumb/<id>.jpg 并缓存（P1-16：异步 execFile + in-flight 去重）
function videoThumb(sc, id, file){
  const dir = path.join(sc.siteRoot, sc.thumbsDir, ".vthumb");
  const out = path.join(dir, safeName(id) + ".jpg");
  if (isFile(out)) return Promise.resolve(out);
  const key = "v:" + out;
  let p = thumbJobs.get(key);
  if (!p){
    p = (async () => {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      // v2.4.7：改走 stdout + node 落盘（ffmpeg 是低完整性进程，写不进本站点目录，见 runFfmpegJpeg 注释）
      await runFfmpegJpeg(ffmpegBin(), ["-ss", "0.5", "-i", file, "-frames:v", "1", "-vf", "scale=min(720\\,iw):-2", "-q:v", "4"], out);
      thumbJobs.delete(key);
      return isFile(out) ? out : null;
    })();
    thumbJobs.set(key, p);
  }
  return p;
}

// 图片兜底缩略图（webp 缺失时）：ffmpeg 压到 720 宽，缓存到 <thumbsDir>/.ithumb/<id>.jpg
function imageThumb(sc, id, file){
  const dir = path.join(sc.siteRoot, sc.thumbsDir, ".ithumb");
  const out = path.join(dir, safeName(id) + ".jpg");
  if (isFile(out)) return Promise.resolve(out);
  const key = "i:" + out;
  let p = thumbJobs.get(key);
  if (!p){
    p = (async () => {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      // v2.4.7：同上，ffmpeg 输出到 stdout，node 负责写盘
      await runFfmpegJpeg(ffmpegBin(), ["-i", file, "-frames:v", "1", "-vf", "scale=min(720\\,iw):-2", "-q:v", "5"], out);
      thumbJobs.delete(key);
      return isFile(out) ? out : null;
    })();
    thumbJobs.set(key, p);
  }
  return p;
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
    pipeline(fs.createReadStream(fp, { start: start, end: end }), res)
      .catch(() => { try { res.end(); } catch {} }); // P1-15：pipeline 传播流错误并清理，不再悬挂
    return;
  }
  res.writeHead(200, {
    "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "max-age=3600"
  });
  pipeline(fs.createReadStream(fp), res)
    .catch(() => { try { res.end(); } catch {} });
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
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>上传桥监控</title>
<!--
  手机「上传模式」监控页（v1.8.5）—— 单文件、零依赖。
  手机浏览器打开 http://<电脑IP>:8390/monitor ，输入桥 token 后：
    - 实时看：处理中(N) · 成功(绿) · 失败(红) · 待云端处理
    - 每行显示：站点名 · 相册名 · 原文件名 · 缩略图 · 进度条（云端处理进度）
    - 失败行可点「重试」→ 重新走 auto-process
    - 可勾选「自动刷新」每 2s 轮询 /monitor-data
    - 右上下发「给手机扫码」二维码（扫码直接进上传模式）
  安全（v1.9.1 安全批）：/monitor 仅本机可访问；页面所有请求带 Authorization: Bearer <token>；
    /monitor-data 也可用 /monitor 下发的会话 cookie（HttpOnly）轮询；
    一键润色 /process、/polish 已改 POST。
  桥地址固定 http://<电脑IP>:8390 —— 手机浏览器打开 http://<电脑IP>:8390/monitor 。
-->
<style>
  :root { --bg:#0f1420; --card:#1a2233; --line:#2a3550; --fg:#e8edf7; --dim:#8fa0c0;
          --ok:#31c48d; --bad:#f05252; --run:#f59e0b; --chip:#243250; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
         background:var(--bg); color:var(--fg); font-size:14px; }
  header { position:sticky; top:0; z-index:5; display:flex; align-items:center; gap:10px;
           padding:10px 14px; background:#131a2aee; border-bottom:1px solid var(--line);
           backdrop-filter:blur(6px); flex-wrap:wrap; }
  header h1 { font-size:16px; margin:0; font-weight:600; }
  .chip { background:var(--chip); border:1px solid var(--line); border-radius:999px;
          padding:3px 10px; font-size:12px; color:var(--dim); }
  .chip b { color:var(--fg); }
  .chip.ok b { color:var(--ok); } .chip.bad b { color:var(--bad); } .chip.run b { color:var(--run); }
  input[type=text] { background:#0d1322; border:1px solid var(--line); color:var(--fg);
         border-radius:8px; padding:6px 10px; font-size:13px; width:180px; }
  button { background:#2b3a5c; color:var(--fg); border:1px solid var(--line); border-radius:8px;
           padding:6px 12px; font-size:13px; cursor:pointer; }
  button:hover { background:#35486f; }
  button.primary { background:#2563eb; border-color:#2563eb; }
  button.danger { background:#7f1d1d; border-color:#93333a; }
  main { max-width:960px; margin:0 auto; padding:14px; display:flex; flex-direction:column; gap:10px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 14px; }
  .card h2 { font-size:13px; color:var(--dim); margin:0 0 8px; font-weight:600; letter-spacing:.5px; }
  .row { display:flex; align-items:center; gap:10px; padding:8px 6px; border-bottom:1px solid #202b44; }
  .row:last-child { border-bottom:none; }
  .thumb { width:44px; height:44px; border-radius:8px; object-fit:cover; background:#0d1322;
           flex:none; border:1px solid var(--line); }
  .meta { flex:1; min-width:0; }
  .meta .t { font-weight:600; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .meta .s { font-size:12px; color:var(--dim); margin-top:2px;
             white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .badge { font-size:11px; padding:2px 8px; border-radius:999px; flex:none; }
  .badge.ok { background:#0f3d2e; color:var(--ok); }
  .badge.bad { background:#4a1418; color:var(--bad); }
  .badge.run { background:#4a3a10; color:var(--run); }
  .badge.wait { background:#243250; color:var(--dim); }
  .pbar { height:6px; border-radius:4px; background:#0d1322; overflow:hidden; margin-top:6px; flex:none; width:120px; }
  .pbar i { display:block; height:100%; background:linear-gradient(90deg,#2563eb,#31c48d); }
  .empty { color:var(--dim); text-align:center; padding:18px 0; font-size:13px; }
  .qrwrap { display:flex; flex-direction:column; align-items:center; gap:8px; }
  #monitorQr { width:180px; height:180px; background:#fff; border-radius:10px; padding:6px; }
  .url { font-size:11px; color:var(--dim); word-break:break-all; text-align:center; max-width:240px; }
  .hist { font-size:12px; color:var(--dim); }
  .hist b { color:var(--fg); }
  @media (max-width:640px){ header h1 { font-size:14px; } input[type=text]{ width:120px; } }
</style>
</head>
<body>
<header>
  <h1>📡 上传桥监控</h1>
  <span class="chip run">处理中 <b id="nRun">0</b></span>
  <span class="chip ok">成功 <b id="nOk">0</b></span>
  <span class="chip bad">失败 <b id="nBad">0</b></span>
  <span class="chip">待云端处理 <b id="nWait">0</b></span>
  <input type="text" id="token" placeholder="桥 token（必填）" autocomplete="off">
  <button onclick="load()">刷新</button>
  <label class="chip"><input type="checkbox" id="auto" onchange="toggleAuto()"> 自动刷新</label>
  <span class="chip" id="lastUpd">—</span>
</header>
<main>
  <div class="card">
    <h2>处理队列</h2>
    <div id="rows"><div class="empty">等待数据…（输入 token 后点刷新）</div></div>
  </div>
  <div class="card">
    <h2>给手机扫码（直接进上传模式）</h2>
    <div class="qrwrap">
      <img id="monitorQr" alt="二维码（输入 token 后生成）" src="data:image/png;base64, ">
      <div class="url" id="monitorUrl">输入 token 后生成二维码</div>
    </div>
  </div>
  <div class="card">
    <h2>历史统计（今日）</h2>
    <div class="hist" id="hist">—</div>
  </div>
</main>
<script src="qrcode.js"></script>
<script>
const $ = id => document.getElementById(id);
const TOKEN = () => $("token").value.trim();
let timer = null;

// 所有请求带 Authorization（token）；credentials 带上 /monitor 下发的会话 cookie（/monitor-data 轮询免重复带 token）
function authHeaders(){
  const t = TOKEN();
  return t ? { "Authorization": "Bearer " + t } : {};
}
async function fetchJSON(u, opts){
  opts = opts || {};
  opts.headers = Object.assign({}, opts.headers || {}, authHeaders());
  opts.credentials = "include";
  const r = await fetch(u, opts);
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
  return j;
}

async function load(){
  try {
    const d = await fetchJSON("/monitor-data");
    $("nRun").textContent = d.running || 0;
    $("nOk").textContent = d.ok || 0;
    $("nBad").textContent = d.bad || 0;
    $("nWait").textContent = d.wait || 0;
    $("hist").innerHTML = "今日上传 <b>" + (d.total || 0) + "</b> · 成功 <b>" + (d.ok || 0) +
      "</b> · 失败 <b>" + (d.bad || 0) + "</b> · 云端处理队列 <b>" + (d.pending || 0) + "</b>";
    const rows = $("rows");
    const list = d.processing || [];
    if (!list.length){ rows.innerHTML = '<div class="empty">当前没有处理中的任务</div>'; }
    else {
      rows.innerHTML = "";
      for (const p of list){
        const row = document.createElement("div"); row.className = "row";
        const pct = Math.round((p.progress || 0) * 100);
        row.innerHTML =
          '<img class="thumb" src="/thumb?p=' + encodeURIComponent(p.thumb || "") + '&site=' + encodeURIComponent(p.site || "") + '" onerror="this.style.visibility=\'hidden\'">' +
          '<div class="meta"><div class="t">' + (p.name || p.id) + '</div>' +
          '<div class="s">' + (p.site || "") + (p.stage ? " · " + p.stage : "") +
          (p.step ? " · " + p.step : "") + '</div>' +
          '<div class="pbar"><i style="width:' + pct + '%"></i></div></div>' +
          '<span class="badge ' + (p.stage === "done" ? "ok" : "run") + '">' + pct + '%</span>';
        rows.appendChild(row);
      }
    }
    $("lastUpd").textContent = "更新于 " + new Date().toLocaleTimeString();
  } catch (e) {
    $("rows").innerHTML = '<div class="empty" style="color:#f05252">读取失败：' + e.message + "（检查 token / 电脑桥是否在跑）</div>";
  }
  buildMonitorQr();
}

function buildMonitorQr(){
  // P0-2：/info 不再回 token，二维码走鉴权路由 /qr-auth（页面已有 TOKEN）
  const base = location.origin + "/qr-auth?t=" + encodeURIComponent(TOKEN() || "");
  const qr = qrcode(0, "M");
  qr.addData(base); qr.make();
  const cell = 6, quiet = 4;
  const n = qr.getModuleCount() + quiet * 2;
  const cv = document.createElement("canvas");
  cv.width = cv.height = n * cell;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.fillStyle = "#111";
  for (let r = 0; r < qr.getModuleCount(); r++)
    for (let c = 0; c < qr.getModuleCount(); c++)
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
  $("monitorQr").src = cv.toDataURL("image/png");
  $("monitorUrl").textContent = base;
}

// v1.8.7（BUG-9）：一键重传 —— 失败任务重新走 auto-process（POST /process，携带 token）
async function retryProcess(id){
  try {
    await fetchJSON("/process?resend=1&id=" + encodeURIComponent(id), { method: "POST" });
    load();
  } catch (e){ alert("重试失败：" + e.message); }
}

// v1.8.5：一键润色 —— 把带 #draft 标记的本地草稿交给云端模型改写（POST /polish，携带 token）
async function polishDraft(id){
  try {
    await fetchJSON("/polish?id=" + encodeURIComponent(id), { method: "POST" });
    load();
  } catch (e){ alert("润色失败：" + e.message); }
}

async function deleteItem(id){
  if (!confirm("从监控队列删除这条记录？（不删云端文件）")) return;
  try { await fetchJSON("/monitor-item?id=" + encodeURIComponent(id), { method: "DELETE" }); load(); }
  catch (e){ alert("删除失败：" + e.message); }
}

function toggleAuto(){
  if ($("auto").checked){ timer = setInterval(load, 2000); load(); }
  else { clearInterval(timer); timer = null; }
}
$("token").addEventListener("keydown", e => { if (e.key === "Enter") load(); });
load();
</script>
</body>
</html>
`;

function startServer(cfg){
  const token = process.env.BRIDGE_TOKEN || cfg.token, bindPort = cfg.bindPort || 0;
  const maxRaw = cfg.maxRaw || MAX_RAW;
  const SITES = buildSites(cfg);
  const defaultSiteKey = cfg.defaultSite || Object.keys(SITES)[0];
  // ai-assistant 远程桥端口（测试可用 ASSISTANT_BRIDGE_PORT 或 cfg.assistantBridgePort 覆盖）
  const assistantBridgePort = Number(process.env.ASSISTANT_BRIDGE_PORT || cfg.assistantBridgePort || 8392);
  // 安全批：两服务 token 独立——/assistant/* 代理转发的是 ai-assistant 自己的 token，
  // 优先级：ASSISTANT_TOKEN 环境变量 > cfg.assistantToken > 读 ai-assistant/config.json remote.token > 回退桥 token（兼容旧部署）
  let assistantToken = process.env.ASSISTANT_TOKEN || cfg.assistantToken || "";
  if (!assistantToken) {
    try {
      const aCfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "ai-assistant", "config.json"), "utf8"));
      assistantToken = String((aCfg && aCfg.remote && aCfg.remote.token) || "");
    } catch { /* 读不到就回退桥 token */ }
  }
  if (!assistantToken) assistantToken = token;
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

  // ---- v2.0.0 #10 重复文件拦截：已上传文件的指纹索引 ----
  // 存在 <uploadRoot>/_fingerprints.json：{ "<指纹>": { file, name, ts, onSite } }
  //
  // v2.0.0 自检修复：原先上传落盘就记一笔，App 拿这个索引判重，于是「传上去了但还没
  // process-uploads 处理 / 还没发布」的文件也会被判成「已存在·跳过」，形成死锁——
  // 用户只能点「强制全传」。索引该记的是「已经上线」，不是「传过」。
  // 现在每条带 onSite 标记：上传时 false，处理完成后由 syncFpOnSite() 翻成 true。
  function fpIndexPath(root){ return path.join(root, "_fingerprints.json"); }
  function readFpIndex(root){
    try {
      const j = JSON.parse(fs.readFileSync(fpIndexPath(root), "utf8"));
      return (j && typeof j === "object" && !Array.isArray(j)) ? j : {};
    } catch { return {}; }
  }
  function writeFpIndex(root, idx){
    try { fs.writeFileSync(fpIndexPath(root), JSON.stringify(idx), "utf8"); } catch (e) { /* 写失败不影响上传 */ }
  }
  function recordFingerprint(root, fp, file, name){
    if (!fp) return;
    const idx = readFpIndex(root);
    const old = idx[fp];
    if (old){
      // 已经记过：保留原 ts，但 onSite 有可能后来被翻成 true，不能被 false 覆盖回去
      idx[fp] = { file: old.file || file, name: old.name || name || file, ts: old.ts || Date.now(), onSite: !!old.onSite };
    } else {
      idx[fp] = { file, name: name || file, ts: Date.now(), onSite: false };
    }
    writeFpIndex(root, idx);
  }
  /**
   * 把「已经处理完成」的指纹翻成 onSite=true。
   * 判定依据是 inbox 里该文件的 status==="processed"（process-uploads.js 归位成功后写的）。
   * 返回最新的索引对象。IO 很轻（只读两个 json），每次 /uploaded-index 都跑一次也不心疼。
   */
  function syncFpOnSite(root){
    const idx = readFpIndex(root);
    const r = readInbox(root);
    if (!r.ok) return idx;
    const done = new Set();
    for (const e of r.arr){
      if (e && e.file && e.status === "processed") done.add(e.file);
    }
    let dirty = false;
    for (const fp of Object.keys(idx)){
      const ent = idx[fp];
      if (!ent || ent.onSite) continue;
      if (done.has(ent.file)) { ent.onSite = true; dirty = true; }
    }
    if (dirty) writeFpIndex(root, idx);
    return idx;
  }
  /**
   * 取某站的完整指纹集合。索引为空且 inbox 有内容时先回填一次（每进程每站只做一次），
   * 回填是 IO 密集的，所以只在第一次请求时跑。
   */
  const fpBackfillDone = new Set();
  async function ensureFpIndex(root){
    const idx = readFpIndex(root);
    if (Object.keys(idx).length > 0 || fpBackfillDone.has(root)) return idx;
    fpBackfillDone.add(root);
    const r = readInbox(root);
    if (!r.ok) return idx;
    for (const e of r.arr) {
      if (!e || !e.file) continue;
      const fp = path.join(root, e.file);
      if (!isFile(fp)) continue;
      try {
        const f = await fingerprintOfFile(fp);
        // 回填时同样按状态区分：只有处理完成的才算「在网站上」
        idx[f] = { file: e.file, name: e.origName || e.name || e.file, ts: Date.now(), onSite: e.status === "processed" };
      } catch { /* 单个文件算不出就跳过，不影响其余 */ }
    }
    writeFpIndex(root, idx);
    return idx;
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

  // ?t=<token> 只允许在浏览器播放场景（系统播放器/浏览器无法加 Authorization 头）
  const T_ROUTE_WHITELIST = new Set(["/voice", "/mediafile"]);
  // v1.9.2（BUG-7）：/download/* 里免鉴权的**固定文件**（相对 app/download 的 posix 路径）。
  // 只放这两个：版本清单 + 安装包本体。缺了它们，token 一换，旧版 App 就再也升不上来。
  const PUBLIC_DOWNLOAD = new Set(["app-version.json", "上传器.apk"]);
  // P1：路径规范化（统一解码一次、折叠 //）——白名单校验与拼接用同一规范化串，防双编码绕过
  function normalizePath(raw){
    let p;
    try { p = decodeURIComponent(raw); } catch { return null; }
    p = p.replace(/\/{2,}/g, "/");
    return p || null;
  }
  // P2：/monitor 仅本机可访问（桌面监控窗）
  function isLoopback(remote){
    if (!remote) return true; // 无 socket（测试注入）按本机处理
    if (net.isIP(remote) === 0) return true; // 非 IP（unix socket 等）按本机处理
    if (remote === "::1") return true;
    if (remote.startsWith("::ffff:")) return isLoopback(remote.slice(7));
    if (net.isIP(remote) === 4) return remote === "127.0.0.1" || remote.startsWith("127.");
    return false;
  }
  // 监控页会话 cookie：/monitor 下发、/monitor-data 校验（页面轮询免每次带 token）
  const MONITOR_COOKIE = "mu_monitor";
  const monitorCookieVal = token ? crypto.createHmac("sha256", token).update("monitor").digest("hex") : "";
  function hasMonitorCookie(req){
    if (!monitorCookieVal) return false;
    const c = (req.headers.cookie || "").split(";").map(s => s.trim()).find(s => s.startsWith(MONITOR_COOKIE + "="));
    return !!c && c.slice(MONITOR_COOKIE.length + 1) === monitorCookieVal;
  }

  const srv = http.createServer((req, res) => {
    try {
    // P0-3：不再回 Access-Control-Allow-Origin: *（任意跨站页面可携 token 调用写接口）。
    // 同源（监控页/上传器页）与局域网 App 走 Authorization 头，不需要通配 CORS。
    // v2.1.0 例外：/visit 是**免鉴权的访客统计**端点，必须允许跨源——
    // 站点在 GitHub Pages 上、桥接在电脑的 8390，发 JSON 会先打预检。
    // 它不碰 token、只追加一行统计，放开 CORS 不会扩大任何已有权限。
    if (req.method === "OPTIONS") {
      const op = (() => { try { return normalizePath(new URL(req.url, "http://x").pathname); } catch { return null; } })();
      if (op === "/visit"){
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400"
        });
        res.end();
        return;
      }
      res.writeHead(204); res.end(); return;
    }

    const auth = req.headers["authorization"] || "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    // ?t=<token> 仅白名单路由放行（其余路由即便带 ?t= 也当无 token）
    const pathOnly = (() => { try { return normalizePath(new URL(req.url, "http://x").pathname); } catch { return null; } })();
    const qtok = pathOnly && T_ROUTE_WHITELIST.has(pathOnly)
      ? (() => { try { return new URL(req.url, "http://x").searchParams.get("t") || ""; } catch { return ""; } })()
      : "";
    const authed = (tok === token || qtok === token) && !!token;
    function deny(code, msg){ try { req.resume(); } catch {}; json(res, code, { error: msg }); return; }
    const url = () => { try { return new URL(req.url, "http://x"); } catch { return null; } };
    /**
     * v2.1.0：读一个 JSON 请求体并回调。
     *
     * 相册管理那几个写接口都要 body，早先的写法是每个 handler 自己挂 data/end 监听、
     * 自己处理 413 与 JSON 解析失败——复制到第三份就该抽出来了。上限沿用 MAX_BODY
     * （相册写接口只传文件名和配文，12 MB 足够宽裕）。
     * onBody 允许返回 Promise；异常统一转 500，不让畸形请求打死进程。
     */
    function readBody(req, res, onBody){
      let body = "", tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        body += c;
        if (body.length > MAX_BODY){
          tooBig = true;
          try { res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}'); } catch {}
          body = "";
        }
      });
      req.on("end", () => {
        if (tooBig) return;
        let j;
        try { j = JSON.parse(body); } catch { return deny(400, "bad json"); }
        Promise.resolve()
          .then(() => onBody(j))
          .catch(e => { try { json(res, 500, { error: String(e && e.message || e) }); } catch {} });
      });
      req.on("error", () => {});
    }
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

    // GET /info — addresses + port（P0-2：不再回 token；监控页二维码改走 /qr-auth 鉴权路由）
    if (req.method === "GET" && req.url.split("?")[0] === "/info"){
      const port = srv.address() ? srv.address().port : bindPort;
      json(res, 200, { ips: lanIPs(), port });
      return;
    }

    // GET /qr-auth?t=<token> — 监控页二维码专用：校验 token 后回 ips/port（token 不进 /info）
    if (req.method === "GET" && req.url.split("?")[0] === "/qr-auth"){
      const u = url(); if (!u) return deny(400, "bad uri");
      const t = u.searchParams.get("t") || "";
      if (!token || t !== token){ return deny(401, "unauthorized"); }
      const port = srv.address() ? srv.address().port : bindPort;
      json(res, 200, { ips: lanIPs(), port });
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

    // v2.5.1：情侣站相册的 item 列表（/albums 封面、/album/photos、/album/timeline 三处共用）
    // 只读 profile.json 一次，避免三份代码各自解析、各自踩坑。
    function profileAlbums(sc){
      try {
        const prof = JSON.parse(fs.readFileSync(path.join(sc.siteRoot, "content", "profile.json"), "utf8"));
        return (prof && prof.photos && prof.photos.albums) || [];
      } catch { return []; }
    }

    // v2.5.1：把「原文件路径 / 文件名」翻成 thumbsDir 下的相对路径（App 拿它拼 /thumb?p=）
    //
    // 为什么必须真的查文件系统而不是拼字符串：情侣站的 .thumbs 是**平铺**的，
    // 而且两类文件的命名规则不同——
    //   图片：<基名>.webp
    //   视频：<基名>_poster.webp（封面由 make_posters.py 生成）
    // 原来一律写 bn + ".webp"，于是情侣站所有视频缩略图 404（相册里视频格子一片空白）。
    // 这里按候选顺序找，找到第一个真实存在的就返回；实在没有返回 null，
    // App 侧 cover=null 就不会去请求 /thumb（不再产生一串 404）。
    function thumbPathFor(sc, src){
      const rel = String(src || "").replace(/\\/g, "/");
      if (!rel) return null;
      const bn = path.basename(rel).replace(/\.[^.]+$/, "");
      const isVid = MEDIA_VID_RE.test(rel);
      const cands = isVid
        ? [bn + "_poster.webp", bn + ".webp"]
        : [bn + ".webp", bn + "_poster.webp"];
      for (const c of cands){
        if (isFile(path.join(sc.siteRoot, sc.thumbsDir, c))) return c;
      }
      return null;
    }

    // GET /albums?site=<key> — [{name, cover}] + fixedTags
    if (req.method === "GET" && req.url.split("?")[0] === "/albums"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      let albums = [];
      if (sc.albumsMode === "profile") {
        // Couple-site: read album names from profile.json
        // v2.5.1：cover 以前硬编码 null，于是相册列表层每一格都是空白（只有名字）。
        // 现在取相册里**第一张有缩略图**的条目——优先图片，其次视频封面，
        // 和 profile.json 里的排列顺序一致，用户看到的就是他自己挑的第一张。
        albums = profileAlbums(sc).map(a => {
          const items = a.items || [];
          let cover = null;
          for (const it of items){
            const t = thumbPathFor(sc, it.src);
            if (t){ cover = t; break; }
          }
          return { name: a.title || a.name || "未命名", cover };
        });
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

    // ===================== v2.1.0 相册管理（场景 1 / 5） =====================
    // 站点侧只认「文件 + 旁车 txt」，这里就把同一套约定暴露成 JSON：
    //   个人站：content/daily/<相册>/<图>.jpg + 同名 .txt（首行配文，第二行 #tag）
    //   情侣站：content/photos/ 平铺文件，相册归属/标题/配文全在 content/profile.json
    // 所有写操作都先做 realpath 越界校验，再动手。

    // 相册内文件清单：按「.txt 是旁车，不算照片」过滤
    function listAlbumPhotos(sc, albumName){
      if (sc.albumsMode === "profile") return [];
      const dir = path.join(sc.siteRoot, sc.albumsDir, albumName);
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return []; }
      const imgs = names.filter(f => MEDIA_IMG_RE.test(f)).sort((a, b) => a.localeCompare(b, "zh"));
      // 封面：_cover.txt 里写的是**不含扩展名**的基名，与 build.js 完全一致
      let coverBase = "";
      try { coverBase = fs.readFileSync(path.join(dir, "_cover.txt"), "utf8").trim().replace(/\.[^.]+$/, ""); } catch {}
      return imgs.map(f => {
        const base = f.replace(/\.[^.]+$/, "");
        let caption = "";
        try { caption = fs.readFileSync(path.join(dir, base + ".txt"), "utf8"); } catch {}
        return {
          name: f,
          base,
          caption,
          // 缩略图相对 thumbsDir 的路径，App 用 /thumb?p= 取
          thumb: sc.albumsDir.replace(/^content\//, "") + "/" + albumName + "/" + base + ".webp",
          size: (() => { try { return fs.statSync(path.join(dir, f)).size; } catch { return 0; } })(),
          cover: !!coverBase && base === coverBase
        };
      });
    }

    // GET /album/photos?album=<名>&site= — 单个相册的全部照片
    if (req.method === "GET" && req.url.split("?")[0] === "/album/photos"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const album = decodeFlex(u.searchParams.get("album") || "", "");
      const sc = resolveSite(req);
      if (!album){ return deny(400, "missing album"); }
      if (sc.albumsMode === "profile"){
        // 情侣站：从 profile.json 里取该相册的 items
        let prof = null;
        try { prof = JSON.parse(fs.readFileSync(path.join(sc.siteRoot, "content", "profile.json"), "utf8")); } catch {}
        const al = prof && prof.photos && (prof.photos.albums || []).find(x => (x.name || "") === album);
        if (!al) return json(res, 404, { error: "album not found" });
        const items = (al.items || []).map((it, i) => {
          const src = String(it.src || "");
          const bn = path.basename(src).replace(/\.[^.]+$/, "");
          return {
            name: path.basename(src),
            base: bn,
            caption: [it.title || "", it.desc || ""].filter(Boolean).join("\n"),
            // v2.5.1：情侣站 thumbs 是平铺的，且视频封面叫 <基名>_poster.webp；
            // 原来一律写 bn + ".webp"，视频格子就永远 404 白屏。这里交给统一的查找函数。
            thumb: thumbPathFor(sc, src),
            size: (() => { try { return fs.statSync(path.join(sc.siteRoot, src)).size; } catch { return 0; } })(),
            cover: false,
            idx: i
          };
        });
        json(res, 200, { album, mode: "profile", photos: items });
        return;
      }
      json(res, 200, { album, mode: "dirs", photos: listAlbumPhotos(sc, album) });
      return;
    }

    // GET /album/timeline?site=&limit= — 时间线：所有相册混排，按修改时间倒序
    if (req.method === "GET" && req.url.split("?")[0] === "/album/timeline"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const sc = resolveSite(req);
      const limit = Math.max(1, Math.min(500, parseInt(u.searchParams.get("limit") || "200", 10) || 200));
      const all = [];
      if (sc.albumsMode === "profile"){
        let prof = null;
        try { prof = JSON.parse(fs.readFileSync(path.join(sc.siteRoot, "content", "profile.json"), "utf8")); } catch {}
        for (const al of ((prof && prof.photos && prof.photos.albums) || [])){
          for (const it of (al.items || [])){
            const src = String(it.src || "");
            const bn = path.basename(src).replace(/\.[^.]+$/, "");
            let mtime = 0;
            try { mtime = fs.statSync(path.join(sc.siteRoot, src)).mtimeMs; } catch {}
            // v2.5.1：同上——视频走 <基名>_poster.webp，找不到给 null（App 跳过请求）
            all.push({ album: al.name || "", name: path.basename(src), base: bn, thumb: thumbPathFor(sc, src),
                       caption: it.title || "", mtime });
          }
        }
      } else {
        let dirs = [];
        try { dirs = fs.readdirSync(path.join(sc.siteRoot, sc.albumsDir)); } catch {}
        for (const name of dirs){
          let st = null;
          try { st = fs.statSync(path.join(sc.siteRoot, sc.albumsDir, name)); } catch { continue; }
          if (!st.isDirectory()) continue;
          for (const p of listAlbumPhotos(sc, name)){
            let mtime = 0;
            try { mtime = fs.statSync(path.join(sc.siteRoot, sc.albumsDir, name, p.name)).mtimeMs; } catch {}
            all.push({ album: name, name: p.name, base: p.base, thumb: p.thumb, caption: p.caption, mtime });
          }
        }
      }
      all.sort((a, b) => b.mtime - a.mtime);
      json(res, 200, { total: all.length, photos: all.slice(0, limit) });
      return;
    }

    // GET /search?q=&from=&to=&site=&limit= — v2.5.0 全局搜索
    //
    // 一次请求跨六个模块（聊天 / 记账 / 待办 / 速查卡 / 回收站 / 相册）返回分组结果。
    // 为什么由桥接统一搜而不是 App 端自己拉六份数据：App 现在每个模块的接口是分开的，
    // 分别拉一遍要六次往返，而且相册的 /album/timeline 有 200 张上限，搜不到更早的照片。
    //
    // 时间范围 from/to 都是**本地日历日、两端包含**（边界定义写在 search-logic.js 里）。
    // 没有时间戳的条目在设了范围时不出现——无法证明它落在范围内。
    //
    // 注意：聊天数据不在本进程里，要从 ai-assistant 的 8392 取；取不到就按空处理，
    // 不让聊天那一组拖垮其余五组（记账/待办这些是本地读的，一定拿得到）。
    if (req.method === "GET" && req.url.split("?")[0] === "/search"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const sc = resolveSite(req);
      const q = u.searchParams.get("q") || "";
      const range = searchLogic.makeRange(u.searchParams.get("from"), u.searchParams.get("to"));
      const limit = Math.max(1, Math.min(searchLogic.MAX_PER_MODULE,
        parseInt(u.searchParams.get("limit") || "20", 10) || 20));

      // 记账：引擎在 load 时已经挂上，没有引擎（缺配置）就给空数组
      let ledgerRows = [];
      if (ledgerEngine) {
        try { ledgerRows = ledgerEngine.getRecords({}) || []; } catch { ledgerRows = []; }
      }

      // 相册：**全量**扫描，不走 /album/timeline 的 200 上限
      const albumRows = [];
      if (sc.albumsMode === "profile"){
        let prof = null;
        try { prof = JSON.parse(fs.readFileSync(path.join(sc.siteRoot, "content", "profile.json"), "utf8")); } catch {}
        for (const al of ((prof && prof.photos && prof.photos.albums) || [])){
          const an = al.name || "";
          for (const it of (al.items || [])){
            const src = String(it.src || "");
            const bn = path.basename(src).replace(/\.[^.]+$/, "");
            let mtime = 0;
            try { mtime = fs.statSync(path.join(sc.siteRoot, src)).mtimeMs; } catch {}
            // v2.5.1：同上——视频封面是 <基名>_poster.webp，统一走查找函数
            albumRows.push({ album: an, name: path.basename(src), base: bn, thumb: thumbPathFor(sc, src),
              caption: [it.title || "", it.desc || ""].filter(Boolean).join("\n"), mtime });
          }
        }
      } else {
        let dirs = [];
        try { dirs = fs.readdirSync(path.join(sc.siteRoot, sc.albumsDir)); } catch {}
        for (const name of dirs){
          let st = null;
          try { st = fs.statSync(path.join(sc.siteRoot, sc.albumsDir, name)); } catch { continue; }
          if (!st.isDirectory()) continue;
          for (const p of listAlbumPhotos(sc, name)){
            let mtime = 0;
            try { mtime = fs.statSync(path.join(sc.siteRoot, sc.albumsDir, name, p.name)).mtimeMs; } catch {}
            albumRows.push({ album: name, name: p.name, base: p.base, thumb: p.thumb, caption: p.caption, mtime });
          }
        }
      }

      // 回收站：listTrash 会顺手清掉过期项，正是我们要的语义
      let trashRows = [];
      try { trashRows = trash.listTrash(sc) || []; } catch { trashRows = []; }

      const local = {
        ledger: ledgerRows,
        todo: (() => { try { return daily.readTodos(sc) || []; } catch { return []; } })(),
        kit: (() => { try { return daily.readKit(sc) || []; } catch { return []; } })(),
        trash: trashRows,
        album: albumRows,
      };

      // 聊天走 8392 的内部请求；失败不影响其余五组，只是 chat 组为空
      fetchAssistantHistory((hist) => {
        const r = searchLogic.aggregate(Object.assign({ chat: hist }, local), q, { limit, range });
        if (!r.ok) return json(res, 400, r);
        r.site = sc.key || "";
        json(res, 200, r);
      });
      return;
    }

    // 取 ai-assistant 的聊天历史（内部调用，带 assistantToken）。拿不到就给空数组。
    function fetchAssistantHistory(cb){
      const done = (() => { let d = false; return (v) => { if (d) return; d = true; cb(v); }; })();
      const req2 = http.request({
        host: "127.0.0.1", port: assistantBridgePort, path: "/history", method: "GET",
        headers: { Authorization: "Bearer " + assistantToken }, timeout: 3000,
      }, (r2) => {
        let buf = "";
        r2.setEncoding("utf8");
        r2.on("data", (d) => { buf += d; if (buf.length > 8 * 1024 * 1024) { buf = ""; } });
        r2.on("end", () => {
          let items = [];
          try { const j = JSON.parse(buf); items = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : []); } catch {}
          done(items);
        });
      });
      req2.on("timeout", () => { try { req2.destroy(); } catch {} done([]); });
      req2.on("error", () => done([]));
      req2.end();
    }

    // POST /album/delete {site, album, files:[名], purge:bool}
    // v2.1.1：删「一张照片的全部痕迹」——网站上的成品、配文旁车、缩略图、
    // 封面指针，以及电脑端「待上传/已处理」里的原图归档，外加 _inbox.json 里的记录。
    // purge=false 只删网站侧（保留原图，方便找回）；手机端默认传 true。
    if (req.method === "POST" && req.url.split("?")[0] === "/album/delete"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const album = String((j && j.album) || "");
        const files = Array.isArray(j && j.files) ? j.files : [];
        const purge = !!(j && j.purge);
        if (!album || !files.length) return json(res, 400, { error: "missing album/files" });
        if (sc.albumsMode === "profile"){
          return json(res, 400, { error: "profile 站点不支持在这里删照片，请在 profile.json 里改" });
        }
        const dir = path.resolve(path.join(sc.siteRoot, sc.albumsDir, album));
        const root = path.resolve(path.join(sc.siteRoot, sc.albumsDir));
        if (!dir.startsWith(root + path.sep)) return deny(400, "bad album");
        // 缩略图目录：content/daily → daily（与 listAlbumPhotos 同一套映射）
        const thumbDir = path.join(sc.siteRoot, sc.thumbsDir, sc.albumsDir.replace(/^content\//, ""), album);
        const removed = [], failed = [], purged = [];
        // v2.3.0 场景 #9：原图不再直接 unlink，先挪进站点自己的回收站（30 天可还原）。
        // trashDir 放在 uploadRoot 下，和 _inbox.json 同级，按站点天然隔离。
        const trashed = [];
        // 读一次 inbox，全部删完再写回（每张图都读写一次 JSON 太浪费）
        let inbox = null, inboxPath = null;
        if (purge){
          inboxPath = path.join(sc.uploadRoot, "_inbox.json");
          try { inbox = JSON.parse(fs.readFileSync(inboxPath, "utf8")); } catch { inbox = null; }
          if (!Array.isArray(inbox)) inbox = null;
        }
        const del = (p) => { try { fs.unlinkSync(p); return true; } catch { return false; } };
        for (const f of files){
          const nm = path.basename(String(f));
          if (!MEDIA_IMG_RE.test(nm)) { failed.push(nm); continue; }
          const fp = path.resolve(dir, nm);
          if (!fp.startsWith(dir + path.sep)) { failed.push(nm); continue; }
          const base = nm.replace(/\.[^.]+$/, "");
          let ok = false;
          try { fs.unlinkSync(fp); ok = true; } catch (e){ if (e.code === "ENOENT") ok = true; }
          if (!ok) { failed.push(nm); continue; }
          del(path.join(dir, base + ".txt"));
          del(path.join(thumbDir, base + ".webp"));
          // 封面指针指向这张图 → 一起清掉，否则站点会引用一个不存在的文件
          try {
            const coverTxt = path.join(dir, "_cover.txt");
            if (fs.existsSync(coverTxt) && fs.readFileSync(coverTxt, "utf8").trim() === base) del(coverTxt);
          } catch {}
          removed.push(nm);
          // v2.3.0 #9：原图归档的处理不再受「有没有 _inbox.json」限制。
          // 旧代码这里是 `if (!purge || !inbox) continue;`——inbox 读失败（文件不存在/
          // 损坏）时连归档都跳过，原图会留在电脑上变成孤儿文件，而用户以为删干净了。
          // 归档扫描只依赖 purge 开关，inbox 清理单独判。
          if (!purge) continue;
          // 原图归档：/album/delete 只拿到网站上的成品名，用「同名基名」在
          // 待上传/已处理 里找。process-uploads 归档时用的是上传名（= base），
          // 重名会加 _2/_3 后缀，所以这里按前缀匹配兜底。
          // 三个落点都扫：已处理（长期归档）、待压缩/已压缩（流水线中间产物）。
          // 后两个在工作区根下（与 uploadRoot 同级），process-uploads.js 里叫 STAGE/DONE。
          const wsRoot = path.dirname(path.resolve(sc.uploadRoot));
          const archDirs = [
            path.join(sc.uploadRoot, "已处理"),
            path.join(wsRoot, "待压缩"),
            path.join(wsRoot, "已压缩")
          ];
          for (const ad of archDirs){
            let names = [];
            try { names = fs.readdirSync(ad); } catch { continue; }
            for (const n of names){
              const nb = n.replace(/\.[^.]+$/, "");
              // 只认「同名」或「同名_数字」两种形态，避免误删同前缀的别的图
              const sameName = nb === base || /^_\d+$/.test(nb.slice(base.length));
              if (!sameName) continue;
              // v2.3.0 #9：改成进回收站而不是直接删（三个归档目录 origin 各不同）
              const origin = ad.endsWith("已处理") ? "processed"
                : ad.endsWith("待压缩") ? "pending"
                : ad.endsWith("已压缩") ? "compressed" : "processed";
              // v2.3.1 M1：把这条文件在 inbox 里原本的**整条记录**存进回收站 meta
              // （含 file / publishedAt / processedAt），还原时才能精确补回上传历史。
              // 不传的话还原后历史就永久丢了，而且指纹索引仍是 onSite=true，
              // 用户重传同一张图会被判「已传过」跳过——既查不到也传不上去。
              const inboxRecord = origin === "processed" && inbox
                ? (inbox.find(it => it && it.status === "processed" &&
                    path.basename(String(it.file || "")) === n) || null)
                : null;
              const m = trash.moveToTrash(sc, path.join(ad, n), { album, origin, inboxRecord });
              if (m) {
                purged.push(path.basename(ad) + "/" + n);
                trashed.push(m.id);
              }
            }
          }
          if (!inbox) continue;
          // inbox 记录：status=processed 且 file 指向刚删掉的那份
          const before = inbox.length;
          const kept = inbox.filter(it => {
            if (!it) return false;
            const fl = String(it.file || "");
            if (it.status !== "processed") return true;
            const bn = path.basename(fl).replace(/\.[^.]+$/, "");
            return !(bn === base || bn.startsWith(base + "_"));
          });
          if (kept.length !== before){
            inbox = kept;
            purged.push("_inbox.json −" + (before - kept.length));
          }
        }
        if (purge && inbox && inboxPath){
          try { fs.writeFileSync(inboxPath, JSON.stringify(inbox, null, 2), "utf8"); } catch {}
        }
        json(res, 200, { ok: true, removed, failed, purged, purge, trashed });
      });
    }

    // POST /album/caption {site, album, file, caption} — 改配文（写同名 .txt）
    if (req.method === "POST" && req.url.split("?")[0] === "/album/caption"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const album = String((j && j.album) || "");
        const file = path.basename(String((j && j.file) || ""));
        if (!album || !file) return json(res, 400, { error: "missing album/file" });
        if (!MEDIA_IMG_RE.test(file)) return deny(400, "bad file");
        const dir = path.resolve(path.join(sc.siteRoot, sc.albumsDir, album));
        const root = path.resolve(path.join(sc.siteRoot, sc.albumsDir));
        if (!dir.startsWith(root + path.sep)) return deny(400, "bad album");
        if (!isFile(path.join(dir, file))) return json(res, 404, { error: "photo not found" });
        const base = file.replace(/\.[^.]+$/, "");
        const txt = path.join(dir, base + ".txt");
        const caption = String((j && j.caption) || "").slice(0, 2000);
        try {
          if (caption.trim()) fs.writeFileSync(txt, caption, "utf8");
          else try { fs.unlinkSync(txt); } catch {}
          json(res, 200, { ok: true, album, file, caption });
        } catch (e){ json(res, 500, { error: String(e && e.message || e) }); }
      });
    }

    // POST /album/cover {site, album, file} — 设封面（写 _cover.txt 基名，build.js 认这个）
    if (req.method === "POST" && req.url.split("?")[0] === "/album/cover"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const album = String((j && j.album) || "");
        const file = path.basename(String((j && j.file) || ""));
        if (!album || !file) return json(res, 400, { error: "missing album/file" });
        if (!MEDIA_IMG_RE.test(file)) return deny(400, "bad file");
        if (sc.albumsMode === "profile"){
          return json(res, 400, { error: "profile 站点的封面请在 profile.json 里调顺序" });
        }
        const dir = path.resolve(path.join(sc.siteRoot, sc.albumsDir, album));
        const root = path.resolve(path.join(sc.siteRoot, sc.albumsDir));
        if (!dir.startsWith(root + path.sep)) return deny(400, "bad album");
        if (!isFile(path.join(dir, file))) return json(res, 404, { error: "photo not found" });
        try {
          fs.writeFileSync(path.join(dir, "_cover.txt"), file.replace(/\.[^.]+$/, "") + "\n", "utf8");
          json(res, 200, { ok: true, album, file });
        } catch (e){ json(res, 500, { error: String(e && e.message || e) }); }
      });
    }

    // ===================== v2.1.2 相册增删改（只做个人站） =====================
    // 个人站的相册就是一个目录，增删改 = 目录操作 + 缩略图目录同步。
    // 情侣站的相册是 content/profile.json 里的一个数组，结构完全不同（没有目录、
    // 没有旁车 txt），这里一律 400，留给以后单独做。

    // 相册名会直接进文件系统：挡掉路径分隔符、Windows 通配符、控制字符与上跳写法
    function safeAlbumName(n){
      const s = String(n == null ? "" : n).trim();
      if (!s || s.length > 64) return null;
      if (/[\\/:*?"<>|\x00-\x1f]/.test(s)) return null;
      if (s === "." || s === ".." || s.startsWith(".")) return null;
      return s;
    }
    // 相册目录：先 resolve 再确认仍在 albumsDir 之下（与 /album/delete 同一套校验）
    function albumDirOf(sc, name){
      const root = path.resolve(path.join(sc.siteRoot, sc.albumsDir));
      const dir = path.resolve(path.join(root, name));
      if (dir === root || !dir.startsWith(root + path.sep)) return null;
      return dir;
    }
    function albumThumbDirOf(sc, name){
      const root = path.resolve(path.join(sc.siteRoot, sc.thumbsDir, sc.albumsDir.replace(/^content\//, "")));
      const dir = path.resolve(path.join(root, name));
      if (dir === root || !dir.startsWith(root + path.sep)) return null;
      return dir;
    }
    // 跨盘 rename 会抛 EXDEV：退化成 copy + unlink
    function moveFile(src, dst){
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try { fs.renameSync(src, dst); }
        catch (e){
          if (e.code !== "EXDEV") throw e;
          fs.copyFileSync(src, dst);
          fs.unlinkSync(src);
        }
        return true;
      } catch { return false; }
    }
    /**
     * 改 _inbox.json 里的相册归属。
     *
     * 归档原图在「已处理」里是平铺的（文件名不带相册），所以移动/改名**不动文件**，
     * 只把记录里 result.target 的相册前缀改写掉——用户明确要的就是「只改归属记录」。
     * reTarget 返回新 target（null = 保持不变，false = 删掉这条记录）；
     * 也允许直接改 it.result 后返回 null（删相册但保留原图时用，例如摘掉归属字段）。
     */
    function editInboxTargets(sc, reTarget){
      const p = path.join(sc.uploadRoot, "_inbox.json");
      let arr = null;
      try { arr = JSON.parse(fs.readFileSync(p, "utf8")); } catch { return 0; }
      if (!Array.isArray(arr)) return 0;
      let n = 0;
      const out = [];
      for (const it of arr){
        if (!it){ continue; }
        const cur = it.result && typeof it.result.target === "string" ? it.result.target : null;
        if (cur == null){ out.push(it); continue; }
        const before = JSON.stringify(it.result || null);
        const nxt = reTarget(cur, it);
        if (nxt === false){ n++; continue; }        // 整条记录作废（删相册且彻底清）
        if (nxt && nxt !== cur){ it.result.target = nxt; n++; }
        else if (JSON.stringify(it.result || null) !== before) n++;   // 回调自己改了 result
        out.push(it);
      }
      if (n){ try { fs.writeFileSync(p, JSON.stringify(out, null, 2), "utf8"); } catch {} }
      return n;
    }
    // 「推新至线上」：与上传页那个开关同一个开关（App 把它随请求一起带上来）
    function publishIfAsked(sc, publish){
      if (!publish) return false;
      if (publishRunning) return false;   // 上一次还没跑完，不叠加重启
      runPublish(sc.siteRoot, "");
      return true;
    }

    // POST /album/create {site, name, publish} — 新建相册（建目录 + 空缩略图目录）
    if (req.method === "POST" && req.url.split("?")[0] === "/album/create"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        if (sc.albumsMode === "profile") return json(res, 400, { error: "profile 站点不支持新建相册" });
        const name = safeAlbumName(j && j.name);
        if (!name) return json(res, 400, { error: "相册名不合法（不能含 \\ / : * ? \" < > |，且不能以 . 开头）" });
        const dir = albumDirOf(sc, name);
        if (!dir) return deny(400, "bad album");
        if (fs.existsSync(dir)) return json(res, 409, { error: "exists", name });
        try {
          fs.mkdirSync(dir, { recursive: true });
          const td = albumThumbDirOf(sc, name);
          if (td) try { fs.mkdirSync(td, { recursive: true }); } catch {}
        } catch (e){ return json(res, 500, { error: "新建失败：" + (e && e.message || e) }); }
        const published = publishIfAsked(sc, !!(j && j.publish));
        json(res, 200, { ok: true, name, published });
      });
    }

    // POST /album/rename {site, from, to, publish} — 相册改名（目录 + 缩略图目录 + 归档归属）
    if (req.method === "POST" && req.url.split("?")[0] === "/album/rename"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        if (sc.albumsMode === "profile") return json(res, 400, { error: "profile 站点不支持重命名相册" });
        const from = safeAlbumName(j && j.from), to = safeAlbumName(j && j.to);
        if (!from || !to) return json(res, 400, { error: "相册名不合法" });
        if (from === to) return json(res, 400, { error: "新旧同名" });
        const sDir = albumDirOf(sc, from), dDir = albumDirOf(sc, to);
        if (!sDir || !dDir) return deny(400, "bad album");
        if (!fs.existsSync(sDir)) return json(res, 404, { error: "相册不存在" });
        if (fs.existsSync(dDir)) return json(res, 409, { error: "目标相册已存在", name: to });
        try {
          fs.renameSync(sDir, dDir);
        } catch (e){
          return json(res, 500, { error: "改名失败：" + (e && e.message || e) });
        }
        // 缩略图目录跟着改（改名不是重建，webp 不用重新生成）
        const sT = albumThumbDirOf(sc, from), dT = albumThumbDirOf(sc, to);
        let thumbsMoved = false;
        if (sT && dT && fs.existsSync(sT)) thumbsMoved = moveFile(sT, dT);
        // 归档归属：result.target 形如「旧相册名/xxx.jpg」，只换前缀
        const inboxChanged = editInboxTargets(sc, (cur) => {
          const pre = from + "/";
          return cur.startsWith(pre) ? to + "/" + cur.slice(pre.length) : null;
        });
        let photos = 0;
        try { photos = fs.readdirSync(dDir).filter(f => MEDIA_IMG_RE.test(f)).length; } catch {}
        const published = publishIfAsked(sc, !!(j && j.publish));
        json(res, 200, { ok: true, from, to, photos, thumbsMoved, inboxChanged, published });
      });
    }

    // POST /album/move {site, from, to, files:[名], create, publish}
    // 把一批图搬到另一个相册：成品图 + 旁车 txt + 缩略图 + 封面指针，一个不落。
    // create=true 时目标相册不存在就顺手建出来（App 的「+ 新建相册…」走这条）。
    if (req.method === "POST" && req.url.split("?")[0] === "/album/move"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        if (sc.albumsMode === "profile") return json(res, 400, { error: "profile 站点不支持移动图片" });
        const from = safeAlbumName(j && j.from), to = safeAlbumName(j && j.to);
        const files = Array.isArray(j && j.files) ? j.files : [];
        const create = !!(j && j.create);
        if (!from || !to) return json(res, 400, { error: "相册名不合法" });
        if (from === to) return json(res, 400, { error: "同一相册，无需移动" });
        if (!files.length) return json(res, 400, { error: "missing files" });
        const sDir = albumDirOf(sc, from), dDir = albumDirOf(sc, to);
        if (!sDir || !dDir) return deny(400, "bad album");
        if (!fs.existsSync(sDir)) return json(res, 404, { error: "源相册不存在" });
        if (!fs.existsSync(dDir)){
          if (!create) return json(res, 404, { error: "目标相册不存在", needCreate: true });
          try {
            fs.mkdirSync(dDir, { recursive: true });
            const td = albumThumbDirOf(sc, to);
            if (td) try { fs.mkdirSync(td, { recursive: true }); } catch {}
          } catch (e){ return json(res, 500, { error: "新建目标相册失败：" + (e && e.message || e) }); }
        }
        const sT = albumThumbDirOf(sc, from), dT = albumThumbDirOf(sc, to);
        // 源相册的封面指针（不含扩展名的基名）
        let coverBase = "";
        try { coverBase = fs.readFileSync(path.join(sDir, "_cover.txt"), "utf8").trim().replace(/\.[^.]+$/, ""); } catch {}
        const moved = [], failed = [], coverMoved = [];
        const movedBases = new Set();
        for (const f of files){
          const nm = path.basename(String(f));
          if (!MEDIA_IMG_RE.test(nm)) { failed.push(nm); continue; }
          const src = path.join(sDir, nm);
          const dst = path.join(dDir, nm);
          if (!isFile(src)) { failed.push(nm); continue; }
          // 目标同名文件已存在时不覆盖——宁可报失败，也不静默吃掉一张图
          if (fs.existsSync(dst)) { failed.push(nm); continue; }
          const base = nm.replace(/\.[^.]+$/, "");
          if (!moveFile(src, dst)) { failed.push(nm); continue; }
          moved.push(nm);
          movedBases.add(base);
          // 配文旁车
          const stxt = path.join(sDir, base + ".txt");
          if (isFile(stxt)) moveFile(stxt, path.join(dDir, base + ".txt"));
          // 缩略图（跨盘也照搬）
          if (sT && dT){
            const sw = path.join(sT, base + ".webp");
            if (isFile(sw)) moveFile(sw, path.join(dT, base + ".webp"));
          }
        }
        // 封面移交：被搬走的图原本是源相册封面 → 源相册不再有封面，目标相册接过去
        if (coverBase && movedBases.has(coverBase)){
          try { fs.unlinkSync(path.join(sDir, "_cover.txt")); } catch {}
          if (!fs.existsSync(path.join(dDir, "_cover.txt"))){
            try { fs.writeFileSync(path.join(dDir, "_cover.txt"), coverBase + "\n", "utf8"); coverMoved.push(coverBase); } catch {}
          }
        }
        // 归档归属：只改 result.target 的相册前缀，原图文件不动
        const inboxChanged = editInboxTargets(sc, (cur) => {
          const pre = from + "/";
          if (!cur.startsWith(pre)) return null;
          const rest = cur.slice(pre.length);
          const b = rest.replace(/\.[^.]+$/, "");
          return movedBases.has(b) ? to + "/" + rest : null;
        });
        const published = publishIfAsked(sc, !!(j && j.publish));
        json(res, 200, { ok: true, from, to, moved, failed, coverMoved, inboxChanged, published });
      });
    }

    // POST /album/drop {site, album, purge, publish} — 删整个相册（目录 + 缩略图目录）
    // purge=true 时相册里每张图都按 /album/delete 的口径清电脑端原件与上传记录。
    if (req.method === "POST" && req.url.split("?")[0] === "/album/drop"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        if (sc.albumsMode === "profile") return json(res, 400, { error: "profile 站点不支持删除相册" });
        const album = safeAlbumName(j && j.album);
        const purge = !!(j && j.purge);
        if (!album) return json(res, 400, { error: "相册名不合法" });
        const dir = albumDirOf(sc, album);
        if (!dir) return deny(400, "bad album");
        if (!fs.existsSync(dir)) return json(res, 404, { error: "相册不存在" });
        let names = [];
        try { names = fs.readdirSync(dir); } catch {}
        const imgs = names.filter(f => MEDIA_IMG_RE.test(f));
        let purgedCount = 0;
        // v2.3.0 #9：删整相册也要能还原，所以原图逐个挪进回收站，不再整目录 rmSync。
        // 之前这里是 `fs.rmSync(dir, {recursive:true})` —— 图片连同 .txt/_cover.txt 一起没了，
        // 用户点「删除」后没有任何找回入口。现在只对图片调 moveToTrash，其余附属文件照旧删。
        const trashed = [];
        const trashFailed = [];
        if (purge){
          // 与 /album/delete 同一套「同名或同名_数字」匹配，避免误删同前缀的别的图
          const wsRoot = path.dirname(path.resolve(sc.uploadRoot));
          const archDirs = [
            path.join(sc.uploadRoot, "已处理"),
            path.join(wsRoot, "待压缩"),
            path.join(wsRoot, "已压缩")
          ];
          const bases = imgs.map(f => f.replace(/\.[^.]+$/, ""));
          for (const ad of archDirs){
            let list = [];
            try { list = fs.readdirSync(ad); } catch { continue; }
            // 归档目录 origin 与 /album/delete 保持一致，回收站列表才能标出原图来自哪一步
            const origin = ad.endsWith("已处理") ? "processed"
              : ad.endsWith("待压缩") ? "pending"
              : ad.endsWith("已压缩") ? "compressed" : "processed";
            for (const n of list){
              const nb = n.replace(/\.[^.]+$/, "");
              const hit = bases.some(b => nb === b || (nb.startsWith(b) && /^_\d+$/.test(nb.slice(b.length))));
              if (!hit) continue;
              const m = trash.moveToTrash(sc, path.join(ad, n), { album, origin });
              if (m) { trashed.push(m.id); purgedCount++; } else { trashFailed.push(path.basename(ad) + "/" + n); }
            }
          }
        }
        // 缩略图目录：缩略图可再生，不进回收站，但**必须跟相册目录同进退**——
        // 如果上面因为某张图没挪进回收站而保留了相册，这里却把缩略图删了，
        // 用户重试时看到的就是一排空白格子，会以为图已经坏了。
        const td = albumThumbDirOf(sc, album);
        const dropThumbs = () => {
          if (td && fs.existsSync(td)){
            try { fs.rmSync(td, { recursive: true, force: true }); } catch {}
          }
        };
        // 相册目录里的图片先挪进回收站，再清目录。
        //
        // 关键：purge 时**不能**在挪完就无条件 rmSync 整个目录——moveToTrash 失败的图
        // 还躺在目录里，rmSync 会把它们永久删掉，而响应里却报「没进回收站」。
        // 用户看到「3 张没进回收站」会以为还能从哪儿找回来，实际已经被删了。
        // 所以只要有一张失败，就整个目录都不动，让用户能重试。
        let ok = true;
        // 相册里真正挪进回收站的张数。trashed 里还混着归档目录的原图（已处理/待压缩/已压缩），
        // 直接用 trashed.length 当 removed 会多报，所以单独数。
        let albumTrashed = 0;
        if (purge){
          for (const f of imgs){
            const m = trash.moveToTrash(sc, path.join(dir, f), { album, origin: "album" });
            if (m) { trashed.push(m.id); albumTrashed++; }
            else trashFailed.push(album + "/" + f);
          }
          if (trashFailed.length === 0){
            // 图片全挪走了，剩下的 .txt / _cover.txt 是派生数据，跟着目录一起清
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { ok = false }
            dropThumbs();
          }
          // 有失败就保留目录（ok 仍为 true：没删成不等于操作出错，
          // trashFailed 已经把这批文件名报给 App 了）
        } else {
          // 只删网站：目录里的就是网站成品，删掉即可（原图在「已处理」另有一份）
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch { ok = false }
          dropThumbs();
        }
        // 归档归属：purge 时整条记录作废，否则只清掉 result 字段（记录留着，便于从「已处理」找回）
        // 失败保护生效时（有图没挪进回收站）不清记录——否则「记录没了但文件还在」，
        // 用户重试时会看到一批没人认领的孤儿文件。
        const inboxChanged = editInboxTargets(sc, (cur, it) => {
          const pre = album + "/";
          if (!cur.startsWith(pre)) return null;
          if (purge) return trashFailed.length === 0 ? false : null;
          // 不彻底删：记录留着（「已处理」里的原图还能找回），只把相册归属摘掉
          try { delete it.result; } catch {}
          return null;
        });
        const published = ok ? publishIfAsked(sc, !!(j && j.publish)) : false;
        // trashed / trashFailed 与 /album/delete 同名字段，App 端一套解析就能处理两种删除。
        //
        // removed 必须是**相册里真的删掉了**的张数：失败保护生效时图还在原处，
        // 报 imgs.length 会让界面显示「已删除相册（3 张）」而实际上目录还原封不动。
        // 注意不能用 trashed.length —— 里面还混着归档目录的原图。
        const removedCount = purge ? albumTrashed : imgs.length;
        json(res, ok ? 200 : 500, {
          ok, album, removed: removedCount, purged: purgedCount,
          trashed, trashFailed, inboxChanged, published
        });
      });
    }

    // GET /thumb?p=<rel>&site=<key> — serve a thumbnail（P1：需鉴权）
    if (req.method === "GET" && req.url.split("?")[0] === "/thumb"){
      if (!authed){ return deny(401, "unauthorized"); }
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
          pipeline(fs.createReadStream(fp), res).catch(() => { try { res.end(); } catch {} }); return;
        }
      } catch {}
      json(res, 404, { error: "no thumb" });
      return;
    }

    // /assistant/* — 代理到 ai-assistant 远程桥。白名单路由，双向 token。
    // v1.9.5 需求⑦：/chat-export 已删除（打包聊天记录功能下线，聊天记录电脑端有备份）
    const ASSISTANT_ROUTES = new Set(["/health", "/today", "/ask", "/control", "/listen", "/reminders", "/results", "/history", "/wallet", "/wallet/transfer", "/wallet/hongbao", "/wallet/hongbao/action", "/wallet/spend", "/tts", "/tts/status", "/voice", "/llm-config",
      // v2.0.0 #14：记忆库可视化（/facts/<id> 走下面的带参白名单正则）
      "/facts"]);
    // v2.0.0 #14：只有纯数字 id 才放行，避免 /facts/../xxx 这类越界写法混进来
    const FACT_ID_RE = /^\/facts\/\d+$/;
    if (req.url.split("?")[0].startsWith("/assistant")) {
      if (!authed) { return deny(401, "unauthorized"); }
      // P1：规范化路径与拼接用同一串（防 %2F/%2e 编码绕过白名单）
      const norm = normalizePath(req.url.split("?")[0]);
      if (!norm || !norm.startsWith("/assistant")) { return deny(400, "bad path"); }
      const sub = norm === "/assistant" ? "/" : norm.slice("/assistant".length);
      if (!ASSISTANT_ROUTES.has(sub) && !FACT_ID_RE.test(sub)) { return deny(400, "unknown assistant route: " + sub); }
      // query string 要原样透传（/results?since=、/reminders?since= 都是增量拉取的关键参数）
      const qIdx = req.url.indexOf("?");
      const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
      const target = `http://127.0.0.1:${assistantBridgePort}${sub}${qs}`;
      const headers = {
        Authorization: `Bearer ${assistantToken}`,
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

    // /remote/* — 代理到启动器服务遥控桥。白名单路由，双向 token。（P2：REMOTE_ROUTES 接线）
    const REMOTE_ROUTES = new Set(["/health", "/services", "/services/start", "/services/stop", "/services/log", "/services/task"]);
    if (req.url.split("?")[0].startsWith("/remote")) {
      if (!authed) { return deny(401, "unauthorized"); }
      // 规范化路径与拼接用同一串（防编码绕过白名单）
      const norm = normalizePath(req.url.split("?")[0]);
      if (!norm || !norm.startsWith("/remote")) { return deny(400, "bad path"); }
      // /remote/services/:key/(start|stop|log|task) → key 段任意，白名单段校验
      const rm = norm.match(/^\/remote\/services\/[^/]+\/(start|stop|log|task)$/);
      const simple = norm === "/remote/health" || norm === "/remote/services";
      if (!simple && !rm) { return deny(400, "unknown remote route: " + norm); }
      const sub = norm.replace(/^\/remote/, "") || "/";
      const target = `http://127.0.0.1:${remoteBridgePort}${sub}`;
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": req.headers["content-type"] || "application/json",
      };
      const proxyReq = http.request(target, { method: req.method, headers }, (proxyRes) => {
        // P2：透传上游 content-type（/services/log 等返回 text/plain 等非 json）
        const ctype = proxyRes.headers["content-type"] || "application/json; charset=utf-8";
        res.writeHead(proxyRes.statusCode || 502, { "Content-Type": ctype });
        proxyRes.pipe(res);
      });
      proxyReq.on("error", (err) => json(res, 502, { error: `remote bridge unreachable: ${err.message}` }));
      req.pipe(proxyReq);
      return;
    }

    // GET /ledgerimg?f=<文件名> — serve a ledger attachment image (from uploadRoot/ledgerimg/)（P1：需鉴权）
    if (req.method === "GET" && req.url.split("?")[0] === "/ledgerimg"){
      if (!authed){ return deny(401, "unauthorized"); }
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
          pipeline(fs.createReadStream(fp), res).catch(() => { try { res.end(); } catch {} });
          return;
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
        if (hit.thumb){ serveFileRange(req, res, hit.thumb); return; }
        // P1-16：缩略图现为异步生成（execFile + 去重），完成后回图，失败回退原图
        imageThumb(sc, id, hit.file).then(src => {
          serveFileRange(req, res, src || hit.file);
        }).catch(() => serveFileRange(req, res, hit.file));
        return;
      }
      // P1-16：视频首帧异步抽取，失败回 404
      videoThumb(sc, id, hit.file).then(vt => {
        if (!vt){ json(res, 404, { error: "no video frame" }); return; }
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=86400" });
        pipeline(fs.createReadStream(vt), res).catch(() => { try { res.end(); } catch {} });
      }).catch(() => json(res, 404, { error: "no video frame" }));
      return;
    }

    // POST /visit — v2.0.0 #13：站点访客的**每周汇总**上报（js/visit.js 调用）
    // 访客侧本地攒 7 天才发一次，所以这里收到的是一批天粒度数据，不是逐次点击。
    // 免 token：访客的浏览器没有你的 token；但只接受结构化的小体积汇总，且限速。
    if (req.method === "POST" && req.url.split("?")[0] === "/visit"){
      let body = "", tooBig = false;
      req.on("data", c => {
        if (tooBig) return;
        body += c;
        if (body.length > 64 * 1024){ tooBig = true; try { res.writeHead(413); res.end(); } catch {} body = ""; }
      });
      req.on("end", () => {
        if (tooBig) return;
        let j;
        try { j = JSON.parse(body); } catch { return json(res, 400, { error: "bad json" }); }
        const days = j && j.days;
        if (!days || typeof days !== "object") return json(res, 400, { error: "missing days" });
        // 只收形如 2026-12-17 的键、且 hits/pages 是数字
        const clean = {};
        let total = 0;
        for (const [day, v] of Object.entries(days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          const hits = Math.max(0, Math.min(1e6, Number(v && v.hits) || 0));
          if (!hits) continue;
          const pages = {};
          const src = (v && v.pages) || {};
          for (const [p, n] of Object.entries(src)) {
            if (typeof p !== "string" || p.length > 200) continue;
            const c2 = Math.max(0, Math.min(1e6, Number(n) || 0));
            if (c2) pages[p] = c2;
          }
          clean[day] = { hits, pages };
          total += hits;
        }
        if (!total) return json(res, 200, { ok: true, saved: 0 });
        const sc = (j.site && SITES[j.site]) ? SITES[j.site] : SITES[defaultSiteKey];
        try {
          fs.mkdirSync(sc.uploadRoot, { recursive: true });
          fs.appendFileSync(path.join(sc.uploadRoot, "_visits.jsonl"),
            JSON.stringify({ site: sc.key, at: new Date().toISOString(), days: clean }) + "\n", "utf8");
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
          res.end(JSON.stringify({ error: String(e && e.message || e) }));
          return;
        }
        // v2.1.0：跨源站点（GitHub Pages）要读得到这次响应，否则 visit.js 会当失败、数据永远清不掉
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify({ ok: true, saved: total, days: Object.keys(clean).length }));
      });
      return;
    }

    // GET /visit-stats?site=<key>&range=7d|30d|today — v2.0.0 #13：读回访问小报
    if (req.method === "GET" && req.url.split("?")[0] === "/visit-stats"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const u = url();
      const range = (u && u.searchParams.get("range")) || "7d";
      const file = path.join(sc.uploadRoot, "_visits.jsonl");
      const byDay = {};
      const byPage = {};
      let lines = 0;
      try {
        const raw = fs.readFileSync(file, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          lines++;
          let rec;
          try { rec = JSON.parse(line); } catch { continue; }
          if (!rec || !rec.days) continue;
          for (const [day, v] of Object.entries(rec.days)) {
            if (!byDay[day]) byDay[day] = 0;
            byDay[day] += Number(v.hits) || 0;
            const pages = v.pages || {};
            for (const [p, n] of Object.entries(pages)) {
              byPage[p] = (byPage[p] || 0) + (Number(n) || 0);
            }
          }
        }
      } catch { /* 还没有数据 */ }
      // 时间范围过滤
      const pad = (n) => String(n).padStart(2, "0");
      const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const todayStr = dayKey(new Date());
      const daysBack = range === "today" ? 0 : (range === "30d" ? 29 : 6);
      const keep = new Set();
      for (let i = 0; i <= daysBack; i++) {
        const d = new Date(); d.setDate(d.getDate() - i);
        keep.add(dayKey(d));
      }
      const series = Object.keys(byDay).filter(d => keep.has(d)).sort()
        .map(d => ({ day: d, hits: byDay[d] }));
      const totalHits = series.reduce((s, x) => s + x.hits, 0);
      // 上一周期（同长度、紧挨着）用于算涨跌
      let prevHits = 0;
      for (let i = daysBack + 1; i <= daysBack * 2 + 1; i++) {
        const d = new Date(); d.setDate(d.getDate() - i);
        prevHits += byDay[dayKey(d)] || 0;
      }
      const topPages = Object.entries(byPage).sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([p, n]) => ({ path: p, hits: n }));
      const changePct = prevHits > 0 ? Math.round(((totalHits - prevHits) / prevHits) * 100) : null;
      json(res, 200, {
        ok: true, site: sc.key, siteName: sc.name, range, today: todayStr,
        total: totalHits, prev: prevHits, changePct,
        series, topPages, reports: lines, updatedAt: new Date().toISOString()
      });
      return;
    }

    // POST /publish-preview?site=<key> — v2.0.0 #12：发布前本地预览
    // 只读 git，不写文件、不提交：列出「这次发布会带上哪些改动」。
    if (req.method === "POST" && req.url.split("?")[0] === "/publish-preview"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const repo = sc.siteRoot;
      const run = (args) => {
        try {
          return cp.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 15000, windowsHide: true });
        } catch (e) {
          // git 返回非 0 时 stdout 仍可能是有效内容（如 diff --exit-code）
          return (e && typeof e.stdout === "string") ? e.stdout : null;
        }
      };
      const status = run(["status", "--porcelain"]);
      if (status == null) return json(res, 500, { ok: false, error: "读取 git 状态失败（站点目录可能不是仓库）" });
      const files = [];
      let add = 0, mod = 0, del = 0;
      for (const line of status.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const xy = line.slice(0, 2);
        // 重命名行格式 "R  old -> new"，取箭头后面的新名
        let p = line.slice(3).trim();
        const arrow = p.indexOf(" -> ");
        if (arrow >= 0) p = p.slice(arrow + 4);
        p = p.replace(/^"|"$/g, "");
        const untracked = xy === "??";
        const deleted = xy.includes("D");
        if (untracked) add++; else if (deleted) del++; else mod++;
        let size = null;
        try { const st = fs.statSync(path.join(repo, p)); if (st.isFile()) size = st.size; } catch {}
        files.push({ path: p, kind: untracked ? "add" : (deleted ? "del" : "mod"), size });
      }
      const lastCommit = (() => {
        const out = run(["log", "-1", "--format=%h|%ad|%s", "--date=format:%Y-%m-%d %H:%M"]);
        if (!out) return null;
        const [hash, at, ...rest] = out.trim().split("|");
        return { hash, at, subject: rest.join("|") };
      })();
      const branch = (run(["rev-parse", "--abbrev-ref", "HEAD"]) || "").trim() || null;
      json(res, 200, {
        ok: true,
        site: sc.key,
        siteName: sc.name,
        branch,
        total: files.length,
        add, mod, del,
        files: files.slice(0, 100),
        truncated: files.length > 100,
        lastCommit,
        at: new Date().toISOString()
      });
      return;
    }

    // GET /uploaded-index?site=<key> — v2.0.0 #10：已上传文件指纹集合
    // App 选完文件后拿这个集合比对，判为已存在的直接标灰跳过，省流量也省网站空间。
    if (req.method === "GET" && req.url.split("?")[0] === "/uploaded-index"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      // 首次调用可能要先回填索引（IO 密集），用 then 而不是 await：
      // 这个 handler 是普通同步函数，不能出现 await
      ensureFpIndex(sc.uploadRoot).then(idx => {
        // v2.0.0 自检修复：先把「已处理完成」的条目翻成 onSite，再只回 onSite 的指纹。
        // 传了但还没处理/没发布的文件不返回，否则 App 会判重跳过，用户永远补不上。
        const fresh = syncFpOnSite(sc.uploadRoot);
        const onSite = Object.keys(fresh).filter(k => fresh[k] && fresh[k].onSite);
        json(res, 200, { fps: onSite, count: onSite.length, pending: Object.keys(fresh).length - onSite.length, site: sc.key });
      }).catch(e => {
        json(res, 500, { error: String(e && e.message || e) });
      });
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
      if (!authed && !hasMonitorCookie(req)){ return deny(401, "unauthorized"); } // P1：监控数据含上传明细，需鉴权（token 或会话 cookie）
      const allReqs = [];
      for (const sc of Object.values(SITES)) {
        try { allReqs.push(...readReq(sc.uploadRoot)); } catch {}
      }
      const sc0 = SITES[defaultSiteKey];
      json(res, 200, { inflight: [...inflight.values()], recent, requests: allReqs.slice(-8).reverse(), lastOp: sc0 ? readOpReport(sc0.uploadRoot) : null, publish: { running: publishRunning, report: publishReport } });
      return;
    }

    // /process — 一键处理（分类/压缩/归位/配文/构建），后台异步跑 tools/process-uploads.js（P0-4：仅 POST）
    if (req.url.split("?")[0] === "/process"){
      if (req.method !== "POST"){ return deny(405, "method not allowed, use POST"); }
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

    // /polish — 一键润色：把带 #draft 标记的本地草稿交给云端模型改写，后台异步跑 tools/ai-caption.js --polish（P0-4：仅 POST）
    if (req.url.split("?")[0] === "/polish"){
      if (req.method !== "POST"){ return deny(405, "method not allowed, use POST"); }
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

    // GET /monitor — the desktop 监控窗 page（P2：仅本机 + 鉴权；下发会话 cookie 供页面轮询）
    if (req.method === "GET" && req.url.split("?")[0] === "/monitor"){
      if (!isLoopback(req.socket.remoteAddress)){ return deny(403, "monitor is loopback-only"); }
      if (!authed && !hasMonitorCookie(req)){ return deny(401, "unauthorized"); }
      const mh = { "Content-Type": "text/html; charset=utf-8" };
      if (monitorCookieVal) mh["Set-Cookie"] = MONITOR_COOKIE + "=" + monitorCookieVal + "; Path=/; HttpOnly; SameSite=Strict";
      res.writeHead(200, mh);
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
          appendInbox(sc.uploadRoot, { id, file: fname, origName: j.origName || j.name, name: j.name, tag: j.tag || "日常", ts: id, status: "pending", site: sc.key, ...(j.cover ? { cover: true } : {}), ...(normQuality(j.quality) ? { quality: normQuality(j.quality) } : {}) });
          trackDone(id, j.name, j.tag || "日常", buf.length, sc.name);
          // v2.0.0 #10：这条是 legacy 路径（≤12MB），内存里就是全文，直接算指纹
          try { recordFingerprint(sc.uploadRoot, fingerprintOfBuffer(buf), fname, j.origName || j.name); } catch {}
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
      // v2.0.0 #11：App 端选的「目标目录」（如 photos/2026-12/）。
      // 留空表示交给 process-uploads.js 按 tag/关键词自动分类。
      const dir = (u.searchParams.get("dir") || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      // v2.1.0：压缩档位（场景 4），JSON 编码后放在 query 里，白名单校验见 normQuality
      const quality = (() => {
        const raw = u.searchParams.get("quality") || "";
        if (!raw) return null;
        try { return normQuality(JSON.parse(raw)); } catch { return null; }
      })();
      const sc = resolveSite(req);
      const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
      const fname = `${id}_${safeName(name)}`;
      const total = parseInt(req.headers["content-length"] || "0", 10);
      trackStart(id, name, total, sc.name);
      const outPath = path.join(sc.uploadRoot, fname);
      // P1-14：流式落盘（不再整包缓存内存）；超限立即断连并清理半成品
      const ws = fs.createWriteStream(outPath);
      let size = 0, tooBig = false, settled = false;
      // v2.0.0 #10：只留前 1 MB 算指纹（大视频不整读内存）
      let headBuf = Buffer.alloc(0);
      const fail413 = () => {
        tooBig = true;
        try { res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}'); } catch {}
        try { ws.close(); } catch {}
        try { fs.unlinkSync(outPath); } catch {}
        inflight.delete(id);
        try { req.destroy(); } catch {}
      };
      ws.on("error", (e) => {
        if (settled) return; settled = true;
        inflight.delete(id);
        json(res, 500, { error: String(e) });
        try { req.destroy(); } catch {}
      });
      req.on("data", c => {
        if (tooBig) return;
        size += c.length; trackAdd(id, c.length);
        if (size > maxRaw){ fail413(); return; }
        // v2.0.0 #10：顺手留一份「前 1 MB」用于算指纹（大文件不整读内存）
        if (headBuf.length < HEAD_BYTES) {
          const need = HEAD_BYTES - headBuf.length;
          headBuf = Buffer.concat([headBuf, c.length > need ? c.subarray(0, need) : c]);
        }
        ws.write(c);
      });
      req.on("end", () => {
        if (tooBig || settled) return;
        settled = true;
        ws.end(() => {
          try {
            appendInbox(sc.uploadRoot, { id, file: fname, origName, name, tag, ts: id, status: "pending", site: sc.key, ...(dir ? { dir } : {}), ...(cover ? { cover: true } : {}), ...(quality ? { quality } : {}) });
            trackDone(id, name, tag, size, sc.name);
            // v2.0.0 #10：记下这次上传的指纹，下次同一个文件就能被拦下
            try { recordFingerprint(sc.uploadRoot, fingerprintOfBuffer(headBuf, size), fname, origName || name); } catch {}
            json(res, 200, { ok: true, id });
          } catch (e){
            inflight.delete(id);
            json(res, 500, { error: String(e) });
          }
        });
      });
      req.on("error", () => {
        if (tooBig || settled) return; settled = true;
        try { ws.close(); } catch {}
        inflight.delete(id);
      });
      return;
    }

    // ===================== v2.1.0 分片断点续传（场景 2） =====================
    // 协议：start → (chunk | status)* → 满 length 自动收尾
    //
    // 为什么单独做一套而不是给 /upload_raw 加 Range：raw 是「一次请求传完整个文件」，
    // 断在半路就只能整个重来。这里把文件切成固定大小的片，每片单独一个请求、
    // 服务端按 offset 追加落盘，于是断网/切后台/杀掉 App 之后都能从 lastOffset 接着传。
    // 片大小由客户端定（它自己按网络状况调），服务端只校验 offset 连续性。
    const CHUNK_DIR = ".chunks";       // 相对 uploadRoot，放半成品
    const CHUNK_MAX_AGE = 7 * 24 * 3600 * 1000;

    function chunkDir(sc){ return path.join(sc.uploadRoot, CHUNK_DIR); }
    // 会话 id 只接受我们自己生成的形态，防 ../ 穿越
    function chunkPaths(sc, sid){
      const dir = chunkDir(sc);
      const part = path.join(dir, sid + ".part");
      const meta = path.join(dir, sid + ".json");
      const safe = /^[0-9]{8,20}_[0-9a-f]{6}$/.test(sid || "");
      return safe ? { part, meta } : null;
    }
    function readChunkMeta(sc, sid){
      const p = chunkPaths(sc, sid);
      if (!p) return null;
      try { return JSON.parse(fs.readFileSync(p.meta, "utf8")); } catch { return null; }
    }
    function writeChunkMeta(sc, sid, m){
      const p = chunkPaths(sc, sid);
      if (!p) return false;
      fs.writeFileSync(p.meta, JSON.stringify(m), "utf8");
      return true;
    }
    // 顺手清掉放了一周还没传完的残片（App 那边早就放弃了）
    function gcChunks(sc){
      const dir = chunkDir(sc);
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return; }
      const now = Date.now();
      for (const n of names){
        if (!/\.json$/.test(n)) continue;
        const fp = path.join(dir, n);
        try {
          const m = JSON.parse(fs.readFileSync(fp, "utf8"));
          if (now - (m.updatedAt || 0) > CHUNK_MAX_AGE){
            const base = n.replace(/\.json$/, "");
            try { fs.unlinkSync(path.join(dir, base + ".part")); } catch {}
            try { fs.unlinkSync(fp); } catch {}
          }
        } catch { try { fs.unlinkSync(fp); } catch {} }
      }
    }

    // POST /upload_chunk/start {site, name, origName, tag, dir, cover, size}
    if (req.method === "POST" && req.url.split("?")[0] === "/upload_chunk/start"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, (j) => {
        const name = String((j && j.name) || "").trim();
        const size = Number((j && j.size) || 0);
        if (!name) return json(res, 400, { error: "missing name" });
        if (!Number.isFinite(size) || size <= 0) return json(res, 400, { error: "missing size" });
        if (size > maxRaw) return json(res, 413, { error: "too large" });
        gcChunks(sc);
        // v2.2.0 场景 2：允许客户端带着上次的 sid 回来续传。
        //
        // 为什么必须由客户端带 sid：以前每次重试都 start 一个新会话，服务端刚收下的
        // 字节就白存了（新 sid 的 .part 是空的），「断点续传」名存实亡。现在如果
        // 这个 sid 的会话还在、而且文件名与总大小都对得上，就直接沿用它的 .part。
        const wantSid = String((j && j.sid) || "").trim();
        if (wantSid){
          const old = readChunkMeta(sc, wantSid);
          const op = chunkPaths(sc, wantSid);
          if (old && op && old.size === size && old.name === safeName(name)){
            let have = 0;
            try { have = fs.statSync(op.part).size; } catch { have = 0; }
            if (have > 0 && have <= size){
              old.updatedAt = Date.now();
              writeChunkMeta(sc, wantSid, old);
              return json(res, 200, { ok: true, sid: wantSid, received: have, size, resumed: true });
            }
          }
        }
        const sid = tsId() + "_" + crypto.randomBytes(3).toString("hex");
        const p = chunkPaths(sc, sid);
        if (!p) return json(res, 500, { error: "bad sid" });
        fs.mkdirSync(chunkDir(sc), { recursive: true });
        fs.writeFileSync(p.part, Buffer.alloc(0));
        const meta = {
          sid,
          site: sc.key,
          name: safeName(name),
          origName: String((j && j.origName) || name).slice(0, 200),
          tag: String((j && j.tag) || "日常").slice(0, 40),
          dir: String((j && j.dir) || "").replace(/\\/g, "/").replace(/^\/+/, "").slice(0, 200),
          cover: !!(j && j.cover),
          // v2.1.0 场景 4：压缩档位跟着分片会话一起存，收满转正时写进 inbox
          quality: normQuality(j && j.quality),
          size,
          received: 0,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        writeChunkMeta(sc, sid, meta);
        json(res, 200, { ok: true, sid, received: 0, size });
      });
    }

    // GET /upload_chunk/status?sid=&site= — 续传前问「你已经收了多少」
    if (req.method === "GET" && req.url.split("?")[0] === "/upload_chunk/status"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const sid = String(u.searchParams.get("sid") || "");
      const sc = resolveSite(req);
      const m = readChunkMeta(sc, sid);
      if (!m) return json(res, 404, { error: "no such session" });
      // 以磁盘实际大小为准：元数据可能因为进程被杀而没写进去
      let real = 0;
      const p = chunkPaths(sc, sid);
      try { real = fs.statSync(p.part).size; } catch {}
      json(res, 200, { ok: true, sid, received: real, size: m.size, name: m.name });
      return;
    }

    // POST /upload_chunk/append?sid=&offset=<已收字节> — 追加一片（body 是裸字节）
    if (req.method === "POST" && req.url.split("?")[0] === "/upload_chunk/append"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const sid = String(u.searchParams.get("sid") || "");
      const sc = resolveSite(req);
      const m = readChunkMeta(sc, sid);
      const p = chunkPaths(sc, sid);
      if (!m || !p) return json(res, 404, { error: "no such session" });
      let real = 0;
      try { real = fs.statSync(p.part).size; } catch {}
      const offset = parseInt(u.searchParams.get("offset") || "-1", 10);
      // offset 必须等于服务端已有长度：客户端重传同一片就靠这个幂等（已收够就回 ok）
      if (offset >= 0 && offset !== real){
        return json(res, 409, { error: "offset mismatch", received: real });
      }
      const ws = fs.createWriteStream(p.part, { flags: "a" });
      let got = 0, aborted = false;
      const bail = (code, msg) => {
        if (aborted) return; aborted = true;
        try { ws.close(); } catch {}
        // v2.2.0 修：以前这里先 req.destroy() 再 json()，socket 已经被关掉，
        // 响应写不出去，客户端只看到「连接断开」，不知道是超出声明大小。
        // 现在只把剩下的请求体排空，响应照常发。
        try { req.resume(); } catch {}
        try { json(res, code, msg); } catch {}
      };
      req.on("data", c => {
        if (aborted) return;
        got += c.length;
        if (real + got > m.size){ bail(413, { error: "beyond declared size" }); return; }
        ws.write(c);
      });
      req.on("end", () => {
        if (aborted) return; aborted = true;
        ws.end(() => {
          const nowSize = real + got;
          m.received = nowSize;
          m.updatedAt = Date.now();
          writeChunkMeta(sc, sid, m);
          // 收满了就当场转正：落进 uploadRoot + 写 inbox，跟 /upload_raw 完全同一条链路
          if (nowSize >= m.size){
            const id = tsId() + "_" + crypto.randomBytes(3).toString("hex");
            const fname = id + "_" + m.name;
            const outPath = path.join(sc.uploadRoot, fname);
            try {
              fs.renameSync(p.part, outPath);
              appendInbox(sc.uploadRoot, {
                id, file: fname, origName: m.origName || m.name, name: m.name,
                tag: m.tag, ts: id, status: "pending", site: sc.key,
                ...(m.dir ? { dir: m.dir } : {}), ...(m.cover ? { cover: true } : {}),
                ...(m.quality ? { quality: m.quality } : {})
              });
              trackDone(id, m.name, m.tag, nowSize, sc.name);
              try {
                const head = fs.openSync(outPath, "r");
                const buf = Buffer.alloc(Math.min(HEAD_BYTES, nowSize));
                fs.readSync(head, buf, 0, buf.length, 0);
                fs.closeSync(head);
                recordFingerprint(sc.uploadRoot, fingerprintOfBuffer(buf, nowSize), fname, m.origName || m.name);
              } catch {}
              try { fs.unlinkSync(p.meta); } catch {}
              return json(res, 200, { ok: true, sid, received: nowSize, size: m.size, done: true, id });
            } catch (e) {
              return json(res, 500, { error: String(e && e.message || e) });
            }
          }
          json(res, 200, { ok: true, sid, received: nowSize, size: m.size, done: false });
        });
      });
      req.on("error", () => { if (!aborted){ aborted = true; try { ws.close(); } catch {} } });
      return;
    }

    // DELETE /upload_chunk?sid=&site= — 放弃这次续传
    if (req.method === "DELETE" && req.url.split("?")[0] === "/upload_chunk"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const sid = String(u.searchParams.get("sid") || "");
      const sc = resolveSite(req);
      const p = chunkPaths(sc, sid);
      if (!p) return json(res, 400, { error: "bad sid" });
      try { fs.unlinkSync(p.part); } catch {}
      try { fs.unlinkSync(p.meta); } catch {}
      json(res, 200, { ok: true });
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
      // P1-12：删除前 realpath 前缀校验（inbox 里的 file 字段必须是 uploadRoot 内文件）
      try {
        const realBase = fs.realpathSync(sc.uploadRoot);
        const realFp = fs.realpathSync(path.join(sc.uploadRoot, r.arr[idx].file));
        if (realFp !== realBase && !realFp.startsWith(realBase + path.sep)){ return deny(400, "bad path"); }
        fs.unlinkSync(realFp);
      } catch {}
      r.arr.splice(idx, 1);
      writeInbox(sc.uploadRoot, r.arr);
      const ri = recent.findIndex(x => x.id === id); if (ri >= 0) recent.splice(ri, 1);
      inflight.delete(id);
      json(res, 200, { ok: true });
      return;
    }

    // ================= v2.3.0 场景 #9：回收站 =================
    // 删除不再「真删」，原图先挪进 <uploadRoot>/.trash/，30 天后由 listTrash 顺手清掉。
    // 还原要按 meta.origin 放回**原来那个目录**，不能一律丢回相册——
    // 一张「已压缩」的中间产物被还原到相册里，会变成站点上一个多余的图。
    const restoreDirOf = (sc, meta) => {
      const wsRoot = path.dirname(path.resolve(sc.uploadRoot));
      switch (meta.origin){
        case "processed": return path.join(sc.uploadRoot, "已处理");
        case "pending":   return path.join(wsRoot, "待压缩");
        case "compressed":return path.join(wsRoot, "已压缩");
        default:
          if (!meta.album) return null;
          return path.join(sc.siteRoot, sc.albumsDir, meta.album);
      }
    };

    if (req.method === "GET" && req.url.split("?")[0] === "/trash"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const items = trash.listTrash(sc).map(m => ({
        id: m.id, name: m.name, album: m.album, origin: m.origin,
        deletedAt: m.deletedAt, expireAt: m.expireAt, size: m.size
      }));
      return json(res, 200, { ok: true, items, retentionDays: Math.round(trash.RETENTION_MS / 86400000) });
    }

    // GET /trash/thumb?id=xxx — 回收站条目的原图（v2.3.0 #9）
    //
    // 为什么需要单独一条：App 的回收站列表要显示缩略图，但 /thumb?p= 只从
    // sc.thumbsDir 取，而回收站里的文件在 <uploadRoot>/.trash/<id>/ 下，
    // 两边目录不同、id 体系也不同（回收站 id 是随机 hex，不是 inbox id）。
    // 直接把原图发回去而不现生成 webp：回收站条目数量有限（30 天窗口），
    // 生成缩略图要读整张原图 + 编码，比直发更慢，而且这些文件本来就要被删。
    if (req.method === "GET" && req.url.split("?")[0] === "/trash/thumb"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const id = String(u.searchParams.get("id") || "").trim();
      if (!id){ return json(res, 400, { error: "missing id" }); }
      const sc = resolveSite(req);
      const fp = trash.fileOf(sc, id);
      if (!fp){ return json(res, 404, { error: "not found" }); }
      const ext = path.extname(fp).toLowerCase();
      const type = ext === ".png" ? "image/png"
        : ext === ".webp" ? "image/webp"
        : ext === ".gif" ? "image/gif"
        : ext === ".heic" || ext === ".heif" ? "image/heic"
        : "image/jpeg";
      let size = 0;
      try { size = fs.statSync(fp).size; } catch {}
      const h = { "Content-Type": type, "Cache-Control": "private, max-age=300" };
      if (size > 0) h["Content-Length"] = String(size);
      res.writeHead(200, h);
      pipeline(fs.createReadStream(fp), res).catch(() => { try { res.end(); } catch {} });
      return;
    }

    // POST /trash/restore {ids:[...]} — 还原全部或指定几条
    if (req.method === "POST" && req.url.split("?")[0] === "/trash/restore"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const ids = Array.isArray(j && j.ids) ? j.ids.map(String) : [];
        if (!ids.length) return json(res, 400, { error: "missing ids" });
        const done = [], skipped = [];
        // v2.3.1 M1：还原要把上传历史补回去。
        // 先读一次 inbox（删的时候每条都读写一次太浪费，这里同理批量处理）。
        let inbox = null;
        try {
          const r = readInbox(sc.uploadRoot);
          if (r.ok) inbox = r.arr;
        } catch {}
        let historyRestored = 0;
        for (const id of ids){
          // 先读 meta 才知道该放回哪个目录（origin 决定落点，见 restoreDirOf）
          const meta = trash.metaOf(sc, id);
          if (!meta) { skipped.push(id); continue; }
          const target = restoreDirOf(sc, meta);
          const dest = target ? trash.restoreFromTrash(sc, id, target) : false;
          if (!dest) { skipped.push(id); continue; }
          done.push(id);
          // v2.3.1 M1：把删除时存下来的那条 inbox 记录补回去。
          // 不补的后果（t15 必修项）：还原的图在上传历史里查不到「已上传网站」，
          // 但 _fingerprints.json 里仍是 onSite=true → 用户重传同一张会被判「已传过」跳过，
          // 于是这张图既不在历史里、也传不上去，只有清指纹索引才能自救。
          //
          // 必须用 dest（还原后的真实路径）重写 file 字段：freeName 撞名时会改成
          // xxx_restored.jpg，照抄快照里的旧 file 会指向一个不存在的文件。
          const snap = meta.inboxRecord;
          if (inbox && snap && snap.status === "processed"){
            const rel = path.relative(path.resolve(sc.uploadRoot), dest).split(path.sep).join("/");
            if (rel && !rel.startsWith("..")){
              // 同一 id 已在 inbox 里（理论上不会，还原后 id 被复用除外）就先剔除，避免重复
              const clean = inbox.filter(it => !it || String(it.id) !== String(snap.id));
              clean.push({ ...snap, file: rel });
              inbox = clean;
              historyRestored++;
            }
          }
        }
        if (inbox && historyRestored > 0){
          try { writeInbox(sc.uploadRoot, inbox); } catch {}
        }
        json(res, 200, { ok: true, restored: done.length, skipped: skipped.length,
                         historyRestored, done, skippedIds: skipped });
      });
    }

    // POST /trash/purge {ids:[...]} — 彻底删除指定几条
    if (req.method === "POST" && req.url.split("?")[0] === "/trash/purge"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const ids = Array.isArray(j && j.ids) ? j.ids.map(String) : [];
        if (!ids.length) return json(res, 400, { error: "missing ids" });
        let n = 0;
        for (const id of ids) if (trash.purgeOne(sc, id)) n++;
        json(res, 200, { ok: true, purged: n, failed: ids.length - n });
      });
    }

    // POST /trash/empty — 清空回收站
    if (req.method === "POST" && req.url.split("?")[0] === "/trash/empty"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const n = trash.purgeAll(sc);
      return json(res, 200, { ok: true, purged: n });
    }

    // ================= v2.3.0 场景 #17：随手待办 =================
    if (req.method === "GET" && req.url.split("?")[0] === "/todo"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, { ok: true, items: daily.readTodos(sc) });
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/todo"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        // v2.4.6：把客户端带的 id / createdAt / done 一起传下去（离线同步要保住 id）
        const it = daily.addTodo(sc, j && j.text, j && j.due, {
          id: j && j.id,
          createdAt: j && j.createdAt,
          done: j && j.done,
          doneAt: j && j.doneAt
        });
        if (!it) return json(res, 400, { error: "missing text" });
        json(res, 200, { ok: true, item: it });
      });
    }

    // POST /todo/clear-done — 清掉已完成（必须排在 /todo/:id 之前，否则 "clear-done" 会被当成 id）
    if (req.method === "POST" && req.url.split("?")[0] === "/todo/clear-done"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, { ok: true, cleared: daily.clearDoneTodos(sc) });
    }

    {
      const u0 = req.url.split("?")[0];
      const todoId = u0.startsWith("/todo/") ? decodeURIComponent(u0.slice("/todo/".length)) : null;
      if (todoId && req.method === "PATCH"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        return readBody(req, res, async (j) => {
          const it = daily.updateTodo(sc, todoId, j || {});
          if (!it) return json(res, 404, { error: "not found" });
          json(res, 200, { ok: true, item: it });
        });
      }
      if (todoId && req.method === "DELETE"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        const ok = daily.deleteTodo(sc, todoId);
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not found" });
      }
    }

    // ================= v2.3.0 场景 #18：常用信息速查卡 =================
    if (req.method === "GET" && req.url.split("?")[0] === "/kit"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, { ok: true, items: daily.readKit(sc) });
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/kit"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const it = daily.addKit(sc, j && j.title, j && j.kind, j && j.fields, {
          id: j && j.id,
          createdAt: j && j.createdAt
        });
        if (!it) return json(res, 400, { error: "missing title" });
        json(res, 200, { ok: true, item: it });
      });
    }

    {
      const u0 = req.url.split("?")[0];
      const kitId = u0.startsWith("/kit/") ? decodeURIComponent(u0.slice("/kit/".length)) : null;
      if (kitId && req.method === "PATCH"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        return readBody(req, res, async (j) => {
          const it = daily.updateKit(sc, kitId, j || {});
          if (!it) return json(res, 404, { error: "not found" });
          json(res, 200, { ok: true, item: it });
        });
      }
      if (kitId && req.method === "DELETE"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        const ok = daily.deleteKit(sc, kitId);
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not found" });
      }
    }

    // ================= v2.6.0 场景 ①：订阅 / 会员管家 =================
    if (req.method === "GET" && req.url.split("?")[0] === "/subs"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, { ok: true, items: subsStore.readSubs(sc) });
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/subs"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const it = subsStore.addSub(sc, j && j.name, j && j.amount, j && j.cycle, j && j.nextDate, {
          id: j && j.id,
          createdAt: j && j.createdAt,
          active: j && j.active
        });
        if (!it) return json(res, 400, { error: "missing name or amount" });
        json(res, 200, { ok: true, item: it });
      });
    }

    {
      const u0 = req.url.split("?")[0];
      const subId = u0.startsWith("/subs/") ? decodeURIComponent(u0.slice("/subs/".length)) : null;
      if (subId && req.method === "PATCH"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        return readBody(req, res, async (j) => {
          const it = subsStore.updateSub(sc, subId, j || {});
          if (!it) return json(res, 404, { error: "not found" });
          json(res, 200, { ok: true, item: it });
        });
      }
      if (subId && req.method === "DELETE"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        const ok = subsStore.deleteSub(sc, subId);
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not found" });
      }
    }

    // ================= v2.6.0 场景 ②：储蓄目标 =================
    if (req.method === "GET" && req.url.split("?")[0] === "/goals"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, { ok: true, items: goalsStore.readGoals(sc), log: goalsStore.readLog(sc) });
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/goals"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const it = goalsStore.addGoal(sc, j && j.name, j && j.target, {
          id: j && j.id,
          saved: j && j.saved,
          icon: j && j.icon,
          prio: j && j.prio,
          createdAt: j && j.createdAt
        });
        if (!it) return json(res, 400, { error: "missing name or target" });
        json(res, 200, { ok: true, item: it });
      });
    }

    {
      const u0 = req.url.split("?")[0];
      const goalId = u0.startsWith("/goals/") ? decodeURIComponent(u0.slice("/goals/".length)) : null;
      if (goalId && req.method === "PATCH"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        return readBody(req, res, async (j) => {
          const it = goalsStore.updateGoal(sc, goalId, j || {});
          if (!it) return json(res, 404, { error: "not found" });
          json(res, 200, { ok: true, item: it });
        });
      }
      if (goalId && req.method === "DELETE"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        const ok = goalsStore.deleteGoal(sc, goalId);
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not found" });
      }
    }

    // POST /goals/:id/deposit — 存入（加钱 + 记一条流水）
    {
      const u0 = req.url.split("?")[0];
      const m = u0.match(/^\/goals\/([^/]+)\/deposit$/);
      if (m && req.method === "POST"){
        if (!authed){ return deny(401, "unauthorized"); }
        const sc = resolveSite(req);
        return readBody(req, res, async (j) => {
          const r = goalsStore.depositGoal(sc, decodeURIComponent(m[1]), j && j.amount, j && j.note);
          if (!r) return json(res, 400, { error: "goal not found or bad amount" });
          json(res, 200, { ok: true, goal: r.goal, logItem: r.logItem });
        });
      }
    }

    // ================= v2.6.0 场景 ⑤：电脑 ↔ 手机互传 =================
    if (req.method === "GET" && req.url.split("?")[0] === "/transfer"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return json(res, 200, {
        ok: true,
        inbox: transferStore.listInbox(sc),
        outbox: transferStore.listOutbox(sc)
      });
    }

    // v2.6.0 场景 ⑤：POST /transfer/send?name=xxx — 手机把文件本体传给电脑
    // 二进制 body 流式写入 transfer/outbox/，再登记到 _meta.json
    if (req.method === "POST" && req.url.split("?")[0] === "/transfer/send"){
      if (!authed){ return deny(401, "unauthorized"); }
      const u = url(); if (!u) return deny(400, "bad uri");
      const name = (u.searchParams.get("name") || "").trim();
      if (!name){ return deny(400, "missing name"); }
      const sc = resolveSite(req);
      const target = transferStore.outboxDir(sc);
      fs.mkdirSync(target, { recursive: true });
      const safe = transferStore.safeName(name);
      const outPath = path.join(target, safe);
      const ws = fs.createWriteStream(outPath);
      let size = 0, settled = false, tooBig = false;
      ws.on("error", (e) => {
        if (settled) return; settled = true;
        json(res, 500, { error: String(e) });
        try { req.destroy(); } catch {}
      });
      req.on("data", c => {
        if (tooBig) return;
        size += c.length;
        if (size > maxRaw) {
          tooBig = true;
          try { ws.close(); } catch {}
          try { fs.unlinkSync(outPath); } catch {}
          try { res.writeHead(413, { "Content-Type": "application/json" }); res.end('{"error":"too large"}'); } catch {}
          try { req.destroy(); } catch {}
          return;
        }
        ws.write(c);
      });
      req.on("end", () => {
        if (tooBig || settled) return;
        settled = true;
        ws.end(() => {
          try {
            const it = transferStore.addFile(sc, "outbox", safe, size, { from: "手机", to: "电脑" });
            json(res, 200, { ok: true, item: it });
          } catch (e) {
            json(res, 500, { error: String(e) });
          }
        });
      });
      req.on("error", () => {
        if (tooBig || settled) return; settled = true;
        try { ws.close(); } catch {}
      });
      return;
    }

    // POST /transfer — 登记一条文件（文件本体走 /upload 或直接写盘）
    if (req.method === "POST" && req.url.split("?")[0] === "/transfer"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const it = transferStore.addFile(sc, j && j.dir, j && j.name, j && j.size, {
          id: j && j.id, from: j && j.from, to: j && j.to
        });
        if (!it) return json(res, 400, { error: "missing name" });
        json(res, 200, { ok: true, item: it });
      });
    }

    // GET /transfer/file?dir=inbox|outbox&id=xxx — 取文件本体
    if (req.method === "GET" && req.url.split("?")[0] === "/transfer/file"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const q = url();
      const fp = transferStore.filePath(sc, (q && q.searchParams.get("dir")) || "inbox", (q && q.searchParams.get("id")) || "");
      if (!fp) return deny(404, "not found");
      return serveFileRange(req, res, fp);
    }

    // POST /transfer/recv — 标记已接收
    if (req.method === "POST" && req.url.split("?")[0] === "/transfer/recv"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      return readBody(req, res, async (j) => {
        const it = transferStore.markReceived(sc, j && j.id);
        if (!it) return json(res, 404, { error: "not found" });
        json(res, 200, { ok: true, item: it });
      });
    }

    // DELETE /transfer?dir=inbox|outbox&id=xxx
    if (req.method === "DELETE" && req.url.split("?")[0] === "/transfer"){
      if (!authed){ return deny(401, "unauthorized"); }
      const sc = resolveSite(req);
      const q = url();
      const fp = transferStore.removeFile(sc, (q && q.searchParams.get("dir")) || "inbox", (q && q.searchParams.get("id")) || "");
      if (!fp) return json(res, 404, { error: "not found" });
      json(res, 200, { ok: true });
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
      // v1.9.2（BUG-7）：安装包与版本清单必须**免鉴权**——这是老版本 App 唯一的自升级通道。
      // c8e862d 安全批给整个 /download/* 加了 authed，却漏了这一点：v1.9.1 轮换 token 后，
      // 手机上的 v1.8.0 拿着旧 token 拉 app-version.json 得 401 → 检查更新静默失败、
      // 永远收不到新版本提示，等于把自己锁死在旧版。故改为按**已解析的真实路径**放行
      // 这两个固定文件，其余下载路径仍需 authed（真实路径比对天然免疫 ../ 与编码绕过）。
      const pubDl = PUBLIC_DOWNLOAD.has(path.relative(dlDir, fp).split(path.sep).join("/"));
      if (!pubDl && !authed){ return deny(401, "unauthorized"); }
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
        pipeline(fs.createReadStream(fp), res).catch(() => { try { res.end(); } catch {} });
        return;
      }
      json(res, 404, { error: "not found" });
      return;
    }

    return deny(405, "method not allowed");
    } catch (e) {
      console.error("[bridge] handler error:", e && e.stack || e);
      try { req.resume(); } catch {}
      json(res, 500, { error: "internal error" });
    }
  });
  // P1 稳定性：兜底进程级异常，代理 502 / 畸形请求都不许杀进程
  if (!process.__bridgeCrashGuards){
    process.__bridgeCrashGuards = true;
    process.on("uncaughtException", (e) => { console.error("[bridge] uncaught:", e && e.stack || e); });
    process.on("unhandledRejection", (r) => { console.error("[bridge] unhandled rejection:", r && r.stack || r); });
  }
  srv.listen(bindPort);
  return srv;
}

/**
 * v2.1.0：把本机内网地址写进各站点的 js/bridge-local.js（该文件已 gitignore，永不进仓库）。
 *
 * 为什么不在 index.html 里写死：两个站点都部署在公开的 GitHub Pages 仓库，
 * 地址一旦写进 index.html 就会连内网拓扑一起公开。改成「本地文件 + 运行时生成」后，
 * 只有在本机/局域网打开网站时才带上这个地址；公网访客那边这个文件 404，
 * visit.js 拿不到 window.__MU_BRIDGE__ 就一个请求都不发。
 *
 * 由桥接在 listen 后调用，顺带解决 DHCP 换 IP 的问题（每次启动重新写一遍）。
 */
function writeBridgeLocal(sites, port){
  // 挑一个像样的内网地址：跳过回环、APIPA(169.254)、以及 Docker/WSL 之类的虚拟网卡
  const cands = [];
  for (const [name, list] of Object.entries(os.networkInterfaces() || {})){
    if (/^(vEthernet|Loopback|VirtualBox|VMware|Hyper-V|蓝牙|Bluetooth)/i.test(name)) continue;
    for (const a of list || []){
      if (a.family !== "IPv4" && a.family !== 4) continue;
      if (a.internal || !a.address) continue;
      if (/^127\./.test(a.address) || /^169\.254\./.test(a.address)) continue;
      cands.push(a.address);
    }
  }
  if (!cands.length) return null;
  // Tailscale（100.64.0.0/10）也能用，但局域网直连更快，排在后面
  const lan = cands.find(ip => !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) || cands[0];
  const origin = "http://" + lan + ":" + port;
  const body =
    "/* 自动生成，勿手改，也不要提交进仓库 —— 桥接每次启动会按当前内网 IP 重写本文件 */\n" +
    "window.__MU_BRIDGE__ = " + JSON.stringify(origin) + ";\n";
  let wrote = 0;
  for (const sc of Object.values(sites || {})){
    if (!sc || !sc.siteRoot) continue;
    const dir = path.join(sc.siteRoot, "js");
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "bridge-local.js"), body, "utf8");
      wrote++;
    } catch (e) {
      console.warn("[bridge] 写 bridge-local.js 失败 " + dir + ": " + (e && e.message));
    }
  }
  return wrote ? origin : null;
}

module.exports = { startServer, writeBridgeLocal };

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
    // v2.1.0：把当前内网地址写给两个站点（本地文件，已 gitignore），供 visit.js 回传访问小报
    const origin = writeBridgeLocal(SITES, a.port);
    if (origin) console.log("site visit reporter: " + origin + " (js/bridge-local.js)");
    console.log("monitor window: http://127.0.0.1:" + a.port + "/monitor");
    if (cfg.openMonitor !== false){
      try { cp.exec('cmd /c start "" "http://127.0.0.1:' + a.port + '/monitor"'); } catch {}
    }
  });
}
