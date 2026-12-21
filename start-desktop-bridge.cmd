@echo off
title AI Gesture Desktop Bridge v2.0 (PowerPoint / Canva / PDF)
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo ================================================================
echo    Starting AI Gesture Presentation Desktop Bridge v2.0...
echo    Supports: PowerPoint, Google Slides, Canva, Adobe PDF
echo ================================================================
echo.
python desktop_bridge.py
pause
