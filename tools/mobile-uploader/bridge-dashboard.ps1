# ============================================================
# bridge-dashboard.ps1 — 桥接服务显示面板（合并 push 状态）
# 常驻托盘；轮询 127.0.0.1:8390/monitor-data（免鉴权）+
# %LOCALAPPDATA%\\MobileBridge\\_push-state.json（github-push 写入）
# 显示：桥接状态 / 最近上传 / 事件日志 / 发布状态
# PS 5.1 兼容 · 深色 #222236 · 右上角置顶 · 关闭=收进托盘
# ============================================================
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 崩溃日志（任何未捕获异常都落盘，方便排查）
$dashCrashLog = Join-Path (Join-Path $env:LOCALAPPDATA "MobileBridge") "dashboard-crash.log"
$global:crashAppDomain = [System.AppDomain]::CurrentDomain
$global:crashAppDomain.add_UnhandledException({ param($s, $e)
  try { [IO.File]::WriteAllText($dashCrashLog, ((Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "`r`n" + $e.ExceptionObject.ToString()), (New-Object System.Text.UTF8Encoding($false))) } catch {}
}) | Out-Null

# DPI 感知（同 github-push-gui）
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class DpiHelper {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
}
'@
[void][DpiHelper]::SetProcessDPIAware()

$dark    = [System.Drawing.ColorTranslator]::FromHtml("#222236")
$panel   = [System.Drawing.ColorTranslator]::FromHtml("#2A2A3E")
$text    = [System.Drawing.ColorTranslator]::FromHtml("#E8E8F0")
$dim     = [System.Drawing.ColorTranslator]::FromHtml("#9AA0B0")
$green   = [System.Drawing.ColorTranslator]::FromHtml("#4CC38A")
$red     = [System.Drawing.ColorTranslator]::FromHtml("#E5534B")
$amber   = [System.Drawing.ColorTranslator]::FromHtml("#E5B84B")
$blue    = [System.Drawing.ColorTranslator]::FromHtml("#4BA3E5")
$gray    = [System.Drawing.ColorTranslator]::FromHtml("#7A7F8F")

$baseUrl = "http://127.0.0.1:8390"
$pushFile = Join-Path $env:LOCALAPPDATA "MobileBridge\\_push-state.json"
$batPath  = Join-Path $PSScriptRoot "启动桥接.bat"
$vbsPath = Join-Path $PSScriptRoot "启动桥接-静默.vbs"

# ---------- 脚本级状态 ----------
$script:wasUp    = $false
$script:seen     = @{}   # recent item id -> name
$script:seenReq  = @{}   # request id -> 1
$script:lastPush = ""    # push-state ts
$script:exiting  = $false
# 异步轮询工作区（桥接挂了也不会阻塞 UI 线程）
$script:md          = $null   # 最近一次 /monitor-data 结果
$script:mdOk        = $false  # 最近一次是否成功
$script:req         = $null   # 进行中的 IAsyncResult（每 tick 轮询 IsCompleted，不依赖回调）
$script:reqStart    = $null   # 请求发起时间（>8s 判定挂死，放弃重发）
$script:fetched     = $false  # 是否至少完成过一次拉取（区分「初次检查中」与「确认未运行」）

# ---------- 日志 ----------
$script:log = $null
function Add-Log {
  param([string]$msg, [System.Drawing.Color]$col)
  if (-not $script:log) { return }
  $script:log.SelectionStart = $script:log.TextLength
  $script:log.SelectionLength = 0
  $script:log.SelectionColor = $col
  $script:log.AppendText((Get-Date -Format "HH:mm:ss") + "  " + $msg + "`r`n")
  if ($script:log.TextLength -gt 30000) {
    $script:log.Clear()
    Add-Log "—— 日志已清空 ——" $dim
  }
  $script:log.SelectionStart = $script:log.TextLength
  $script:log.ScrollToCaret()
}

# ---------- 表单 ----------
$f = New-Object System.Windows.Forms.Form
$f.Text = "桥接面板"
$f.BackColor = $dark
$f.FormBorderStyle = 'None'
$f.StartPosition = 'Manual'
$f.ShowInTaskbar = $false
$f.TopMost = $true
$W = 420; $H = 560
$sa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Size = New-Object System.Drawing.Size($W, $H)
$locX = $sa.Right - $W - 20
$locY = $sa.Top + 20
$f.Location = New-Object System.Drawing.Point($locX, $locY)

$fontT  = New-Object System.Drawing.Font("Microsoft YaHei UI", 10, [System.Drawing.FontStyle]::Bold)
$fontS  = New-Object System.Drawing.Font("Microsoft YaHei UI", 9)
$fontM  = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.5)

# 标题栏
$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = "桥接面板 · 上传 / 发布中继"
$lblTitle.Font = $fontT
$lblTitle.ForeColor = $text
$lblTitle.BackColor = $dark
$lblTitle.Location = New-Object System.Drawing.Point(14, 10)
$lblTitle.Size = New-Object System.Drawing.Size(280, 24)
$f.Controls.Add($lblTitle)

$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = "✕ 收进托盘"
$btnClose.Font = $fontS
$btnClose.FlatStyle = 'Flat'
$btnClose.FlatAppearance.BorderSize = 0
$btnClose.BackColor = $panel
$btnClose.ForeColor = $dim
$locBtn = $W - 108
$btnClose.Location = New-Object System.Drawing.Point($locBtn, 8)
$btnClose.Size = New-Object System.Drawing.Size(94, 28)
$f.Controls.Add($btnClose)

# 真「退出」按钮（不依赖托盘）：点它进程真正结束
$btnQuit = New-Object System.Windows.Forms.Button
$btnQuit.Text = "退出"
$btnQuit.Font = $fontS
$btnQuit.FlatStyle = 'Flat'
$btnQuit.FlatAppearance.BorderSize = 0
$btnQuit.BackColor = $red
$btnQuit.ForeColor = $text
$locQuit = $W - 174
$btnQuit.Location = New-Object System.Drawing.Point($locQuit, 8)
$btnQuit.Size = New-Object System.Drawing.Size(58, 28)
$f.Controls.Add($btnQuit)

# 桥接状态行
$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Font = $fontT
$lblStatus.ForeColor = $green
$lblStatus.BackColor = $dark
$lblStatus.Location = New-Object System.Drawing.Point(14, 40)
$lblStatus.Size = New-Object System.Drawing.Size(180, 26)
$lblStatus.Text = "● 检查中…"
$f.Controls.Add($lblStatus)

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Text = "启动桥接"
$btnStart.Font = $fontS
$btnStart.FlatStyle = 'Flat'
$btnStart.FlatAppearance.BorderSize = 0
$btnStart.BackColor = $panel
$btnStart.ForeColor = $text
$btnStart.Location = New-Object System.Drawing.Point(200, 38)
$btnStart.Size = New-Object System.Drawing.Size(100, 30)
$f.Controls.Add($btnStart)

$btnMon = New-Object System.Windows.Forms.Button
$btnMon.Text = "监控页"
$btnMon.Font = $fontS
$btnMon.FlatStyle = 'Flat'
$btnMon.FlatAppearance.BorderSize = 0
$btnMon.BackColor = $panel
$btnMon.ForeColor = $text
$btnMon.Location = New-Object System.Drawing.Point(306, 38)
$btnMon.Size = New-Object System.Drawing.Size(100, 30)
$f.Controls.Add($btnMon)

# 发布状态
$lblPush = New-Object System.Windows.Forms.Label
$lblPush.Font = $fontS
$lblPush.ForeColor = $dim
$lblPush.BackColor = $dark
$lblPush.Location = New-Object System.Drawing.Point(14, 72)
$cw = $W - 30
$lblPush.Size = New-Object System.Drawing.Size($cw, 40)
$lblPush.Text = "发布：— 最近没有推送"
$f.Controls.Add($lblPush)

# 最近上传
$lblUp = New-Object System.Windows.Forms.Label
$lblUp.Text = "最近上传"
$lblUp.Font = $fontS
$lblUp.ForeColor = $dim
$lblUp.BackColor = $dark
$lblUp.Location = New-Object System.Drawing.Point(14, 116)
$lblUp.Size = New-Object System.Drawing.Size(120, 20)
$f.Controls.Add($lblUp)

$list = New-Object System.Windows.Forms.ListBox
$list.BackColor = $panel
$list.ForeColor = $text
$list.Font = $fontM
$list.BorderStyle = 'None'
$list.Location = New-Object System.Drawing.Point(14, 138)
$list.Size = New-Object System.Drawing.Size($cw, 112)
$f.Controls.Add($list)

# 事件日志
$lblLog = New-Object System.Windows.Forms.Label
$lblLog.Text = "事件日志（上传 ✓ / 删除 🗑 / 指令 📌 / 发布）"
$lblLog.Font = $fontS
$lblLog.ForeColor = $dim
$lblLog.BackColor = $dark
$lblLog.Location = New-Object System.Drawing.Point(14, 256)
$lblLog.Size = New-Object System.Drawing.Size(280, 20)
$f.Controls.Add($lblLog)

$log = New-Object System.Windows.Forms.RichTextBox
$log.BackColor = $panel
$log.ForeColor = $text
$log.Font = $fontM
$log.BorderStyle = 'None'
$log.ReadOnly = $true
$log.Location = New-Object System.Drawing.Point(14, 278)
$log.Size = New-Object System.Drawing.Size($cw, 250)
$log.DetectUrls = $false
$f.Controls.Add($log)
$script:log = $log

# 底部提示
$lblFoot = New-Object System.Windows.Forms.Label
$lblFoot.Text = "关闭=收进托盘 · 双击托盘图标展开/收起 · 退出在托盘菜单"
$lblFoot.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 8)
$lblFoot.ForeColor = $dim
$lblFoot.BackColor = $dark
$lblFoot.Location = New-Object System.Drawing.Point(14, 536)
$lblFoot.Size = New-Object System.Drawing.Size($cw, 18)
$f.Controls.Add($lblFoot)

# ---------- 托盘 ----------
$bmp = New-Object System.Drawing.Bitmap(16, 16)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear($dark)
$g.FillEllipse((New-Object System.Drawing.SolidBrush($green)), 3, 3, 10, 10)
$ico = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = $ico
$ni.Text = "桥接面板"
$ni.Visible = $true
$ni.ContextMenuStrip = New-Object System.Windows.Forms.ContextMenuStrip

$mShow = $ni.ContextMenuStrip.Items.Add("显示面板")
$mStart = $ni.ContextMenuStrip.Items.Add("启动桥接")
$mMon = $ni.ContextMenuStrip.Items.Add("打开监控页")
$ni.ContextMenuStrip.Items.Add("-") | Out-Null
$mExit = $ni.ContextMenuStrip.Items.Add("退出")

function Show-Panel {
  $f.Show()
  $f.Activate()
}
function Hide-Panel {
  $f.Hide()
}

$btnClose.Add_Click({ Hide-Panel; $ni.ShowBalloonTip(1500, "桥接面板", "已收进托盘，双击图标展开查看。", [System.Windows.Forms.ToolTipIcon]::Info) })
$mShow.Add_Click({ Show-Panel })
$ni.Add_DoubleClick({ Show-Panel })

function Start-BridgeSilent {
  if (Test-Path $vbsPath) {
    try { Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + $vbsPath + '"'); Add-Log "手动启动桥接（无窗口后台）…" $amber } catch { Add-Log ("启动失败: " + $_.Exception.Message) $red }
  } else { Add-Log "找不到 启动桥接-静默.vbs" $red }
}
$btnStart.Add_Click({ Start-BridgeSilent })
$mStart.Add_Click({ Start-BridgeSilent })
$btnMon.Add_Click({ try { Start-Process ($baseUrl + "/monitor") } catch { Add-Log "无法打开监控页" $red } })

# ---------- 异步轮询（桥接挂了也不会阻塞 UI 线程）----------
# 关键修复：PS 5.1 的 scriptblock 作为 BeginGetResponse 回调，在 Application::Run
# 消息循环里**永远不会被触发**（runspace 被 UI 循环占满，回调排队等不到执行）。
# 隔离实测证实：8 tick 内 0 次回调 → 状态永远停在「检查中」。
# 改为：BeginGetResponse 传 $null 回调 + 每 tick 轮询 $req.IsCompleted ——
# 请求在线程池完成，UI 线程只做本地检查，绝不等待网络。
function Start-MonitorFetch {
  if ($script:req -ne $null) {
    if ($script:req.IsCompleted) {
      # 收果：完成 → 解析；失败 → 标记未成功
      $ar = $script:req
      $script:req = $null
      $script:reqStart = $null
      $script:fetched = $true
      try {
        $resp = $ar.AsyncState.EndGetResponse($ar)
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $sr.ReadToEnd()
        $sr.Close(); $resp.Close()
        $script:md = $body | ConvertFrom-Json
        $script:mdOk = $true
      } catch {
        $script:md = $null
        $script:mdOk = $false
      }
      return
    }
    # 未完成：挂死 >8s 放弃，下一 tick 重发
    if ($script:reqStart -and (((Get-Date) - $script:reqStart).TotalMilliseconds -gt 8000)) {
      try { $script:req.AsyncState.Abort() } catch {}
      $script:req = $null
      $script:reqStart = $null
      $script:fetched = $true
      $script:mdOk = $false
    }
    return
  }
  # 启动新一轮请求
  $script:reqStart = Get-Date
  try {
    $req2 = [System.Net.HttpWebRequest]::Create($baseUrl + "/monitor-data")
    $req2.Method = "GET"
    $req2.Timeout = 5000
    $script:req = $req2.BeginGetResponse($null, $req2)
  } catch {
    $script:req = $null
    $script:reqStart = $null
    $script:fetched = $true
    $script:mdOk = $false
  }
}

# ---------- 渲染（仅 UI 线程 / Timer tick 调用，纯本地）----------
function Render-Monitor {
  if (-not $script:mdOk) {
    if ($script:wasUp) {
      $script:wasUp = $false
      $lblStatus.ForeColor = $red
      $lblStatus.Text = "● 桥接未运行"
      Add-Log "桥接未运行（可点「启动桥接」，或等看门狗自愈）" $gray
    } elseif ($script:fetched) {
      # 已确认至少拉取过（不是初次「检查中」）：即使从未 up 过也据实显示未运行
      $lblStatus.ForeColor = $red
      $lblStatus.Text = "● 桥接未运行"
    }
    $list.Items.Clear()
    if ($script:fetched) {
      $list.Items.Add("（桥接未运行）") | Out-Null
    } else {
      $list.Items.Add("（正在检查…）") | Out-Null
    }
    return
  }
  $md = $script:md
  if (-not $script:wasUp) {
    $script:wasUp = $true
    $lblStatus.ForeColor = $green
    $lblStatus.Text = "● 桥接运行中 (8390)"
    Add-Log "桥接已启动，开始监听上传" $gray
  }
  # 上传进度
  $rows = @()
  foreach ($it in @($md.inflight)) {
    $pct = 0
    if ($it.total -and $it.total -gt 0) { $pct = [math]::Min(100, [math]::Round(100 * $it.received / $it.total)) }
    $rows += ("◐ " + $it.name + " — " + $pct + "%")
  }
  foreach ($it in @($md.recent)) {
    $kb = ""
    if ($it.size -and $it.size -gt 0) { $kb = " · " + [math]::Round($it.size / 1KB) + " KB" }
    $tag = ""
    if ($it.tag) { $tag = "（" + $it.tag + "）" }
    $rows += ("✓ " + $it.name + $tag + $kb)
    if (-not $script:seen.ContainsKey($it.id)) {
      $script:seen[$it.id] = $it.name
      Add-Log ("✓ " + $it.name + " 上传完成" + $tag) $green
    }
  }
  if ($rows.Count -eq 0) { $rows += "（暂无上传）" }
  $list.Items.Clear()
  foreach ($r in ($rows | Select-Object -Last 6)) { $list.Items.Add($r) | Out-Null }
  # 删除检测（recent 里消失的 id）
  $cur = @{}
  foreach ($it in @($md.recent)) { $cur[$it.id] = $true }
  $gone = @($script:seen.Keys | Where-Object { -not $cur.ContainsKey($_) })
  foreach ($gid in $gone) {
    $nm = $script:seen[$gid]
    $script:seen.Remove($gid) | Out-Null
    Add-Log ("🗑 已删除 " + $nm) $gray
  }
  # 手机指令
  foreach ($rq in @($md.requests)) {
    if (-not $script:seenReq.ContainsKey($rq.id)) {
      $script:seenReq[$rq.id] = 1
      $kind = if ($rq.intent -eq "publish") { "🚀 发布请求" } else { "📌 指令" }
      Add-Log ($kind + ": " + $rq.text) $amber
    }
  }
}

function Read-Push {
  if (Test-Path $pushFile) {
    try {
      $j = Get-Content $pushFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j.ts -ne $script:lastPush) {
        $script:lastPush = $j.ts
        $col = $dim; $txt = "发布：⏳ 等待推送"
        switch ($j.state) {
          "pushing" { $col = $blue; $txt = "🚀 发布：推送中… " + $j.msg }
          "ok"      { $col = $green; $txt = "✅ 发布：已上线 " + $j.msg }
          "fail"    { $col = $red;   $txt = "❌ 发布：失败 " + $j.msg }
          default   { $txt = "发布：⏳ 等待推送" }
        }
        $lblPush.ForeColor = $col
        $lblPush.Text = $txt
        Add-Log $txt $col
      }
    } catch { }
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1500
$timer.Add_Tick({
  # 任何渲染/读取异常都不得终止消息循环（否则面板进程自杀）——兜底吞掉，下一 tick 继续
  try {
    Render-Monitor
    Read-Push
  } catch {
    Add-Log ("内部错误（已忽略，继续轮询）: " + $_.Exception.Message) $red
  }
  Start-MonitorFetch
})

# ---------- 启动 ----------
$f.Add_FormClosing({
  param($sender, $e)
  if (-not $script:exiting) {
    $e.Cancel = $true
    $f.Hide()
    $ni.ShowBalloonTip(1200, "桥接面板", "已收进托盘，双击图标展开查看。", [System.Windows.Forms.ToolTipIcon]::Info)
  }
})
$script:exiting = $false
$mExit.Add_Click({
  $script:exiting = $true
  $timer.Stop()
  $ni.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
# 真「退出」按钮（不依赖托盘也能退）：与托盘「退出」同一逻辑
$btnQuit.Add_Click({
  $script:exiting = $true
  $timer.Stop()
  $ni.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})

Add-Log "面板已启动（异步轮询 $baseUrl/monitor-data，无需电脑在桥接旁操作）" $gray
$timer.Start()
Render-Monitor
Read-Push
Start-MonitorFetch
# 启动即显示（右上角置顶小窗）；点 ✕ 收进托盘，双击托盘图标再展开
$f.Show()

[System.Windows.Forms.Application]::Run()