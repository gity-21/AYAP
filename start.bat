@echo off
rem ============================================================
rem  AYAP tek-tik baslatici
rem  - Python arar (Windows Store sahte "python"una düsmez)
rem  - venv yoksa veya tasima sonrasi bozulmussa yeniden kurar
rem  - Flask sunucusunu baslatir ve tarayiciyi acar
rem  Sunucusuz test icin:  set AYAP_NO_BROWSER=1  sonra start.bat
rem ============================================================
setlocal
cd /d "%~dp0"

rem ---- 1. Gercek bir Python bul ----
set PY=
python -c "print(1)" >nul 2>nul && set PY=python
if not defined PY (py -c "print(1)" >nul 2>nul && set PY=py)
if not defined PY (
  echo [HATA] Python bulunamadi.
  echo   1. https://www.python.org/downloads/ adresinden Python 3.12+ kurun
  echo   2. Kurulumda "Add python.exe to PATH" kutusunu isaretleyin
  echo   3. Bu dosyayi tekrar cift tiklayin
  pause
  exit /b 1
)

rem ---- 2. venv saglik kontrolu (baska PC'den kopyalandiysa yolu bozuktur) ----
if exist "venv\Scripts\python.exe" (
  "venv\Scripts\python.exe" -c "print(1)" >nul 2>nul
  if errorlevel 1 (
    echo [AYAP] venv baska bir bilgisayardan kopyalanmis/bozuk - yeniden olusturuluyor...
    rmdir /s /q venv
  )
)

rem ---- 3. Gerekirse kur ----
if not exist "venv\Scripts\python.exe" (
  echo [AYAP] Ilk calistirma: sanal ortam olusturuluyor, paketler indiriliyor...
  echo        ^(internet gerektirir, 1-2 dakika surebilir^)
  %PY% -m venv venv
  if errorlevel 1 goto :err
  "venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q Flask numpy opencv-python
  if errorlevel 1 goto :err
  echo [AYAP] Kurulum tamamlandi.
)

rem ---- 4. Calistir ----
echo [AYAP] Sunucu baslatiliyor: http://127.0.0.1:5000
echo        Kapatmak icin bu pencerede CTRL+C
if not defined AYAP_NO_BROWSER start "" cmd /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:5000"
"venv\Scripts\python.exe" app.py
goto :eof

:err
echo [HATA] Kurulum basarisiz. Internet baglantinizi ve Python surumunuzu (3.12+) kontrol edin.
pause
