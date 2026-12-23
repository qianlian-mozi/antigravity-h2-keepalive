@echo off
setlocal
set "KEEPALIVE_CMD=%~dp0Antigravity_H2_KeepAlive.cmd"
cd /d "%~dp0"
node.exe "%~dp0run_cmd_as_node.js" --no-launch --port 18766 %* >> "%~dp0keepalive-18766.log" 2>&1
