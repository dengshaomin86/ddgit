@echo off
setlocal
pushd "%~dp0" || goto :directory_error

call npm start -- %*
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%

:directory_error
echo Unable to open the DDGit project directory.
pause
exit /b 1
