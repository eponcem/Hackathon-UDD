@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ====================================================================
echo Exportando dia completo de 24h en Eclipse SUMO + deteccion automatica
echo del momento de maximo trafico (Sin algoritmo)
echo ====================================================================
echo.
python sumo_sim\export_for_web.py --export-baselines
echo.
echo Listo! Recarga http://127.0.0.1:8000 con F5 para ver el dia 24h y su peak detectado.
pause
