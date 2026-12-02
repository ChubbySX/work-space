# SDD ledger — plan: 2026-11-03-android-uploader-app/plan.md

## 2026-11-03/04 Task 1: 工具链安装 — COMPLETE

- 需求来源: 用户 m06775「需要一个能够安装在手机上和app应用一样的操作方式」→ grill 确认: 原生 Kotlin 重写 + debug 签名 + 手机浏览器下载安装。
- 环境检查: 本机当初无 java/adb/gradle/SDK/AndroidStudio; PATH 无 node (DSH node v24.21.0 可用)。
- 源探测: dl.google.com 直连 OK (200); 华为云 openjdk 200; 腾讯 gradle 带 UA 成功; 清华 Adoptium 备用; 腾讯 AndroidSDK 镜像 repository2-3.xml = 567 (不可用)。
- 下载 (job bash-2b68b41dc34b43f2): jdk17.zip 186MB + cmdtools.zip 153MB + gradle-8.7.zip 134MB 全部落盘 toolchain\dl。
- 解压 (extract-all.ps1, Windows bsdtar): jdk-17.0.2 / sdk\cmdline-tools\latest / gradle-8.7 ✓。
- 环境变量 (用户级 setx): JAVA_HOME=toolchain\jdk-17.0.2, ANDROID_HOME=toolchain\sdk, PATH 追加 3 项。
- SDK 组件 (绕过 sdkmanager, 见 Ruling): sdk-download.sh 从 repository2-3.xml 解析出 platform-tools_r37.0.1-win.zip + platform-34-ext7_r03.zip + build-tools_r34-windows.zip → 手工布局 → verify: adb ✓ android.jar ✓ aapt2 ✓。
- Ruling: sdkmanager manifest 通道失败 ("Failed to download any source lists!") — 改直下 zip 手工布局 (三种 zip 解压即用, gradle 只认目录) — 成本: 以后要额外 SDK 组件得重复此流程。
- Ruling: bash 里反斜杠路径 `toolchain\\dl` 被吃成 `toolchaindl` — 下载后 mv 归位 — 教训: bash 一律正斜杠。
- Ruling: extract-all.ps1 $ErrorActionPreference='Stop' 下 `& java -version 2>&1` 抛 RemoteException (java 版本写 stderr) — 临时切 Continue。
- Task 1: complete (工具链全绿: java 17.0.2 / sdkmanager 12.0 / adb / android.jar / aapt2 / gradle 8.7)

## Task 2: Android 工程骨架 + gradle wrapper + 首个 Hello APK — 进行中
- [x] settings.gradle.kts (阿里云镜像 google/central/public/gradle-plugin + google()/mavenCentral() 兜底)
- [x] root build.gradle.kts (AGP 8.4.2 + Kotlin 1.9.24 apply false)
- [x] gradle.properties (Xmx2048m, useAndroidX, nonTransitiveRClass)
- [x] app/build.gradle.kts (namespace com.chubbysx.uploader, compileSdk 34, minSdk 26, targetSdk 34, ViewBinding, deps: core-ktx 1.13.1/appcompat 1.7.0/material 1.12.0/constraintlayout 2.1.4/recyclerview 1.3.2/coroutines-android 1.8.1/okhttp 4.12.0/coil 2.6.0)
- [x] AndroidManifest.xml (INTERNET, usesCleartextTraffic=true, label=@string/app_name, MainActivity launcher)
- [x] MainActivity.kt (setContentView activity_main)
- [x] res: strings.xml (app_name=上传器), colors.xml (深色 #222236 系), themes.xml (Material3 Dark NoActionBar), activity_main.xml, mipmap-anydpi-v26/ic_launcher.xml + drawable/ic_launcher_foreground.xml (上传箭头)
- [ ] gradle wrapper + assembleDebug 产出 app-debug.apk

## Task 2: 工程骨架 + 首个 Hello APK — COMPLETE
- [x] gradle wrapper + assembleDebug 产出 app-debug.apk
- 构建: gradlew assembleDebug BUILD SUCCESSFUL in 42s (38 tasks); app-debug.apk 6,917,106 B (6.6MB), classes.dex/AndroidManifest/resources.arsc 齐全, 827 res, debug 签名 (Task 2 验收证据)。
- Ruling: 火绒 HIPS 拦截非标准路径下 java.exe 写盘 (AccessDeniedException 全路径) → JDK 必须放 C:\jdk17 (干净路径), JAVA_HOME 用户级 setx=C:\jdk17; ANDROID_HOME=toolchain\sdk。gradle native dll 报错根因即此。
- Ruling: ops_bash 是 Git Bash; Java 测试文件用正斜杠路径; java source-mode 免 javac; --stacktrace 看完整 Caused by 链。

## Task 3: 连接设置页 (URL + token + 站点选择) — 进行中
- [x] Step 1: SettingsStore.kt (SharedPreferences: baseUrl/token/site + isConfigured/clear)
- [x] Step 2: ApiClient.kt (OkHttp 单例: get/getBytes/postJson/postRaw(进度回调) + Bearer 头 + 超时 10/60/300s + org.json 解析)
- [x] Step 3: SettingsFragment.kt + fragment_settings.xml (URL/token 输入 + 保存并测试连接 → GET /sites → 站点 Spinner + 状态文本)
- [x] Step 4: MainActivity.kt 底部导航 4 tab (上传/历史/发布/设置) + activity_main.xml (FrameLayout + BottomNavigationView) + nav_menu.xml + 4 个导航图标 + input_bg + nav_tint; 未配置时默认设置页, 已配置默认上传页
- [x] Step 5: 构建验证 assembleDebug (后台 job bash-a0a695868d754b71 运行中)
- [x] Step 5: 构建验证 assembleDebug — BUILD SUCCESSFUL 22s (13 执行 25 up-to-date, compileDebugKotlin 通过); settings 页代码编译 OK
- [x] 追加: gradle wrapper 生成 (--no-validate-url 跳过 services.gradle.org 探测) + distributionUrl 改 file:///D:/DS harnessw/work station/toolchain/dl/gradle-8.7.zip (本地 zip) → gradlew.bat assembleDebug BUILD SUCCESSFUL 2s (全 UP-TO-DATE) — wrapper 可用
- Ruling: services.gradle.org 被墙 → wrapper 用 --no-validate-url 生成 + file:// 本地分发 URL
## Task 3: COMPLETE (连接设置页 URL/token/站点选择 + 底部导航 4 tab + 未配置默认设置页)

## Task 4: 相册列表 + 封面缩略图 — COMPLETE
- [x] AlbumService.kt: data class Album(name, coverPath) + list() + coverUrl()
- [x] UploadFragment.kt + fragment_upload.xml: 站点名 + 相册 Spinner（含"＋ 新建相册"项）+ 封面 ImageView (Coil, 带 Bearer 的 authImageLoader) + 空态
- [x] MainActivity nav_upload → UploadFragment (替换占位)
- [x] 接口核对 (真桥接 127.0.0.1:8390): /albums?site=personal → {"albums":[{name,cover}...],"fixedTags":[...]} 8 相册; /thumb?p=<quote(cover)>&site= → 200 webp 20178B — AlbumService 解析 JSONObject.albums 数组 ✓
- Ruling: /albums 响应是 JSONObject 包 albums 数组（非裸数组）— 首版解析假设错误已修
- 构建: assembleDebug BUILD SUCCESSFUL 1s (增量)
- 真机验证待 Task 8 装机验收 (下拉相册名 + 封面缩略图渲染)

## Task 5: 上传核心 — COMPLETE
- [x] FileResolver.kt: resolve() ContentResolver DISPLAY_NAME/SIZE → cacheDir/uploads/<base>_<ts>.<ext>; extOf 兜底 (空名→MIME→jpg/png/webp/gif/mp4)
- [x] UploadItem.kt: data class + enum UploadState {IDLE,UPLOADING,OK,FAIL} + finalName()
- [x] UploadAdapter.kt + item_upload.xml: 缩略图 (video=ThumbnailUtils 首帧, image=Coil authImageLoader), 名称 EditText, 相册 Spinner(含新建), newTag 显隐, 封面 CheckBox, 进度条, 状态/重试
- [x] ApiClient postRawResult (64KB 流式 + progress 回调, 返回 (code, JSON), -1=连接失败) + postLegacyUpload (base64 NO_WRAP → /upload)
- [x] UploadFragment 全量: PickMultipleVisualMedia(30)/TakePicture/TakeVideo + FileProvider(cache-path); applyBatchNames 前缀_<pad2 行序>; submitAll/retry; uploadOne: POST /upload_raw?origName&name&tag&site&cover=1, 404/405→legacy 回退, uploading 计数, maybeAuto (uploading==0 && batchOk>0 && !autoFired → POST /auto-process?publish=<开关>&site=) + pollPublishStatus 3s 轮询 /publish-status
- [x] 编译修复三轮: ① let 链推断错 → 显式 if 块; ② `val q = ApiClient.q` 对 companion 非法 → 全限定 ApiClient.q(...); ③ **TakeVideo 回调签名是 Bitmap?(缩略图) 非 Boolean** → 改判 thumb != null
- Ruling: ActivityResultContracts.TakeVideo 输出 Bitmap?; TakePicture 输出 Boolean — 回调签名按契约取
- 构建: assembleDebug BUILD SUCCESSFUL 4s (仅 deprecation 警告: TakeVideo/createVideoThumbnail 过时, 功能正常)

## Task 6: 历史页 — COMPLETE
- [x] HistoryService.kt: GET /history?site= → {"items":[...]} 解析; formatTime(tsId 前 14 位 → yyyy-MM-dd HH:mm); formatSize (B/KB/MB)
- [x] HistoryAdapter.kt + item_history.xml: 名称/相册/状态(✓已处理绿/⏳待处理琥珀)/时间/大小
- [x] HistoryFragment.kt + fragment_history.xml: RecyclerView + 空态 + 刷新按钮 + 未配置提示
- [x] MainActivity nav_history → HistoryFragment
- [x] 接口核对 (真桥接): /history 响应是 JSONObject 包 items 数组 (同 /albums 模式, 非裸数组), ts 是 tsId 字符串
- 构建: assembleDebug BUILD SUCCESSFUL 4s (13 执行 25 up-to-date)

## Task 7: 发布/指令/润色页 — COMPLETE
- [x] PublishFragment.kt + fragment_publish.xml: 备注输入 + 🚀发布(带备注)/📤仅发指令 (POST /request {intent,text,site}) + ✨润色 (GET /polish + 3s 轮询 /polish-status: 成功 N/失败 M) + 3s 轮询 /publish-status (✅已上线 vX / ❌失败留本地补推 / 🚀发布中 / 🔄处理中 / ⏳等待推送)
- [x] 接口核对 (真桥接): /publish-status 字段 {phase,running,publishRunning,report{ts,ok,code,version,msg},autoRun{ts,publish,finished},lastOp{ts,ok,placed[],unclassified[],failed[],build,skipped}}; /polish-status {running,report}
- [x] MainActivity nav_publish → PublishFragment
- 构建: assembleDebug BUILD SUCCESSFUL 4s (含 Task 6 一并)

## Task 8: 图标/打磨 + 最终 APK + 交付 — COMPLETE
- [x] 启动图标复用 (Task 2 已建 adaptive icon: 深色 #222236 底 + 绿上传箭头 foreground, minSdk 26 原生自适应无需 PNG 密度)
- [x] 最终构建 + aapt 校验: package com.chubbysx.uploader versionCode 1; sdkVersion 26 / targetSdk 34; INTERNET 权限; label 上传器; adaptive icon 全密度 → app-debug.apk 7,036,665 B (7.0MB)
- [x] APK 交付: 复制为 tools/mobile-uploader/app/download/上传器.apk → 桥接 http://<ip>:8390/download/%E4%B8%8A%E4%BC%A0%E5%99%A8.apk HTTP 200 7036665B (中文文件名需 URL 编码, 手机浏览器自动处理)
- [x] 技能文档: docs/superpowers/skills/personal-website.skill.md + live C:\Users\23003\.dsh\skills\personal-website\SKILL.md 同步「原生 App 上传（Kotlin APK）」小节 (工程路径/构建更新命令/下载安装/首次设置/功能映射)
- [ ] 装机验收: 用户手机安装 → 设置 URL+token → 拉相册 → 传图成功 → 历史页有记录 (已交付, 待用户实机确认)
- Ruling: 中文文件名的 APK 下载 URL 必须 percent-encode (curl 直发中文 400); 手机浏览器自动编码无此问题
- Ruling: minSdk 26 = Android 8.0 原生支持 adaptive icon → 不需要传统 mipmap PNG 密度目录

### 交付物清单
- 工程: D:\DS harnessw\work station\mobile-uploader-app\ (不进 git)
- APK: D:\DS harnessw\work station\personal-website\tools\mobile-uploader\app\download\上传器.apk
- 手机安装: http://100.87.169.111:8390/download/上传器.apk
- token: 98663d8e706048c889ef6fa6891dd512 (App 首次设置填)

## 2026-11-04 Bugfix: 设置页测试连接永远报「无法连接或鉴权失败」— COMPLETE
- 症状: 用户手机装 App 后点「保存并测试连接」→ 「❌ 无法连接或鉴权失败」, 即使网络/URL/token 全对。
- 根因: ApiClient.parse() 按首字符把 `/sites` 响应 `{"sites":[...],"default":"personal"}` 解析成 JSONObject; 但 SettingsFragment.renderTestResult() 判断 `r is JSONArray` → 永远 false → 永远走 else 报错。该页与 AlbumService 曾踩的 `/albums` 同源坑 (JSONObject 包数组), `/sites` 适配漏了。
- 附发现: `/sites` 端点不校验 token (无 token 也 200) — 设置页实际只能验证连通性, token 在真正上传时才校验.
- 修复: renderTestResult 改双形兼容 (JSONObject → optJSONArray("sites"); JSONArray → 直接用); 报错文案区分: r==null →「无法连接(检查 URL/桥接/网络)」, 有值但无 sites →「接口响应异常」; + import JSONObject。
- 验证: assembleDebug BUILD SUCCESSFUL 2s; 新 APK 7,098,437 B 覆盖 tools/mobile-uploader/app/download/上传器.apk; 下载 URL HTTP 200 7098437B。
- Ruling: 后端 /sites 返回 JSONObject 是既定契约 (与 /albums /history 一致包数组), App 端统一按「对象包数组」解析。

## 2026-11-05 T1-T8: 记账集成进 App + 全端 Linear 风格改造 — COMPLETE
### 审视与优化（T1/T2，记账工程）
- [x] 审视报告: 记账/docs/superpowers/2026-11-04-app-integration-review.md — 确认 5 处设计正确（分期首期=购买次月/已还分期计入支出/store 三层保护/金额浮点容差/installmentFuture 去重）、4 处待修、3 处标注知情项
- [x] T2 优化（全部带测试）:
  - core.js validateRecord 补 `paidMonths.length > periods` → 拒绝「12 期勾 20 月」脏数据（测试用例 added，82→84 pass）
  - core.js summarize 去冗余: current.installmentUnpaid 改为复用 monthlyBalances 的 instUnpaid（同函数语义等价，删重复扫描）
  - bridge.js 新增 `POST /ledger/records`（authed + ledgerEngine.processRecord(j.record||j)，201/400/401 实测）——统一记账通道，网页新建不再走 /upload 语义
  - 网页 ledger.js: 下月待还改用 j.asOf 口径派生（替代 new Date()）；cardHtml 分期进度条 `Math.min(100, pct)` clamp
- [x] 记账测试 84/84 全绿（T2 后 82，本轮最终 84 —— 新增 paidMonths 用例 + 余数语义回归）
### App 集成（T3-T5）
- [x] ApiClient 补 patchJson/deleteJson（200-299 才 parse）；新 LedgerService.kt（results/records/create/update/delete + LedgerRecord/LedgerSummary 数据类，records 兼容 裸数组/records/items 三形）
- [x] LedgerFragment.kt + fragment_ledger.xml（Linear 风格）：本月可用余额仪表盘 + 收入/支出卡片 + 分期摘要（本月/下月/剩余待还）+ 记一笔/编辑表单（4 类型 pill 切换、字段显隐、分期进度条、修改/删除）+ 状态消息
- [x] MainActivity 第 5 tab：nav_ledger 居中（上传/历史/**记账**/发布/设置）+ ic_nav_ledger 图标（account_balance 账本）
### Linear 风格改造（T6）
- [x] colors.xml: dark_bg #222236→**#0a0a0b** / dark_panel→**#111113** / dark_card→**#161618**（近黑系），新增 accent_grad_start **#5E6AD2** + accent_grad_end **#8B5CF6**
- [x] themes.xml: colorPrimary→accent_grad_start, colorSecondary→accent_grad_end
- [x] nav_tint: 选中态→accent_grad_start（紫）
- [x] 主 CTA 全换 bg_btn_gradient（#5e6ad2→#8b5cf6 45° 渐变圆角10, backgroundTint=@null）: 上传页「全部上传」/ 发布页「发布网站」「润色草稿」/ 设置页「保存并测试连接」/ 记账页「记一笔」「提交记录」
- [x] input_bg.xml 改 Linear（#111113 + border-white/10 即 #1AFFFFFF + 圆角8）——与 bg_input_linear 同规格
- [x] 记账页专属 drawable: bg_card_linear / bg_input_linear / bg_pill_linear / bg_pill_on_linear（半透明白边框、无阴影）
### 构建交付（T7/T8）
- [x] assembleDebug BUILD SUCCESSFUL 26s；APK **7,062,491 B** 覆盖 tools/mobile-uploader/app/download/上传器.apk；下载 URL HTTP 200 7062491B
- Ruling: 无 app 命名空间的布局用 `android:backgroundTint="@null"` + `android:background=@drawable/gradient` 实现渐变 CTA（无需 xmlns:app）
- Ruling: 记账页全类型继承网页版语义（income/expense/purchase/installment），数据类型映射后端 TYPE_META

## 2026-11-05 App 版本管理 + 应用内更新 — COMPLETE
### 需求（grill_confirm 已批准 m07933）
- 给 App 增加版本号显示；实现应用内检查更新（启动自动检查 + 设置页手动「检查更新」）；发现新版本弹窗 → 应用内下载 APK → 系统安装器直接安装（不再手动点链接）

### 桥接侧
- [x] 新增 `tools/mobile-uploader/app/download/app-version.json`：{versionCode:2, versionName:"1.1.0", apk:"/download/上传器.apk", note, updated}；静态服务已有 .json charset，直接 200
- [x] 验证：curl app-version.json HTTP 200 239B 内容正确；APK 下载 HTTP 200 7,028,691B

### App 侧
- [x] build.gradle.kts：versionCode 1→**2**，versionName "1.0"→**"1.1.0"**；buildFeatures 加 `buildConfig = true`（供 BuildConfig.VERSION_NAME/CODE）
- [x] AndroidManifest 加 `REQUEST_INSTALL_PACKAGES` 权限（Android 8+ 应用内安装未知应用）；file_paths.xml 已有 `<cache-path path=".">` 覆盖 cacheDir，无需改
- [x] 新 `UpdateManager.kt`：checkRemote()（GET /download/app-version.json 解析）/ hasUpdate()（versionCode 对比 BuildConfig）/ prompt()（AlertDialog「发现新版本」含新旧版本+更新说明）/ downloadAndInstall()（OkHttp 下载到 cacheDir/apk/ + FileProvider + ACTION_VIEW 系统安装器）
- [x] ApiClient 加 `downloadToFile(path, dest, onProgress)`：流式 64KB 块写文件、0..100 进度回调、失败 null
- [x] SettingsFragment：设置页底部版本区（分割线 + 「版本」标题 + versionText 显示 `v1.1.0 (2)` + 「检查更新」渐变按钮 + updateStatusText）；manualCheckUpdate()（未配置→提示；检查中→⏳；不可达→❌；无新版→✅ 已是最新；有新版→弹窗）；startDownload()（ProgressDialog 横向进度 → 下载 → 系统安装器）
- [x] MainActivity：启动静默检查（isConfigured 才查，有新版弹窗，无则静默）+ startDownload()（同 SettingsFragment 逻辑，Activity 内 runOnUiThread 直接可用）
- [x] 新增 `bump-version.ps1`（工程根）：读 build.gradle.kts versionCode/versionName → 默认 patch+1（-Minor/-Major 可升次/主版本）→ versionCode+1 → 写回 gradle + 同步 app-version.json（note/updated）

### 验证（全部通过）
- [x] 首轮编译 FAILED 3 错：①ApiClient `written` 声明在 outputStream().use 内部却在块外返回（作用域出界，提为外部 var）②SettingsFragment 用了 Activity 才有的 runOnUiThread（改 requireActivity().runOnUiThread）→ 重编译 **BUILD SUCCESSFUL 6s**（仅 ProgressDialog deprecation 警告，零新依赖约束下保留）
- [x] aapt2 dump badging：versionCode='2' versionName='1.1.0' sdkVersion 26/targetSdk 34 ✓
- [x] APK 7,028,691 B 已覆盖 download/上传器.apk；app-version.json + APK 双 URL 200 ✓
- Ruling: ProgressDialog 是 Android 老 API（deprecated 但功能完好），零新依赖约束下不改 Material 对话框
- Ruling: 版本比较用 versionCode（整数单调）而非 versionName 字符串，防 "1.10 > 1.9" 字面比较错误
- 待用户：手机重装新 APK（v1.1.0）→ 设置页可见版本号 + 「检查更新」→ 下次发版时 bump-version.ps1 递增后即可应用内收到更新

## 2026-12-02 v1.8.6 / v1.8.7（App）+ 桥接发布看门狗 — COMPLETE
### App v1.8.6 → v1.8.7（versionCode 41 / versionName 1.8.7）
- 记账：新增 LedgerLogic.kt（纯逻辑、无 Android 依赖）与 LedgerLogicTest；默认只看当月、月份本地生成可下钻、时间/金额/均摊三态排序 chip（再点切升降序）、未还分期置顶、切排序本地重排不再请求网络
- 对话：上翻距底 > 120dp 出现「至底」气泡；每 30 条插时间标记（同天 HH:mm，跨天 M月d日 HH:mm）
- 设置：AI 接口（地址/密钥/模型）读写电脑端 .env，密钥打码回显、留空保存不改，保存后 chat.reload() 热生效
- BUG-6（下载进度条卡 0）：UpdateManager.applyProgress 支持 pct<0 → 不确定态进度条；根因是桥接 /download/* 用 createReadStream 直发退化成 chunked，body.contentLength() 返回 -1
### 桥接（tools/mobile-uploader/bridge.js）
- [x] 新增 `GET /download/*` 专用路由：serveFileRange 显式写 Content-Length / Accept-Ranges，支持 Range 断点与 .apk MIME；静态资源改 no-cache
- [x] `decodeFlex` 补百分号转义完整性校验：`%ZZ` / 末尾单个 `%` / `%A` 返回 fb → 400（此前被当字面量拼进路径，最终只是 404，掩盖了客户端错误）
- [x] `runPublish` 三重兜底（**真实 bug，不只是测试问题**）：watchdog 默认 10 分钟强制复位 publishRunning + `s.on("error")` 复位 + `BRIDGE_PUBLISH_DISABLED=1` 测试隔离开关。原状态：auto-publish.js 撞上 github:443 封网会挂很久，publishRunning 永久 true → /publish-status 永远 publishing、之后所有 publish 请求被挡，只能重启桥接
### 测试
- [x] test-bridge.js **105 checks 全过**（修两条历史遗留：`%ZZ` 靠上面的 decodeFlex 修好；`%E2%82` 改断言 404 —— E2 82 本身是合法 GBK 双字节，与 GBK 回退特性冲突，硬回 400 会误伤一切合法 GBK 文件名）
- [x] mobile-uploader 全部 node:test：assistant-proxy 5 / crashlog 4 / download 6 / ledger 10 / media 7 / remote 8 = **40 pass 0 fail**
- [x] App 单测 449 全过
- Ruling: 非法 percent 转义 → 400；「UTF-8 截断但 GBK 合法」的字节序列按 GBK 语义处理（落 404 而非 400），因为 GBK 回退是既有兼容特性
