@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PORT=3080
set HOST=127.0.0.1
set NODE_ENV=production
set ERS_ENV_LABEL=本机测试环境
set ERS_DEMO_MODE=true
set ERS_AUTO_SEED=false

echo ============================================================
echo   工程师资源调度与工时绩效结算系统 - 本机测试环境
echo ============================================================
if not exist "dist\index.html" (
  echo [1/2] 未检测到前端构建产物，正在执行 npm run build ...
  call npm run build
  if errorlevel 1 (
    echo 构建失败，请检查 Node.js 环境。
    pause
    exit /b 1
  )
)

echo [2/2] 正在启动本机测试服务...
echo       访问地址: http://localhost:3080
echo       关闭本窗口即可停止服务
echo ============================================================
start "" http://localhost:3080
call npm start
pause
