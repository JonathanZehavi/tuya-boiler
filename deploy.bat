@echo off
cd /d "%~dp0"
call npx vercel --prod
echo.
pause
