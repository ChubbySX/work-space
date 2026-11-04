' 启动桥接-静默.vbs - hidden-window launcher for mobile-uploader bridge
' Usage: double-click, or called by 启动桥接.bat / bridge-dashboard button
' Runs bridge.js with hidden window; auto-restarts on crash (max 20 tries);
' skips if port 8390 is already listening.
' NOTE: ASCII only (cscript reads this with ANSI codepage - keep it pure).
Option Explicit
Dim ws, fso, dir, nodePath, crashDir, crashLog, tries, cmdline

Set ws = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodePath = "C:\Users\23003\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
crashDir = ws.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\MobileBridge"
crashLog = crashDir & "\bridge-silent.log"

If Not fso.FolderExists(crashDir) Then fso.CreateFolder(crashDir)
If Not fso.FileExists(nodePath) Then nodePath = "node"

tries = 0
Do
  If PortBusy(ws, fso, dir) Then
    Exit Do
  End If
  tries = tries + 1
  If tries > 20 Then Exit Do

  ws.CurrentDirectory = dir
  cmdline = """" & nodePath & """" & " """ & dir & "\bridge.js"""
  ws.Run cmdline, 0, True
  WScript.Sleep 3000
Loop

Function PortBusy(ws, fso, dir)
  Dim tmpFile, f, isBusy, cmdline
  isBusy = False
  tmpFile = dir & "\_portcheck.tmp"
  cmdline = "cmd /c netstat -ano | findstr :8390 | findstr LISTENING > """ & tmpFile & """"
  ws.Run cmdline, 0, True
  If fso.FileExists(tmpFile) Then
    Set f = fso.OpenTextFile(tmpFile, 1)
    If Not f.AtEndOfStream Then isBusy = True
    f.Close
    fso.DeleteFile tmpFile, True
  End If
  PortBusy = isBusy
End Function
