/**
 * js/app.js
 * AI 手勢無障礙簡報控制器 v2 - 主控制邏輯
 */
(function () {
  "use strict";

  const STORAGE_KEY = "gesture_presenter_settings_v2";
  const DEFAULT_SETTINGS = {
    engine: "mediapipe",      // "mediapipe" | "tm"
    threshold: 80,            // % (50-95)
    holdMs: 400,              // ms (0-1200)
    cooldownMs: 1500,         // ms (500-3000)
    swipeThreshold: 22,       // % of frame width (12-40)
    mirror: true,
    muted: false,
    laserEnabled: true,
    laserMode: "angle",       // "angle" | "absolute"
    laserStyle: "dot",        // "dot" | "spotlight"
    laserSensitivity: 1.8,    // 0.8 - 3.5
    laserSmooth: 60,          // 0 - 100
    thumbAction: "highlight", // highlight | lock | blackout | first | none
    fistAction: "lock",       // lock | blackout | highlight | first | none
    bridgeEnabled: false,
    bridgePort: 8765,
    timerTargetMin: 3,
    tmUrl: "./model/"
  };

  // Safe DOM helper
  const $ = (id) => document.getElementById(id);

  // State
  let settings = loadSettings();
  let currentSlideMode = "default"; // default | pdf | web
  let currentSlideIdx = 0;
  let isLocked = false;
  let isBlackout = false;
  let isRunning = false;
  let isCoolingDown = false;
  let cooldownEndAt = 0;
  let holdCandidate = null;
  let holdStartAt = 0;
  let selectedDeviceId = "";
  let currentStream = null;
  let rafId = null;

  // Engines
  const mpEngine = new window.GestureEngines.MediaPipeEngine();
  const tmEngine = new window.GestureEngines.TeachableMachineEngine();

  // Video & offscreen capture canvas
  const videoEl = document.createElement("video");
  videoEl.playsInline = true;
  videoEl.muted = true;
  const captureCanvas = document.createElement("canvas");
  const captureCtx = captureCanvas.getContext("2d");

  // Shared AudioContext (avoids hitting browser AudioContext limits)
  let audioCtx = null;

  // PDF.js state + cache
  let pdfDoc = null;
  let pdfPageNum = 1;
  let pdfZoomMode = "fit"; // "fit" | number
  let currentRenderTask = null;
  const pdfCache = new Map(); // key: `${page}_${scaleKey}` -> HTMLCanvasElement
  let resizeTimer = null;

  // Timer state
  let timerSeconds = 0;
  let timerInterval = null;
  let timerRunning = false;

  // Bridge state
  let bridgeConnected = false;
  let bridgePollTimer = null;

  // Event log state
  const eventLogs = [];
  const MAX_LOGS = 200;

  // ---------------------------------------------------------------- Settings
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // ignore storage quota errors
    }
  }

  function applySettingsToUI() {
    $("threshold-slider").value = settings.threshold;
    $("threshold-val").textContent = settings.threshold + "%";

    $("hold-slider").value = settings.holdMs;
    $("hold-val").textContent = settings.holdMs === 0 ? "即時" : (settings.holdMs / 1000).toFixed(2) + "s";

    $("cooldown-slider").value = settings.cooldownMs;
    $("cooldown-val").textContent = (settings.cooldownMs / 1000).toFixed(1) + "s";

    $("swipe-slider").value = settings.swipeThreshold;
    $("swipe-val").textContent = settings.swipeThreshold + "%";

    $("thumb-action").value = settings.thumbAction;
    $("fist-action").value = settings.fistAction;
    $("laser-toggle").checked = settings.laserEnabled;
    $("laser-mode").value = settings.laserMode;
    $("laser-style").value = settings.laserStyle;
    $("laser-sens-slider").value = settings.laserSensitivity;
    $("laser-sens-val").textContent = Number(settings.laserSensitivity).toFixed(1) + "x";
    $("laser-smooth-slider").value = settings.laserSmooth;
    $("laser-smooth-val").textContent = settings.laserSmooth + "%";
    $("bridge-toggle").checked = settings.bridgeEnabled;
    $("model-url").value = settings.tmUrl || "./model/";
    $("timer-target").value = settings.timerTargetMin;

    updateMuteUI();
    updateMirrorUI();
    updateLockUI();
    updateEngineUI();
  }

  // ---------------------------------------------------------------- Audio
  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(kind) {
    if (settings.muted) return;
    try {
      const ctx = ensureAudioContext();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const freqMap = {
        next: 660,
        prev: 520,
        action: 780,
        lock: 360,
        unlock: 600
      };
      osc.type = "sine";
      osc.frequency.value = freqMap[kind] || 640;
      const now = ctx.currentTime;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.075, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.14);
    } catch {
      // audio feedback is optional
    }
  }

  function updateMuteUI() {
    const btn = $("mute-btn");
    btn.textContent = settings.muted ? "🔇 靜音" : "🔊 音效";
    btn.classList.toggle("btn-secondary", settings.muted);
    btn.classList.toggle("btn-ghost", !settings.muted);
  }

  function toggleMute() {
    settings.muted = !settings.muted;
    saveSettings();
    updateMuteUI();
    if (!settings.muted) playTone("action");
  }

  // ---------------------------------------------------------------- Feedback & Status
  function setBanner(text, variant) {
    const banner = $("trigger-status");
    const label = $("trigger-text");
    label.textContent = text;
    banner.classList.remove("flash", "locked");
    if (variant === "flash") {
      banner.classList.add("flash");
      setTimeout(() => {
        if (!isLocked) banner.classList.remove("flash");
      }, 480);
    } else if (variant === "locked") {
      banner.classList.add("locked");
    }
    const pipStatus = $("pip-status");
    if (pipStatus) pipStatus.textContent = text;
  }

  function setHoldProgress(pct) {
    const fill = $("hold-progress-fill");
    if (fill) fill.style.width = Math.max(0, Math.min(100, pct * 100)) + "%";
  }

  function highlightStage() {
    const stage = $("stage-wrapper");
    stage.classList.add("highlighted");
    playTone("action");
    setBanner("👍 聚焦高亮 (Highlight)", "flash");
    setTimeout(() => stage.classList.remove("highlighted"), 1000);
  }

  function toggleBlackout(forceState) {
    isBlackout = typeof forceState === "boolean" ? forceState : !isBlackout;
    $("blackout-overlay").classList.toggle("show", isBlackout);
    const btn = $("blackout-btn");
    btn.textContent = isBlackout ? "☀️ 恢復畫面 (B)" : "⬛ 黑屏 (B)";
    sendBridgeCommand("blackout");
    setBanner(isBlackout ? "⬛ 已進入黑屏模式（按 B 或揮手恢復）" : "☀️ 已恢復簡報畫面", "flash");
    playTone("action");
  }

  function toggleLock(forceState) {
    isLocked = typeof forceState === "boolean" ? forceState : !isLocked;
    holdCandidate = null;
    holdStartAt = 0;
    setHoldProgress(0);
    updateLockUI();
    playTone(isLocked ? "lock" : "unlock");
    setBanner(
      isLocked ? "🔒 手勢已鎖定（自由講解中，按 L 或比解鎖手勢恢復）" : "🔓 手勢已解鎖，可繼續隔空操作",
      isLocked ? "locked" : "flash"
    );
  }

  function updateLockUI() {
    const btn = $("lock-btn");
    btn.textContent = isLocked ? "🔒 已鎖定 (L)" : "🔓 鎖定手勢 (L)";
    btn.classList.toggle("locked-on", isLocked);
    btn.classList.toggle("btn-ghost", !isLocked);
  }

  function updateMirrorUI() {
    const btn = $("flip-btn");
    btn.textContent = settings.mirror ? "🔁 鏡像: 開" : "🔁 鏡像: 關";
  }

  // ---------------------------------------------------------------- Event Log
  function getCurrentPageLabel() {
    if (currentSlideMode === "default") return `${currentSlideIdx + 1}/${window.DEFAULT_SLIDES.length}`;
    if (currentSlideMode === "pdf") return pdfDoc ? `PDF ${pdfPageNum}/${pdfDoc.numPages}` : "PDF";
    return "Web";
  }

  function recordEvent(gestureLabel, confidence, actionName) {
    const time = new Date().toLocaleTimeString("zh-TW", { hour12: false });
    const engineLabel = settings.engine === "mediapipe" ? "MediaPipe" : "TM";
    const entry = {
      time,
      engine: engineLabel,
      gesture: gestureLabel,
      confidence: Math.round(confidence * 100),
      action: actionName,
      page: getCurrentPageLabel()
    };
    eventLogs.unshift(entry);
    if (eventLogs.length > MAX_LOGS) eventLogs.pop();
    renderEventLog();
  }

  function renderEventLog() {
    const tbody = $("log-tbody");
    tbody.innerHTML = "";
    if (eventLogs.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.style.color = "var(--muted)";
      td.style.textAlign = "center";
      td.textContent = "尚無手勢觸發紀錄";
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const item of eventLogs.slice(0, 60)) {
        const tr = document.createElement("tr");
        [item.time, item.engine, item.gesture, item.confidence + "%", item.action].forEach((val) => {
          const td = document.createElement("td");
          td.textContent = val;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
    }
    $("log-total").textContent = eventLogs.length;
    if (eventLogs.length > 0) {
      const avg = Math.round(eventLogs.reduce((s, e) => s + e.confidence, 0) / eventLogs.length);
      $("log-avg").textContent = avg + "%";
    } else {
      $("log-avg").textContent = "-";
    }
  }

  function clearEventLog() {
    eventLogs.length = 0;
    renderEventLog();
  }

  function exportEventLogCsv() {
    if (eventLogs.length === 0) {
      alert("目前沒有紀錄可匯出。");
      return;
    }
    const header = ["時間", "引擎", "手勢", "信心度(%)", "動作", "頁次"];
    const rows = eventLogs.map((e) => [e.time, e.engine, e.gesture, e.confidence, e.action, e.page]);
    const csv = "\uFEFF" + [header, ...rows]
      .map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gesture-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------------------------------------------------------------- Slides (Default)
  function updateDefaultSlide() {
    const s = window.DEFAULT_SLIDES[currentSlideIdx];
    $("slide-num").textContent = s.num;
    $("slide-title").textContent = s.title;
    $("slide-content").innerHTML = s.content;
    $("notes-content").textContent = s.notes || "本頁無備忘稿。";
  }

  function nextSlide(source = "manual", gestureLabel = "Manual", confidence = 1) {
    if (isBlackout) {
      toggleBlackout(false);
      return;
    }
    sendBridgeCommand("next");
    if (currentSlideMode === "default") {
      if (currentSlideIdx < window.DEFAULT_SLIDES.length - 1) {
        currentSlideIdx++;
        updateDefaultSlide();
      }
      setBanner(`👉 下一頁 (${currentSlideIdx + 1}/${window.DEFAULT_SLIDES.length})`, "flash");
    } else if (currentSlideMode === "pdf") {
      nextPDFPage();
      setBanner(`👉 PDF 第 ${pdfPageNum}/${pdfDoc ? pdfDoc.numPages : "?"} 頁`, "flash");
    } else {
      setBanner("👉 已傳送下一頁指令 (Next)", "flash");
    }
    playTone("next");
    if (source === "gesture") recordEvent(gestureLabel, confidence, "下一頁");
  }

  function prevSlide(source = "manual", gestureLabel = "Manual", confidence = 1) {
    if (isBlackout) {
      toggleBlackout(false);
      return;
    }
    sendBridgeCommand("prev");
    if (currentSlideMode === "default") {
      if (currentSlideIdx > 0) {
        currentSlideIdx--;
        updateDefaultSlide();
      }
      setBanner(`👈 上一頁 (${currentSlideIdx + 1}/${window.DEFAULT_SLIDES.length})`, "flash");
    } else if (currentSlideMode === "pdf") {
      prevPDFPage();
      setBanner(`👈 PDF 第 ${pdfPageNum}/${pdfDoc ? pdfDoc.numPages : "?"} 頁`, "flash");
    } else {
      setBanner("👈 已傳送上一頁指令 (Prev)", "flash");
    }
    playTone("prev");
    if (source === "gesture") recordEvent(gestureLabel, confidence, "上一頁");
  }

  function firstSlide(source = "manual", gestureLabel = "Manual", confidence = 1) {
    sendBridgeCommand("home");
    if (currentSlideMode === "default") {
      currentSlideIdx = 0;
      updateDefaultSlide();
    } else if (currentSlideMode === "pdf" && pdfDoc) {
      renderPDFPage(1);
    }
    setBanner("⏮ 已回到第 1 頁", "flash");
    playTone("action");
    if (source === "gesture") recordEvent(gestureLabel, confidence, "回第 1 頁");
  }

  function lastSlide() {
    sendBridgeCommand("end");
    if (currentSlideMode === "default") {
      currentSlideIdx = window.DEFAULT_SLIDES.length - 1;
      updateDefaultSlide();
    } else if (currentSlideMode === "pdf" && pdfDoc) {
      renderPDFPage(pdfDoc.numPages);
    }
    setBanner("⏭ 已跳至最後一頁", "flash");
    playTone("action");
  }

  function runMappedAction(actionName, gestureLabel, confidence) {
    if (actionName === "none") return false;
    if (actionName === "highlight") {
      highlightStage();
      recordEvent(gestureLabel, confidence, "聚焦高亮");
      return true;
    }
    if (actionName === "lock") {
      toggleLock();
      recordEvent(gestureLabel, confidence, isLocked ? "鎖定手勢" : "解鎖手勢");
      return true;
    }
    if (actionName === "blackout") {
      toggleBlackout();
      recordEvent(gestureLabel, confidence, isBlackout ? "黑屏" : "恢復畫面");
      return true;
    }
    if (actionName === "first") {
      firstSlide("gesture", gestureLabel, confidence);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- Source Switching
  function switchSlideMode(mode) {
    currentSlideMode = mode;
    $("tab-default").classList.toggle("active-tab", mode === "default");
    $("tab-default").classList.toggle("btn-secondary", mode !== "default");
    $("tab-web").classList.toggle("active-tab", mode === "web");
    $("tab-web").classList.toggle("btn-secondary", mode !== "web");
    $("tab-pdf").classList.toggle("active-tab", mode === "pdf");
    $("tab-pdf").classList.toggle("btn-secondary", mode !== "pdf");

    $("default-hint").classList.toggle("hidden", mode !== "default");
    $("web-inputs").classList.toggle("hidden", mode !== "web");
    $("pdf-inputs").classList.toggle("hidden", mode !== "pdf");

    $("current-slide").classList.toggle("hidden", mode !== "default");
    $("pdf-render-box").classList.toggle("hidden", mode !== "pdf");
    $("external-slide-box").classList.toggle("hidden", mode !== "web");

    if (mode === "pdf" && pdfDoc) {
      setTimeout(() => renderPDFPage(pdfPageNum), 60);
    }
  }

  function convertToEmbedUrl(raw) {
    const url = raw.trim();
    if (!url) return "";
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("網址必須以 https:// 或 http:// 開頭。");
    }
    // Auto-convert Google Slides regular share/edit link to embed link
    const gsMatch = url.match(/docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]+)/);
    if (gsMatch && !url.includes("/d/e/")) {
      return `https://docs.google.com/presentation/d/${gsMatch[1]}/embed?start=false&loop=false&delayms=3000`;
    }
    if (url.includes("docs.google.com/presentation/d/e/") && url.includes("/pub")) {
      return url.replace("/pub", "/embed");
    }
    return url;
  }

  function loadWebSlide() {
    const raw = $("web-slide-url").value.trim();
    if (!raw) return;
    try {
      const embedUrl = convertToEmbedUrl(raw);
      $("web-slide-url").value = embedUrl;
      $("external-frame").src = embedUrl;
      if (/canva\.com/i.test(embedUrl)) {
        setBanner("⚠️ Canva 阻擋嵌入，建議改用 PDF 或 PPT 橋接模式", "flash");
      } else {
        setBanner("🌐 已載入線上簡報（註：外部網站建議搭配本機橋接翻頁）", "flash");
      }
    } catch (err) {
      alert(err.message);
    }
  }

  // ---------------------------------------------------------------- PDF.js Player (Auto-fit + Cache)
  function loadCustomPDF(files) {
    if (!files || !files[0]) return;
    const file = files[0];
    $("pdf-page-total").textContent = "...";
    $("pdf-empty").textContent = "⏳ 正在解析 PDF 檔案...";
    $("pdf-empty").classList.remove("hidden");
    $("pdf-canvas").classList.add("hidden");

    const reader = new FileReader();
    reader.onload = function (e) {
      if (!window.pdfjsLib) {
        $("pdf-empty").textContent = "❌ PDF 模組尚未載入，請重新整理頁面。";
        return;
      }
      const data = new Uint8Array(e.target.result);
      window.pdfjsLib.getDocument({
        data,
        cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
        cMapPacked: true
      }).promise.then((pdf) => {
        pdfDoc = pdf;
        pdfPageNum = 1;
        pdfCache.clear();
        $("pdf-page-total").textContent = `/ ${pdf.numPages} 頁`;
        $("pdf-jump-input").max = pdf.numPages;
        $("pdf-jump-input").value = 1;
        $("pdf-empty").classList.add("hidden");
        $("pdf-canvas").classList.remove("hidden");
        renderPDFPage(1);
        setBanner(`📄 已載入 PDF（共 ${pdf.numPages} 頁）`, "flash");
      }).catch((err) => {
        console.error("PDF load error:", err);
        $("pdf-empty").textContent = "❌ PDF 解析失敗：" + err.message;
      });
    };
    reader.readAsArrayBuffer(file);
  }

  function computePdfScale(page) {
    if (typeof pdfZoomMode === "number") return pdfZoomMode;
    const viewport = $("pdf-viewport");
    const rect = viewport.getBoundingClientRect();
    const availW = Math.max(240, rect.width - 28);
    const availH = Math.max(200, rect.height - 28);
    const base = page.getViewport({ scale: 1 });
    return Math.min(availW / base.width, availH / base.height);
  }

  function getCacheKey(num, scale) {
    return `${num}_${scale.toFixed(2)}`;
  }

  async function renderPageToOffscreen(num, scale) {
    const key = getCacheKey(num, scale);
    if (pdfCache.has(key)) return pdfCache.get(key);
    const page = await pdfDoc.getPage(num);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale });
    const off = document.createElement("canvas");
    off.width = Math.round(vp.width * dpr);
    off.height = Math.round(vp.height * dpr);
    off.style.width = Math.round(vp.width) + "px";
    off.style.height = Math.round(vp.height) + "px";
    const ctx = off.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    // Keep cache small
    if (pdfCache.size > 6) {
      const firstKey = pdfCache.keys().next().value;
      pdfCache.delete(firstKey);
    }
    pdfCache.set(key, off);
    return off;
  }

  function preRenderAdjacent(num, scale) {
    [num + 1, num - 1].forEach((target) => {
      if (pdfDoc && target >= 1 && target <= pdfDoc.numPages) {
        renderPageToOffscreen(target, scale).catch(() => {});
      }
    });
  }

  async function renderPDFPage(num) {
    if (!pdfDoc) return;
    const clamped = Math.max(1, Math.min(pdfDoc.numPages, num));
    pdfPageNum = clamped;
    $("pdf-jump-input").value = clamped;
    $("pdf-zoom-label").textContent = pdfZoomMode === "fit" ? "適應" : Math.round(pdfZoomMode * 100) + "%";

    try {
      const page = await pdfDoc.getPage(clamped);
      const scale = computePdfScale(page);
      const cacheKey = getCacheKey(clamped, scale);
      const canvas = $("pdf-canvas");

      if (pdfCache.has(cacheKey)) {
        const cached = pdfCache.get(cacheKey);
        canvas.width = cached.width;
        canvas.height = cached.height;
        canvas.style.width = cached.style.width;
        canvas.style.height = cached.style.height;
        canvas.getContext("2d").drawImage(cached, 0, 0);
        preRenderAdjacent(clamped, scale);
        return;
      }

      if (currentRenderTask) {
        currentRenderTask.cancel();
        currentRenderTask = null;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width * dpr);
      canvas.height = Math.round(vp.height * dpr);
      canvas.style.width = Math.round(vp.width) + "px";
      canvas.style.height = Math.round(vp.height) + "px";
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      currentRenderTask = page.render({ canvasContext: ctx, viewport: vp });
      await currentRenderTask.promise;
      currentRenderTask = null;

      // Cache rendered frame
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      copy.style.width = canvas.style.width;
      copy.style.height = canvas.style.height;
      copy.getContext("2d").drawImage(canvas, 0, 0);
      pdfCache.set(cacheKey, copy);
      if (pdfCache.size > 6) pdfCache.delete(pdfCache.keys().next().value);

      preRenderAdjacent(clamped, scale);
    } catch (err) {
      if (err && err.name !== "RenderingCancelledException") {
        console.error("PDF render error:", err);
      }
      currentRenderTask = null;
    }
  }

  function nextPDFPage() {
    if (pdfDoc && pdfPageNum < pdfDoc.numPages) renderPDFPage(pdfPageNum + 1);
  }

  function prevPDFPage() {
    if (pdfDoc && pdfPageNum > 1) renderPDFPage(pdfPageNum - 1);
  }

  function zoomPDF(delta) {
    if (!pdfDoc) return;
    if (delta === "fit") {
      pdfZoomMode = "fit";
    } else {
      const base = typeof pdfZoomMode === "number" ? pdfZoomMode : 1.0;
      pdfZoomMode = Math.max(0.5, Math.min(2.5, +(base + delta).toFixed(2)));
    }
    pdfCache.clear();
    renderPDFPage(pdfPageNum);
  }

  // ---------------------------------------------------------------- Fullscreen & PiP
  function toggleFullscreen() {
    const stage = $("stage-wrapper");
    if (!document.fullscreenElement) {
      if (stage.requestFullscreen) {
        stage.requestFullscreen().catch((err) => {
          alert("無法進入全螢幕：" + err.message);
        });
      }
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  function onFullscreenChange() {
    const isFs = !!document.fullscreenElement;
    $("fs-btn").textContent = isFs ? "🗗 退出全螢幕 (F)" : "⛶ 全螢幕簡報 (F)";
    if (currentSlideMode === "pdf" && pdfDoc && pdfZoomMode === "fit") {
      setTimeout(() => renderPDFPage(pdfPageNum), 120);
    }
  }

  // ---------------------------------------------------------------- Virtual Laser Pointer
  function updateLaserPointer(point, calibrating = false) {
    const dot = $("laser-dot");
    if (!settings.laserEnabled || !point || isBlackout) {
      dot.style.display = "none";
      return;
    }
    const stage = $("stage-wrapper");
    const w = stage.clientWidth || 1;
    const h = stage.clientHeight || 1;
    const px = Math.max(0, Math.min(w, point.x * w));
    const py = Math.max(0, Math.min(h, point.y * h));
    dot.style.display = "block";
    dot.classList.toggle("spotlight", settings.laserStyle === "spotlight");
    dot.classList.toggle("calibrating", !!calibrating);
    dot.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
  }

  function recalibrateLaser() {
    mpEngine.resetLaserBaseline();
    playTone("action");
    setBanner("🎯 已清除食指基準，請對準螢幕中央伸出食指重新鎖定", "flash");
  }

  // ---------------------------------------------------------------- Presentation Timer
  function renderTimer() {
    const m = String(Math.floor(timerSeconds / 60)).padStart(2, "0");
    const s = String(timerSeconds % 60).padStart(2, "0");
    const el = $("timer-display");
    el.textContent = `${m}:${s}`;
    const targetSec = Math.max(1, settings.timerTargetMin) * 60;
    el.classList.toggle("warn", timerSeconds >= targetSec * 0.8 && timerSeconds < targetSec);
    el.classList.toggle("over", timerSeconds >= targetSec);
  }

  function toggleTimer() {
    if (timerRunning) {
      clearInterval(timerInterval);
      timerRunning = false;
      $("timer-toggle-btn").textContent = "▶";
    } else {
      timerRunning = true;
      $("timer-toggle-btn").textContent = "⏸";
      timerInterval = setInterval(() => {
        timerSeconds++;
        renderTimer();
      }, 1000);
    }
  }

  function resetTimer() {
    clearInterval(timerInterval);
    timerRunning = false;
    timerSeconds = 0;
    $("timer-toggle-btn").textContent = "▶";
    renderTimer();
  }

  // ---------------------------------------------------------------- Desktop Bridge
  function setBridgeUI(state, text) {
    const pill = $("bridge-status-pill");
    const detail = $("bridge-detail");
    pill.textContent = text;
    pill.classList.remove("ok", "warn", "off", "danger");
    pill.classList.add(state);
    if (detail) detail.textContent = text;
  }

  async function checkDesktopBridge() {
    if (!settings.bridgeEnabled) {
      bridgeConnected = false;
      setBridgeUI("off", "🖥️ PPT 橋接：未啟用");
      return;
    }
    const start = performance.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1800);
      const res = await fetch(`http://127.0.0.1:${settings.bridgePort}/ping`, {
        mode: "cors",
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (res.ok) {
        const ms = Math.round(performance.now() - start);
        bridgeConnected = true;
        setBridgeUI("ok", `🖥️ PPT 橋接：已連線 (${ms}ms)`);
        return;
      }
    } catch {
      // Expected if desktop_bridge.py is not running or blocked by browser PNA
    }
    bridgeConnected = false;
    setBridgeUI("warn", "🖥️ PPT 橋接：找不到本機程式");
  }

  function updateBridgePolling() {
    clearInterval(bridgePollTimer);
    bridgePollTimer = null;
    if (settings.bridgeEnabled) {
      checkDesktopBridge();
      bridgePollTimer = setInterval(checkDesktopBridge, 3500);
    } else {
      bridgeConnected = false;
      setBridgeUI("off", "🖥️ PPT 橋接：未啟用");
    }
  }

  function sendBridgeCommand(cmd) {
    if (!settings.bridgeEnabled || !bridgeConnected) return;
    fetch(`http://127.0.0.1:${settings.bridgePort}/${cmd}`, { mode: "cors" }).catch(() => {});
  }

  // ---------------------------------------------------------------- Camera Devices
  async function populateCameraList() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === "videoinput");
      const sel = $("camera-select");
      sel.innerHTML = "";
      if (cams.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "找不到攝影機裝置";
        sel.appendChild(opt);
        return;
      }
      cams.forEach((cam, idx) => {
        const opt = document.createElement("option");
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `攝影機 ${idx + 1}`;
        if (cam.deviceId === selectedDeviceId) opt.selected = true;
        sel.appendChild(opt);
      });
      if (!selectedDeviceId && cams[0]) selectedDeviceId = cams[0].deviceId;
    } catch (err) {
      console.warn("enumerateDevices failed:", err);
    }
  }

  // ---------------------------------------------------------------- Engine UI & Switching
  function updateEngineUI() {
    const isMp = settings.engine === "mediapipe";
    $("engine-tab-mp").classList.toggle("active", isMp);
    $("engine-tab-tm").classList.toggle("active", !isMp);
    $("mp-settings-panel").classList.toggle("hidden", !isMp);
    $("tm-settings-panel").classList.toggle("hidden", isMp);
    $("engine-badge").textContent = isMp ? "✋ MediaPipe Hands (免訓練)" : "🧠 Teachable Machine";
  }

  async function switchEngine(engineName) {
    settings.engine = engineName;
    saveSettings();
    holdCandidate = null;
    holdStartAt = 0;
    setHoldProgress(0);
    updateLaserPointer(null);
    mpEngine.resetMotion();
    updateEngineUI();
    $("class-bars").innerHTML = '<div class="hint-text">等待下一幀辨識...</div>';

    if (isRunning) {
      await ensureActiveEngineReady();
    }
  }

  async function ensureActiveEngineReady() {
    const statusText = $("cam-status");
    if (settings.engine === "mediapipe") {
      await mpEngine.init((msg) => {
        statusText.textContent = msg;
      });
      statusText.textContent = "MediaPipe 辨識中";
      statusText.style.color = "#34d399";
    } else {
      if (!tmEngine.model) {
        statusText.textContent = "載入 TM 模型中...";
        try {
          const labels = await tmEngine.loadFromUrl(settings.tmUrl || "./model/");
          $("local-model-msg").textContent = `✅ 已載入模型（${labels.length} 類）：${tmEngine.sourceDesc}`;
          $("local-model-msg").style.color = "#34d399";
        } catch (err) {
          $("local-model-msg").textContent = `⚠️ 預設網址載入失敗：${err.message}，請改用下方本機三檔上傳。`;
          $("local-model-msg").style.color = "#fbbf24";
        }
      }
      statusText.textContent = tmEngine.model ? "TM 模型辨識中" : "等待 TM 模型";
      statusText.style.color = tmEngine.model ? "#34d399" : "#fbbf24";
    }
  }

  async function loadTmLocalFiles(fileList) {
    const msg = $("local-model-msg");
    try {
      msg.textContent = "正在載入本機模型檔案...";
      msg.style.color = "#60a5fa";
      const labels = await tmEngine.loadFromFiles(fileList);
      msg.textContent = `✅ 本機模型載入成功！類別：${labels.join("、")}`;
      msg.style.color = "#34d399";
      settings.engine = "tm";
      saveSettings();
      updateEngineUI();
      if (!isRunning) {
        await startCamera();
      } else {
        $("cam-status").textContent = "TM 模型辨識中";
        $("cam-status").style.color = "#34d399";
      }
    } catch (err) {
      msg.textContent = "❌ " + err.message;
      msg.style.color = "#f87171";
    }
  }

  async function loadTmFromUrl() {
    const url = $("model-url").value.trim();
    const msg = $("local-model-msg");
    try {
      msg.textContent = "正在從網址載入模型...";
      msg.style.color = "#60a5fa";
      const labels = await tmEngine.loadFromUrl(url);
      settings.tmUrl = url;
      settings.engine = "tm";
      saveSettings();
      updateEngineUI();
      msg.textContent = `✅ 模型載入成功！類別：${labels.join("、")}`;
      msg.style.color = "#34d399";
      if (!isRunning) await startCamera();
    } catch (err) {
      msg.textContent = "❌ 載入失敗：" + err.message;
      msg.style.color = "#f87171";
    }
  }

  // ---------------------------------------------------------------- Prediction Bars
  function renderBars(bars, thresholdFrac) {
    const container = $("class-bars");
    if (!bars || bars.length === 0) return;

    // Rebuild only if label count changed
    if (container.dataset.count !== String(bars.length)) {
      container.innerHTML = "";
      container.dataset.count = String(bars.length);
      bars.forEach((_, idx) => {
        const item = document.createElement("div");
        item.className = "pred-item";
        const header = document.createElement("div");
        header.className = "pred-header";
        const nameEl = document.createElement("span");
        nameEl.id = `bar-name-${idx}`;
        const valEl = document.createElement("span");
        valEl.id = `bar-val-${idx}`;
        header.appendChild(nameEl);
        header.appendChild(valEl);

        const bg = document.createElement("div");
        bg.className = "bar-bg";
        const fill = document.createElement("div");
        fill.className = "bar-fill";
        fill.id = `bar-fill-${idx}`;
        bg.appendChild(fill);

        item.appendChild(header);
        item.appendChild(bg);
        container.appendChild(item);
      });
    }

    bars.forEach((b, idx) => {
      const pct = Math.round(b.prob * 100);
      const nameEl = $(`bar-name-${idx}`);
      const valEl = $(`bar-val-${idx}`);
      const fillEl = $(`bar-fill-${idx}`);
      if (nameEl) nameEl.textContent = b.label;
      if (valEl) valEl.textContent = pct + "%";
      if (fillEl) {
        fillEl.style.width = pct + "%";
        fillEl.classList.toggle("active", b.prob >= thresholdFrac);
      }
    });
  }

  // ---------------------------------------------------------------- Gesture Decision Engine
  function startCooldown() {
    isCoolingDown = true;
    cooldownEndAt = performance.now() + settings.cooldownMs;
    holdCandidate = null;
    holdStartAt = 0;
    setHoldProgress(0);
  }

  function executeIntent(intent, label, confidence) {
    if (intent === "next") {
      if (!isLocked) nextSlide("gesture", label, confidence);
    } else if (intent === "prev") {
      if (!isLocked) prevSlide("gesture", label, confidence);
    } else if (intent === "thumbs_up") {
      if (isLocked && settings.thumbAction === "lock") {
        runMappedAction("lock", label, confidence);
      } else if (!isLocked) {
        runMappedAction(settings.thumbAction, label, confidence);
      }
    } else if (intent === "fist") {
      if (isLocked && settings.fistAction === "lock") {
        runMappedAction("lock", label, confidence);
      } else if (!isLocked) {
        runMappedAction(settings.fistAction, label, confidence);
      }
    }
  }

  function processDetection(result) {
    if (!result) return;
    const now = performance.now();
    const thresholdFrac = settings.threshold / 100;

    // Update live gesture chip on camera
    const chip = $("cam-gesture-chip");
    if (result.confidence > 0.35 || result.laserPoint) {
      chip.textContent = result.label;
      chip.classList.add("show");
    } else {
      chip.classList.remove("show");
    }

    // Update prediction bars
    renderBars(result.bars, thresholdFrac);

    // Update virtual laser pointer (MediaPipe only)
    updateLaserPointer(
      settings.engine === "mediapipe" && !isLocked ? result.laserPoint : null,
      result.laserCalibrating
    );

    // Update cooldown timer text
    if (isCoolingDown) {
      const remainMs = cooldownEndAt - now;
      if (remainMs <= 0) {
        isCoolingDown = false;
        $("cooldown-timer").textContent = "";
      } else {
        $("cooldown-timer").textContent = `冷卻 ${(remainMs / 1000).toFixed(1)}s`;
        return;
      }
    }

    const actionable = ["next", "prev", "thumbs_up", "fist"].includes(result.intent);
    if (!actionable || result.confidence < thresholdFrac) {
      holdCandidate = null;
      holdStartAt = 0;
      setHoldProgress(0);
      return;
    }

    // If locked, only allow the gesture mapped to "lock" (so user can unlock hands-free!)
    if (isLocked) {
      const canUnlock =
        (result.intent === "thumbs_up" && settings.thumbAction === "lock") ||
        (result.intent === "fist" && settings.fistAction === "lock");
      if (!canUnlock) {
        holdCandidate = null;
        holdStartAt = 0;
        setHoldProgress(0);
        return;
      }
    }

    // Dynamic swipe triggers immediately without hold delay
    if (result.isDynamicSwipe || settings.holdMs === 0) {
      executeIntent(result.intent, result.label, result.confidence);
      startCooldown();
      return;
    }

    // Hold-to-Trigger for static poses
    if (holdCandidate !== result.intent) {
      holdCandidate = result.intent;
      holdStartAt = now;
      setHoldProgress(0.08);
      return;
    }

    const elapsed = now - holdStartAt;
    setHoldProgress(elapsed / settings.holdMs);
    if (elapsed >= settings.holdMs) {
      executeIntent(result.intent, result.label, result.confidence);
      startCooldown();
    }
  }

  // ---------------------------------------------------------------- Camera Loop
  async function startCamera() {
    ensureAudioContext();
    const statusText = $("cam-status");
    const hint = $("cam-hint");
    try {
      statusText.textContent = "開啟鏡頭中...";
      statusText.style.color = "#60a5fa";
      hint.classList.add("hidden");

      if (currentStream) {
        currentStream.getTracks().forEach((t) => t.stop());
      }

      const constraints = {
        video: selectedDeviceId
          ? { deviceId: { exact: selectedDeviceId }, width: { ideal: 640 }, height: { ideal: 480 } }
          : { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      };
      currentStream = await navigator.mediaDevices.getUserMedia(constraints);
      videoEl.srcObject = currentStream;
      await videoEl.play();

      await populateCameraList();
      await ensureActiveEngineReady();

      isRunning = true;
      $("start-btn").classList.add("hidden");
      $("stop-btn").classList.remove("hidden");
      setBanner("狀態：辨識運作中（可對鏡頭比手勢）", "");

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(frameLoop);
    } catch (err) {
      console.error("Camera start error:", err);
      hint.classList.remove("hidden");
      hint.textContent = "❌ 無法開啟攝影機：" + err.message;
      statusText.textContent = "鏡頭錯誤";
      statusText.style.color = "#f87171";
      isRunning = false;
    }
  }

  function stopCamera() {
    isRunning = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (currentStream) {
      currentStream.getTracks().forEach((t) => t.stop());
      currentStream = null;
    }
    videoEl.srcObject = null;
    updateLaserPointer(null);
    setHoldProgress(0);
    $("cam-gesture-chip").classList.remove("show");
    $("start-btn").classList.remove("hidden");
    $("stop-btn").classList.add("hidden");
    $("cam-hint").classList.remove("hidden");
    $("cam-hint").textContent = "點擊「啟動攝影機」開始隔空手勢辨識";
    $("cam-status").textContent = "已停止";
    $("cam-status").style.color = "#94a3b8";
  }

  async function frameLoop() {
    if (!isRunning) return;
    if (videoEl.readyState >= 2) {
      const vw = videoEl.videoWidth || 640;
      const vh = videoEl.videoHeight || 480;
      if (captureCanvas.width !== vw || captureCanvas.height !== vh) {
        captureCanvas.width = vw;
        captureCanvas.height = vh;
      }

      captureCtx.save();
      if (settings.mirror) {
        captureCtx.translate(vw, 0);
        captureCtx.scale(-1, 1);
      }
      captureCtx.drawImage(videoEl, 0, 0, vw, vh);
      captureCtx.restore();

      // Run active engine
      let result = null;
      if (settings.engine === "mediapipe" && mpEngine.ready) {
        result = await mpEngine.detect(captureCanvas, {
          laserEnabled: settings.laserEnabled,
          laserMode: settings.laserMode,
          laserSensitivity: settings.laserSensitivity,
          laserSmooth: settings.laserSmooth,
          swipeThreshold: settings.swipeThreshold / 100
        });
      } else if (settings.engine === "tm" && tmEngine.model) {
        result = await tmEngine.detect(captureCanvas);
      }

      // Draw preview canvas
      const preview = $("preview-canvas");
      if (preview.width !== vw || preview.height !== vh) {
        preview.width = vw;
        preview.height = vh;
      }
      const pCtx = preview.getContext("2d");
      pCtx.drawImage(captureCanvas, 0, 0, vw, vh);
      if (result && result.landmarks) {
        mpEngine.drawOverlay(pCtx, vw, vh, result.landmarks);
      }

      // Mirror preview to fullscreen Mini PiP when in fullscreen
      if (document.fullscreenElement) {
        const pip = $("pip-canvas");
        if (pip) {
          if (pip.width !== 240 || pip.height !== 180) {
            pip.width = 240;
            pip.height = 180;
          }
          pip.getContext("2d").drawImage(preview, 0, 0, 240, 180);
        }
      }

      processDetection(result);
    }
    if (isRunning) {
      rafId = requestAnimationFrame(frameLoop);
    }
  }

  // ---------------------------------------------------------------- Bind Events
  function bindEvents() {
    // Source tabs
    $("tab-default").addEventListener("click", () => switchSlideMode("default"));
    $("tab-web").addEventListener("click", () => switchSlideMode("web"));
    $("tab-pdf").addEventListener("click", () => switchSlideMode("pdf"));

    // Quick actions
    $("fs-btn").addEventListener("click", toggleFullscreen);
    $("lock-btn").addEventListener("click", () => toggleLock());
    $("blackout-btn").addEventListener("click", () => toggleBlackout());
    $("blackout-overlay").addEventListener("click", () => toggleBlackout(false));
    $("mute-btn").addEventListener("click", toggleMute);
    $("notes-toggle-btn").addEventListener("click", () => {
      $("notes-panel").classList.toggle("hidden");
    });

    // Slide buttons
    $("prev-slide-btn").addEventListener("click", () => prevSlide("manual"));
    $("next-slide-btn").addEventListener("click", () => nextSlide("manual"));

    // Web & PDF controls
    $("load-web-btn").addEventListener("click", loadWebSlide);
    $("pdf-upload").addEventListener("change", (e) => loadCustomPDF(e.target.files));
    $("pdf-prev-btn").addEventListener("click", () => prevSlide("manual"));
    $("pdf-next-btn").addEventListener("click", () => nextSlide("manual"));
    $("pdf-jump-input").addEventListener("change", (e) => {
      const val = parseInt(e.target.value, 10);
      if (pdfDoc && !isNaN(val)) renderPDFPage(val);
    });
    $("pdf-zoom-out").addEventListener("click", () => zoomPDF(-0.2));
    $("pdf-zoom-fit").addEventListener("click", () => zoomPDF("fit"));
    $("pdf-zoom-in").addEventListener("click", () => zoomPDF(0.2));

    // Camera controls
    $("start-btn").addEventListener("click", startCamera);
    $("stop-btn").addEventListener("click", stopCamera);
    $("flip-btn").addEventListener("click", () => {
      settings.mirror = !settings.mirror;
      mpEngine.resetMotion();
      saveSettings();
      updateMirrorUI();
    });
    $("camera-select").addEventListener("change", async (e) => {
      selectedDeviceId = e.target.value;
      if (isRunning) await startCamera();
    });

    // Engine tabs
    $("engine-tab-mp").addEventListener("click", () => switchEngine("mediapipe"));
    $("engine-tab-tm").addEventListener("click", () => switchEngine("tm"));

    // TM controls
    $("tm-file-btn").addEventListener("click", () => $("local-model-picker").click());
    $("local-model-picker").addEventListener("change", (e) => loadTmLocalFiles(e.target.files));
    $("tm-load-url-btn").addEventListener("click", loadTmFromUrl);

    // MediaPipe controls
    $("laser-toggle").addEventListener("change", (e) => {
      settings.laserEnabled = e.target.checked;
      if (!settings.laserEnabled) {
        mpEngine.resetLaserBaseline();
        updateLaserPointer(null);
      }
      saveSettings();
    });
    $("laser-mode").addEventListener("change", (e) => {
      settings.laserMode = e.target.value;
      mpEngine.resetLaserBaseline();
      saveSettings();
      setBanner(
        settings.laserMode === "angle"
          ? "🎯 已切換為「相對角度」追蹤：伸出食指即可自動校正基準"
          : "🎯 已切換為「畫面座標」追蹤",
        "flash"
      );
    });
    $("laser-style").addEventListener("change", (e) => {
      settings.laserStyle = e.target.value;
      saveSettings();
    });
    $("laser-sens-slider").addEventListener("input", (e) => {
      settings.laserSensitivity = Number(e.target.value);
      $("laser-sens-val").textContent = settings.laserSensitivity.toFixed(1) + "x";
      saveSettings();
    });
    $("laser-smooth-slider").addEventListener("input", (e) => {
      settings.laserSmooth = Number(e.target.value);
      $("laser-smooth-val").textContent = settings.laserSmooth + "%";
      saveSettings();
    });
    $("laser-recalib-btn").addEventListener("click", recalibrateLaser);
    $("swipe-slider").addEventListener("input", (e) => {
      settings.swipeThreshold = Number(e.target.value);
      $("swipe-val").textContent = settings.swipeThreshold + "%";
      saveSettings();
    });

    // Detection sensitivity sliders
    $("threshold-slider").addEventListener("input", (e) => {
      settings.threshold = Number(e.target.value);
      $("threshold-val").textContent = settings.threshold + "%";
      saveSettings();
    });
    $("hold-slider").addEventListener("input", (e) => {
      settings.holdMs = Number(e.target.value);
      $("hold-val").textContent = settings.holdMs === 0 ? "即時" : (settings.holdMs / 1000).toFixed(2) + "s";
      saveSettings();
    });
    $("cooldown-slider").addEventListener("input", (e) => {
      settings.cooldownMs = Number(e.target.value);
      $("cooldown-val").textContent = (settings.cooldownMs / 1000).toFixed(1) + "s";
      saveSettings();
    });

    // Action mappings
    $("thumb-action").addEventListener("change", (e) => {
      settings.thumbAction = e.target.value;
      saveSettings();
    });
    $("fist-action").addEventListener("change", (e) => {
      settings.fistAction = e.target.value;
      saveSettings();
    });

    // Desktop bridge toggle
    $("bridge-toggle").addEventListener("change", (e) => {
      settings.bridgeEnabled = e.target.checked;
      saveSettings();
      updateBridgePolling();
    });
    $("bridge-test-btn").addEventListener("click", () => {
      if (!settings.bridgeEnabled) {
        settings.bridgeEnabled = true;
        $("bridge-toggle").checked = true;
        saveSettings();
      }
      updateBridgePolling();
    });

    // Timer controls
    $("timer-toggle-btn").addEventListener("click", toggleTimer);
    $("timer-reset-btn").addEventListener("click", resetTimer);
    $("timer-target").addEventListener("change", (e) => {
      const m = Math.max(1, Math.min(180, parseInt(e.target.value, 10) || 3));
      settings.timerTargetMin = m;
      e.target.value = m;
      saveSettings();
      renderTimer();
    });

    // Event log controls
    $("log-clear-btn").addEventListener("click", clearEventLog);
    $("log-export-btn").addEventListener("click", exportEventLogCsv);

    // PiP buttons
    $("pip-min-btn").addEventListener("click", () => {
      const pip = $("fullscreen-pip");
      pip.classList.toggle("minimized");
      $("pip-min-btn").textContent = pip.classList.contains("minimized") ? "展開" : "收合";
    });
    $("pip-exit-btn").addEventListener("click", toggleFullscreen);

    // Reset preferences
    $("reset-settings-btn").addEventListener("click", () => {
      settings = { ...DEFAULT_SETTINGS };
      saveSettings();
      applySettingsToUI();
      updateBridgePolling();
      renderTimer();
      setBanner("已還原預設設定", "flash");
    });

    // Fullscreen & resize listeners
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (currentSlideMode === "pdf" && pdfDoc && pdfZoomMode === "fit") {
          renderPDFPage(pdfPageNum);
        }
      }, 180);
    });

    // Global keyboard shortcuts (ignore when typing in inputs)
    window.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;

      if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
        e.preventDefault();
        nextSlide("manual");
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        prevSlide("manual");
      } else if (e.key === "Home") {
        e.preventDefault();
        firstSlide("manual");
      } else if (e.key === "End") {
        e.preventDefault();
        lastSlide();
      } else if (e.key === "b" || e.key === "B") {
        toggleBlackout();
      } else if (e.key === "l" || e.key === "L") {
        toggleLock();
      } else if (e.key === "f" || e.key === "F") {
        toggleFullscreen();
      } else if (e.key === "m" || e.key === "M") {
        toggleMute();
      } else if (e.key === "c" || e.key === "C") {
        recalibrateLaser();
      } else if (e.key === "s" || e.key === "S") {
        $("notes-panel").classList.toggle("hidden");
      }
    });
  }

  // ---------------------------------------------------------------- Init
  function init() {
    applySettingsToUI();
    updateDefaultSlide();
    renderTimer();
    renderEventLog();
    switchSlideMode("default");
    updateBridgePolling();
    bindEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
