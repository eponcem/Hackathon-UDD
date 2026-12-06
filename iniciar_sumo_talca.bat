@echo off
setlocal
cd /d "%~dp0"

set "SUMO_GUI=sumo-gui"
where sumo-gui >nul 2>&1
if errorlevel 1 (
    if exist "C:\Program Files\SUMO\bin\sumo-gui.exe" (
        set "SUMO_GUI=C:\Program Files\SUMO\bin\sumo-gui.exe"
    ) else if exist "%SUMO_HOME%\bin\sumo-gui.exe" (
        set "SUMO_GUI=%SUMO_HOME%\bin\sumo-gui.exe"
    ) else (
        echo [ERROR] No se encontro sumo-gui. Verifica que Eclipse SUMO este instalado.
        pause
        exit /b 1
    )
)

echo Iniciando SUMO - Talca: Cruce Varoli, Subida Av. San Miguel y 8 Sur (fluido 0.25s/step)...
start "" "%SUMO_GUI%" -c "sumo_sim\talca_actual.sumocfg" --gui-settings-file "sumo_sim\talca_gui_settings.xml" --delay 30 --start
endlocal
