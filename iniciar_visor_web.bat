@echo off
setlocal
cd /d "%~dp0"

echo Verificando servidor local en http://127.0.0.1:8000 ...
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 2; exit 0 } catch { exit 1 }" >nul 2>&1

if errorlevel 1 (
    echo Iniciando servidor Python del visor web de Talca...
    start "Servidor Visor Talca" cmd /k python server.py
    timeout /t 2 /nobreak >nul
) else (
    echo Servidor ya activo en el puerto 8000.
)

echo Abriendo visor web de Talca (Varoli, Av. San Miguel y 8 Sur)...
start "" "http://127.0.0.1:8000/"
endlocal
