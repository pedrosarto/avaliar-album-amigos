@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   Avaliar Album com Amigos - Iniciando...
echo ============================================
echo.

REM Encerra qualquer servidor antigo preso na porta 8000
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":8000 " ^| findstr "LISTENING"') do (
    echo Encerrando servidor antigo na porta 8000 ^(PID %%a^)...
    taskkill /F /PID %%a >nul 2>&1
)
timeout /t 1 /nobreak >nul

echo Abrindo o servidor atualizado em http://localhost:8000
echo Para encerrar, feche esta janela ou aperte Ctrl+C.
echo.
start "" http://localhost:8000
python app.py
pause
