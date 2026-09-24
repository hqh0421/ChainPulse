@echo off
chcp 65001 >nul
title ChainPulse 链脉
cd /d %~dp0
echo 正在启动 ChainPulse（关闭此窗口即停止服务）...
npm run dev
pause >nul