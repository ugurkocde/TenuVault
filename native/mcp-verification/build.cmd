@echo off
setlocal
if "%1"=="x64" (set "TARGET=amd64") else if "%1"=="arm64" (set "TARGET=amd64_arm64") else (exit /b 1)
for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%i"
if not defined VSROOT exit /b 1
call "%VSROOT%\VC\Auxiliary\Build\vcvarsall.bat" %TARGET% || exit /b 1
set "OUT=resources\mcp\%1\tenuvault-verify"
cl /nologo /std:c++20 /EHsc /O2 /MT /DUNICODE /D_UNICODE /Fo"%OUT%.obj" /Fe"%OUT%.exe" native\mcp-verification\verify.cpp user32.lib windowsapp.lib || exit /b 1
del "%OUT%.obj"
