@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 静默启动桥接：调用 VBS 隐藏窗口后台运行，本窗口立即退出
wscript.exe "%~dp0启动桥接-静默.vbs"

echo.
echo 桥接已在后台静默启动（无窗口）。
echo 面板: 运行 bridge-dashboard.ps1 查看托盘小窗
echo 监控: http://127.0.0.1:8390/monitor
timeout /t 3 /nobreak >nul
exit
