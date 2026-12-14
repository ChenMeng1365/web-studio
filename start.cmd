@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [web-studio] 未找到 Node.js，请先安装后再运行。
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-NetTCPConnection -LocalPort 14999 -State Listen -ErrorAction SilentlyContinue; if (-not $p) { Start-Process -WindowStyle Hidden -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory (Get-Location).Path; Start-Sleep -Milliseconds 1500 }"

start "" "http://127.0.0.1:14999/"
exit /b 0