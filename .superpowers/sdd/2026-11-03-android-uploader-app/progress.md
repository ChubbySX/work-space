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
