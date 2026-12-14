@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-NetTCPConnection -LocalPort 14999 -State Listen -ErrorAction SilentlyContinue; if ($c) { $c | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }; Write-Host '[web-studio] 已停止本地服务（14999）' } else { Write-Host '[web-studio] 服务未在运行' }"
timeout /t 2 >nul
exit /b 0