@echo off
node "%~dp0bootstrap.mjs" %*
exit /b %errorlevel%
