@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 默认启动桥接：调用 VBS 静默后台执行，本窗口立即退出
wscript.exe "%~dp0启动桥接-静默.vbs"

echo.
echo 桥接已后台启动（静默模式）...
echo 提示: http://127.0.0.1:8390/monitor
timeout /t 3 /nobreak >nul
exit