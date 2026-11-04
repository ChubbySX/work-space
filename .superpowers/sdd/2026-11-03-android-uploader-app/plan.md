# Android 原生上传器 App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (native execution chosen by human partner). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把手机上传器从「浏览器访问 Tailscale 链接」升级为真正的原生 Android App（Kotlin 重写），安装后从桌面图标像普通 App 一样打开使用，全功能保留。

**Architecture:** 纯 Kotlin 客户端 App（传统 View + XML 布局 + Material3 深色主题），只调用现有 bridge.js 的 HTTP JSON 接口，后端零改动。App 与桥接通过 HTTP（Tailscale/局域网 IP + 8390）通信，token 鉴权由用户手动填入并本地持久化（SharedPreferences）。OkHttp 负责网络与二进制上传进度，Coil 加载相册封面缩略图。

**Tech Stack:** Kotlin、Android SDK（platform 34 / build-tools 34）、Gradle 8.x + AGP 8.x、Material3（Material Components for Android）、OkHttp、Coroutines、SharedPreferences、ActivityResultContracts（相册多选/拍照/录视频）。JDK 17 构建。debug 签名。

**Spec:** 用户确认的需求清单（grill_confirm final_requirements）——手机上传器原生 App：选图/拍照/录视频、批量命名、相册选择与新建、设封面、推新至线上、上传进度与重试、历史、发布/润色/指令、站点选择；复用 /sites /albums /thumb /upload_raw /history /request /polish /polish-status /auto-process /publish-status /status /monitor-data；后端零改动；debug 签名 APK 放桥接静态目录供手机浏览器下载安装。

## Global Constraints

- 后端零改动：不碰 bridge.js / process-uploads.js / ai-caption.js。App 只是新客户端。
- App 内不内置密钥；URL+token 用户自填，存 SharedPreferences。
- HTTP 明文（与现状一致），不做加密传输；debug 签名；不上架。
- 工程目录 `D:\DS harnessw\work station\mobile-uploader-app\`，不进 GitHub 仓库。
- 工具链下载优先阿里云/清华/腾讯镜像；被墙/断连→换镜像→仍不可行即停并报告，不硬扛。
- 每阶段以可运行证据验收（gradle 构建成功、APK 生成、装机功能可用）。

## Review Focus

- 手机断网/桥接未开时的行为：所有网络操作失败要有 toast/状态提示，不崩溃（OkHttp 异常捕获 + 超时）。
- 上传超时与重试：OkHttp read/write 超时设长（上传大视频），失败显示重试按钮。
- 相册/站点列表为空或加载失败：显示空态文案，不白屏。
- 「推新至线上」未勾选时上传完也要自动触发本地处理（/auto-process publish=0），与网页版行为一致。
- 图片/视频文件大小与 MIME：只接受 image/*、video/*，超出安全命名处理（保留扩展名）。

---

### Task 1: Android 构建工具链安装（JDK 17 + Android SDK + Gradle）

**Files:**
- Create: `D:\DS harnessw\work station\toolchain\` （工具链根，不进仓库）
- 环境变量写入用户级：JAVA_HOME、ANDROID_HOME、PATH 追加

**Interfaces:**
- Consumes: 无（从零装）
- Produces: `java -version` 可用、`sdkmanager` 可用、`ANDROID_HOME` 指向含 platforms;android-34 与 build-tools;34.0.0 的 SDK

- [ ] **Step 1: 下载并解压 JDK 17（Temurin，阿里云/清华镜像优先，失败换 github releases）**
  目标：`toolchain\jdk17\bin\java.exe` 存在且 `java -version` 输出 17.x。
- [ ] **Step 2: 下载 Android commandline-tools 并解压到 `toolchain\sdk\cmdline-tools\latest`**
  源：dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip（失败换腾讯/华为镜像）。
- [ ] **Step 3: 用 sdkmanager 安装 platform-tools、platforms;android-34、build-tools;34.0.0**
  命令：`sdkmanager "platform-tools" "platforms;android-34" "build-tools;34.0.0"`，自动接受许可（yes |）。
- [ ] **Step 4: 设置用户级环境变量 JAVA_HOME / ANDROID_HOME / PATH**
  用 setx（JAVA_HOME、ANDROID_HOME、PATH 追加 jdk17\bin、sdk\platform-tools、sdk\cmdline-tools\latest\bin）。
- [ ] **Step 5: 验证工具链**
  Run: `java -version`、`adb version`、`sdkmanager --list_installed`
  Expected: JDK 17.x、adb 1.0.4x、已装 platform 34 + build-tools 34。

### Task 2: Android 工程骨架 + Gradle wrapper + 首个 Hello APK

**Files:**
- Create: `D:\DS harnessw\work station\mobile-uploader-app\` 全工程（settings.gradle.kts、build.gradle.kts、gradle.properties、app/ 模块、AndroidManifest.xml、MainActivity、res/ 最小资源、gradle wrapper）
- Create: `mobile-uploader-app\build-apk.bat`（一键构建脚本）

**Interfaces:**
- Consumes: Task 1 工具链
- Produces: 可构建的空 App（包名 com.chubbysx.uploader，App 名「上传器」），`gradlew assembleDebug` 产出 `app-debug.apk`（阶段 0 验收）

- [ ] **Step 1: 写工程配置文件**
  gradle wrapper 用 Gradle 8.7；AGP 8.4.x；Kotlin 1.9.x；mirror 配置：`maven { url = uri("https://maven.aliyun.com/repository/google") }` 与 central、gradle-plugin 镜像，写在 settings.gradle.kts pluginManagement 与 dependencyResolutionManagement。
  依赖：androidx.appcompat、material、constraintlayout、okhttp、coroutines-android、coil、recyclerview。
- [ ] **Step 2: 写最小 MainActivity + AndroidManifest + 深色主题资源**
  包名 `com.chubbysx.uploader`；`android:label="上传器"`；`usesCleartextTraffic="true"`（HTTP 明文到桥接）；INTERNET 权限；深色主题（Material3，背景 #222236 风格贴合现有 UI）。
- [ ] **Step 3: 生成 gradle wrapper**
  用已下载的 gradle 发行版跑 `gradle wrapper --gradle-version 8.7`（或手写 wrapper 文件），确保 `gradlew.bat` 存在。
- [ ] **Step 4: 构建 Hello APK**
  Run: `gradlew.bat assembleDebug`
  Expected: BUILD SUCCESSFUL；`app\build\outputs\apk\debug\app-debug.apk` 存在。
- [ ] **Step 5: 提交工程骨架（保持完整工程目录，不进 git）**
  本工程不上 git；骨架完成后记录到 ledger；build-apk.bat 封装 `gradlew assembleDebug` 并对失败输出定位。

### Task 3: 连接设置页（URL + token + 站点选择）

**Files:**
- Create: `app/src/main/java/com/chubbysx/uploader/` 下 `SettingsStore.kt`、`ApiClient.kt`、`SettingsFragment.kt`、`ui/SettingsFragment` 布局 XML
- Modify: MainActivity 导航（底部导航 4 tab：上传/历史/发布/设置）

**Interfaces:**
- Consumes: Task 2 工程骨架
- Produces: `SettingsStore`（SharedPreferences 封装：url/token/site 三个字段的 get/set）、`ApiClient`（OkHttp 单例，baseUrl/token/Authorization 头动态读取）、拉取 /sites 渲染站点下拉

- [ ] **Step 1: SettingsStore（SharedPreferences 封装）**
  字段：`baseUrl`（默认空）、`token`（默认空）、`site`（默认空）。`clear()`；`isConfigured()` = baseUrl+token 非空。
- [ ] **Step 2: ApiClient（OkHttp 单例）**
  `get(url, query)` / `postJson(url, body)` / `postBinary(url, bytes, contentType, progress)`；自动加 `Authorization: Bearer <token>`（token 从 SettingsStore 读）；超时读 60s 写 300s（大视频）；返回 JSON 解析（org.json 或 kotlinx.serialization——选 org.json 免插件）。
- [ ] **Step 3: SettingsFragment（布局 + 逻辑）**
  输入框 URL / token、「保存并测试连接」按钮：调 GET {base}/sites 带 token，成功→站点下拉填充（站点名列表），选择后保存 site 并 toast「连接成功」；失败→toast 错误原因（区分连不上/401）。
- [ ] **Step 4: MainActivity 底部导航接入 4 页**
  底部 NavigationBar（上传/历史/发布/设置），Fragment 切换。设置未配置时打开 App 默认落在设置页（isConfigured false 时强制）。
- [ ] **Step 5: 验证**
  构建 assembleDebug 成功；保存设置并拉取 /sites 的 JSON 用 test-bridge 模拟或真桥接验证接口形状一致。

### Task 4: 相册列表 + 封面缩略图

**Files:**
- Create: `AlbumService.kt`（/albums + /thumb 封装）、`ui/UploadFragment` + 相册下拉/网格相关布局 XML、`AlbumAdapter.kt`

**Interfaces:**
- Consumes: Task 3 ApiClient/SettingsStore
- Produces: `AlbumService.list(): List<Album{name, coverThumbPath}>`、`AlbumService.coverUrl(album): String?`（thumb URL，Coil 直接加载）、下拉选择回调

- [ ] **Step 1: AlbumService**
  `GET {base}/albums?site={site}` → JSON 数组 `[{name, cover}]`；cover 形如 `daily/<alb>/<file>.webp`；直接由 App 拼 `{base}/thumb?p=<path>&site={site}` 给 Coil 加载（需要 URL 编码）。
- [ ] **Step 2: UploadFragment 相册下拉**
  页面顶部：站点名展示 + 相册 Spinner（含「新建相册」项）。加载中/失败空态文案。
- [ ] **Step 3: 新建相册输入**
  选「新建相册」→ 弹出输入框，填入后进入待上传列表的相册字段（标记为 newTag）。
- [ ] **Step 4: 验证**
  构建通过；真桥接环境（或模拟 JSON）下拉有相册名；封面缩略图在行首渲染（Coil 加载 /thumb）。

### Task 5: 上传核心（选图/拍照/录视频 + 批量命名 + 上传进度 + 重试）

**Files:**
- Create: `UploadItem.kt`（数据模型）、`UploadAdapter.kt`（RecyclerView，每行：缩略图/名称输入/相册/设封面/进度条/重试/状态）、`UploadViewModel.kt`、`upload` 布局 XML、`FileResolver.kt`（Uri→文件信息/拷贝到缓存）
- Modify: UploadFragment（按钮区：批量命名前缀输入、全选传、全部上传）

**Interfaces:**
- Consumes: Task 3 ApiClient、Task 4 相册
- Produces: 上传列表模型（每项：uri/origName/name/tag/newTag/cover/size/progress/state）、批量提交逻辑 `submitAll(publishSwitch)`、单条重试 `retry(item)`、进度回调（按字节）

- [ ] **Step 1: FileResolver（Uri → MIME/原始文件名/扩展名）**
  用 ContentResolver query OpenableColumns（DISPLAY_NAME），处理 file.name 为空的情况（与网页版 extOf 兜底一致：MIME→jpg/png/webp/gif/mp4）。
- [ ] **Step 2: UploadItem + UploadAdapter（RecyclerView 行）**
  每行：预览缩略图（图片 ImageView / 视频首帧用系统 ThumbnailUtils）、名称 EditText、相册 Spinner（含新建）、设封面 CheckBox、进度条（上传中可见）、失败红色状态 + 重试按钮、成功 ✓ 状态。
- [ ] **Step 3: 选择/拍摄入口（ActivityResultContracts）**
  选图多选 `PickMultipleVisualMedia`（Android 13+ 照片选择器）、拍照 `TakePicture`（FileProvider）、录视频 `TakeVideo`，全部兼容 minSdk 26（低版本走 ACTION_GET_CONTENT / ACTION_IMAGE_CAPTURE）。
- [ ] **Step 4: 批量命名**
  前缀输入 + 「应用到全部」：`<前缀>_<序号>`（序号按行序，与网页版一致）+ 每行可再改。
- [ ] **Step 5: 上传实现（OkHttp 流式 + 进度）**
  POST `{base}/upload_raw?origName&name&tag&site&cover=1`，body 为自定义 RequestBody（writeTo 中回调进度）；Authorization Bearer。200→ok；404/405→回退 base64 `/upload`（与网页版 legacy 一致）；任何失败→该行红色+可重试。
- [ ] **Step 6: 「推新至线上」开关**
  页面顶部 Switch。某批最后一条成功且 `uploading==0 && batchOk>0` → 自动 POST `{base}/auto-process?publish={0|1}&site={site}`（与网页版 maybeAuto 语义一致）；随后 3s 轮询 `/publish-status` 更新发布状态条（处理中→已处理·本地 / 已上线 vX）。
- [ ] **Step 7: 验证**
  构建通过；对真桥接上传一张小图，/status pending 增加、监控窗可见上传；进度条随字节推进；断网时出现红色失败+重试。

### Task 6: 历史页

**Files:**
- Create: `HistoryFragment.kt`、`HistoryAdapter.kt`、history 布局 XML、`HistoryService.kt`

**Interfaces:**
- Consumes: Task 3 ApiClient
- Produces: `HistoryService.list(): List<HistoryItem{id,name,tag,status,ts,size}>`（/history 反序最新在前），列表渲染 + 空态

- [ ] **Step 1: HistoryService + 渲染**
  GET `{base}/history?site={site}` → 列表；每行：名称、相册 tag、状态（pending/processed）、时间、大小（KB 格式化）。下拉刷新 or 进页自动刷新。
- [ ] **Step 2: 验证**
  构建通过；上传过 2 条记录后历史页显示且最新在前。

### Task 7: 发布/指令/润色页

**Files:**
- Create: `PublishFragment.kt`、publish 布局 XML（备注输入 + 发布按钮 + 仅发指令按钮 + 润色按钮 + 状态区）

**Interfaces:**
- Consumes: Task 3 ApiClient
- Produces: 发布/指令请求、润色启动与状态轮询、处理/发布状态展示

- [ ] **Step 1: 发布与指令**
  备注输入 + 「🚀 发布网站（带备注）」→ POST `{base}/request` {intent:'publish', text}；「📤 仅发指令」→ {intent:'command', text}。
- [ ] **Step 2: 润色 AI 草稿**
  GET `{base}/polish` 启动；3s 轮询 `/polish-status` 显示「润色中… / 完成」；有报告时显示 ok 数与失败数（与网页版 pollPolish 一致）。
- [ ] **Step 3: 处理/发布状态轮询**
  每 3s GET `/publish-status?site=`：phase/report/autoRun/lastOp；渲染「发布：⏳ 等待推送 / 🚀 推送中 / ✅ 已上线 vX / ❌ 失败（内容留本地，下次勾选补推）」。
- [ ] **Step 4: 验证**
  构建通过；发起发布请求后桥接 _requests.json 出现对应条目（或 test-bridge 模拟断言）。

### Task 8: 图标/打磨 + 最终 APK + 交付

**Files:**
- Create: 启动图标（ic_launcher 深色圆角背景 + 上传箭头，用现有 #222236 风格；mipmap 各密度或 adaptive icon）
- Modify: 主题微调、MainActivity 启动页（Splash，含「连接状态」提示）

**Interfaces:**
- Consumes: Task 2-7
- Produces: 最终 `app-debug.apk`，复制到桥接静态目录

- [ ] **Step 1: App 启动图标**
  生成 512px 主图 → adaptive icon（foreground/background）+ 传统 mipmap 密度。
- [ ] **Step 2: 全功能冒烟构建**
  assembleDebug 通过；安装到本机模拟器不可用时改为 APK 静态检查（aapt dump badging 验证包名/权限/图标/label）。
- [ ] **Step 3: APK 交付到手机可下载位置**
  复制 `app-debug.apk` → `tools/mobile-uploader/app/download/`（桥接静态目录），手机浏览器访问 `http://<tailscale-ip>:8390/download/app-debug.apk` 下载安装。
- [ ] **Step 4: personal-website 技能文档补充**
  docs/superpowers/skills/personal-website.skill.md + live SKILL.md：加「原生 App 上传（Kotlin APK，替代网页上传器，构建/更新方法）」小节；同步 ledger。
- [ ] **Step 5: 装机验收**
  用户手机安装后：桌面图标 → 打开 → 填 URL+token → 拉相册 → 传一张图成功（桥接 /status pending +1、监控窗可见）→ 历史页有记录。逐项核对需求清单验收标准 ①–⑥，全部有证据后收尾报告。

## Execution Handoff

人类伙伴已选 **Native** 执行方式（我在本会话逐任务实现，全部完成后一次整体复核）。计划批准后按 executing-plans 逐任务执行，每任务结束补 ledger，最终报告含验证证据。