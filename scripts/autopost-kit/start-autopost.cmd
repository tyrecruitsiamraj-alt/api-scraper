@echo off
REM Start Autopost (post + comment collector) as two minimized windows. Used by the installer and the Startup folder.
REM Running it again closes the old windows first, so there is never more than one of each.
taskkill /fi "WINDOWTITLE eq SO Autopost*" /t /f >nul 2>&1
start "SO Autopost - post" /MIN cmd /c ""%~dp0run-worker.cmd" worker:post post"
start "SO Autopost - collect" /MIN cmd /c ""%~dp0run-worker.cmd" worker:collect collect"
