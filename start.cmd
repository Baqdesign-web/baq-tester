@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Baq tester
where node >nul 2>nul
if errorlevel 1 (
  echo Установите Node.js 22 или новее: https://nodejs.org
  pause
  exit /b 1
)
if not exist "node_modules\playwright-core" (
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo Не удалось установить зависимости.
    pause
    exit /b 1
  )
)
echo Baq tester: http://127.0.0.1:9321
echo Введите URL сайта и запустите проверку.
start "" http://127.0.0.1:9321
node dashboard.mjs
pause
