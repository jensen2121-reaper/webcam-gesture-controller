# 🖐️ AI 手勢無障礙簡報控制器 v2 (Webcam Gesture Presentation Controller)

> 免安裝、100% 本機推論、打開網址即用的瀏覽器端手勢簡報控制器。  
> 線上使用（GitHub Pages）：**https://jensen2121-reaper.github.io/webcam-gesture-controller/**

---

## ✨ 功能特色

### 1. 雙引擎 AI 手勢辨識
- **✋ MediaPipe Hands 手部骨架引擎（預設推薦）**：
  - **免訓練、人人打開網址就能用**，不受背景、衣服、光線影響。
  - 即時繪製 21 個手部關鍵點骨架。
  - 支援 **動態揮手翻頁**（向右揮手／向左揮手）、**食指比右／比左**、**👍 比讚**、**✊ 握拳**。
  - 內建 **🎯 食指虛擬雷射筆／聚光燈遮罩**，可即時在簡報上移動指向重點。
- **🧠 Teachable Machine 自訂影像模型**：
  - 保留專題預設 `./model/` 模型，也支援上傳本機三檔（`model.json`、`weights.bin`、`metadata.json`）或貼上任何雲端模型網址。
  - 自動置中裁切 224×224 正方形，確保與訓練畫面比例一致。

### 2. 防誤觸與講者把關機制
- **連續維持確認（Hold-to-Trigger）**：可調 0–1.2 秒，並附底部視覺進度條。
- **可調式信心門檻（50%–95%）與冷卻時間（0.5–3.0 秒）**。
- **自訂手勢動作對應**：可自由設定 👍 比讚 / ✊ 握拳 觸發「聚焦高亮」、「鎖定/解鎖手勢」、「黑屏專注」或「回到第 1 頁」。
- **單一共用 `AudioContext` 提示音 ＋ 一鍵靜音切換**。
- **偏好設定自動記憶（`localStorage`）**。

### 3. 完整簡報播放與講者工具
- **全螢幕簡報模式 ＋ 浮動迷你鏡頭（PiP）**：按 `F` 滿版投影，角落保留可收合手勢小視窗。
- **PDF.js 本機播放器**：自動適應視窗大小、預先渲染上下頁防閃爍、跳頁輸入框、縮放按鈕、支援中文 CMap，檔案絕不上傳。
- **Google 簡報嵌入網址自動轉換**：貼上 `/edit` 或 `/pub` 連結自動轉為 `/embed`。
- **演講計時器**（含目標分鐘數變色提醒）、**講者備忘稿**、**多攝影機裝置切換**、**手勢觸發紀錄與 CSV 匯出**。

### 4. 全域 PowerPoint / Canva 簡報筆橋接（Windows）
- 提供純 Python 標準庫撰寫的 [`desktop_bridge.py`](desktop_bridge.py)（使用 `ThreadingHTTPServer` 與 `Access-Control-Allow-Private-Network` 標頭，支援 `/next`、`/prev`、`/pagedown`、`/pageup`、`/space`、`/blackout`、`/start`、`/esc`、`/home`、`/end`、`/ping`）。
- 網頁預設**關閉**自動輪詢以避免 Console 錯誤；需要使用時執行 `start-desktop-bridge.cmd` 並在網頁右側開啟開關即可。

---

## ⌨️ 鍵盤快捷鍵

| 按鍵 | 功能 |
| :--- | :--- |
| `→` / `PageDown` / `Space` | 下一頁 |
| `←` / `PageUp` | 上一頁 |
| `Home` / `End` | 第一頁 / 最後一頁 |
| `F` | 進入 / 退出全螢幕簡報 |
| `L` | 鎖定 / 解鎖手勢偵測 |
| `B` | 黑屏 / 恢復畫面 |
| `M` | 靜音 / 開啟音效 |
| `S` | 顯示 / 隱藏講者備忘稿 |

---

## 🚀 本機執行

```powershell
python -m http.server 8000
```
開啟 `http://localhost:8000`，或直接雙擊 `run-app.cmd`。

---

## 📁 專案目錄結構

```text
├── index.html                 # 網站主頁面（含 Open Graph 與完整無障礙 UI）
├── css/styles.css             # 深色簡報主題、全螢幕舞台、PiP 與雷射筆樣式
├── js/
│   ├── slides.js              # 內建 6 頁專題簡報與講者備忘稿
│   ├── engines.js             # MediaPipe Hands 與 Teachable Machine 雙引擎
│   └── app.js                 # 主控制邏輯（PDF 快取、計時器、紀錄匯出、橋接）
├── assets/
│   ├── pdf.min.js             # 本機打包 PDF.js 主程式
│   └── pdf.worker.min.js      # 本機打包 PDF.js Worker
├── model/                     # 預設 Teachable Machine 模型檔
├── desktop_bridge.py          # Windows 系統級按鍵橋接服務 v2.0
├── start-desktop-bridge.cmd   # 一鍵啟動 PPT 橋接服務
├── run-app.cmd                # 一鍵啟動本機伺服器
├── midterm-report.md          # 期中專題報告（Markdown）
└── midterm-report.pdf         # 期中專題報告（PDF）
```

---

## 🔒 隱私與安全說明
- 所有攝影機影像與 PDF 投影片均在使用者**瀏覽器本機記憶體**中處理，**不會上傳至任何伺服器**。
- `desktop_bridge.py` 僅監聽本機迴環介面 `127.0.0.1`，並僅接受白名單按鍵指令。

## 📜 授權條款
MIT License.
