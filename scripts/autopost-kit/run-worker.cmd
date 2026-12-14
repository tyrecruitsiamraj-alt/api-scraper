@echo off
REM run-worker.cmd <npm script> <log name> - keeps one Autopost worker running; restarts it 10s after it exits
REM (crash, or exit after auto-update pulled new code - autopost/server/auto-update.js)
set "PATH=%PATH%;%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd"
cd /d "%~dp0..\..\autopost"
if not exist "..\output\worker-logs" mkdir "..\output\worker-logs"
:loop
echo [%date% %time%] start %1>> "..\output\worker-logs\kit-%2.log"
call npm.cmd run %1 >> "..\output\worker-logs\kit-%2.out.log" 2>&1
echo [%date% %time%] exited %errorlevel% - restart in 10s>> "..\output\worker-logs\kit-%2.log"
ping -n 11 127.0.0.1 >nul
goto loop
