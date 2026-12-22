/**
 * js/engines.js
 * 雙引擎手勢偵測模組：
 *  1) MediaPipe Hands 骨架引擎（免訓練、不受背景干擾、支援動態揮手與食指雷射筆）
 *  2) Teachable Machine 影像分類引擎（支援本機預設模型、本機三檔上傳、雲端 URL）
 */
(function () {
  "use strict";

  const MEDIAPIPE_BASE = "https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/";

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function isFingerExtended(lm, tipIdx, pipIdx, mcpIdx, pipRatio = 1.09, mcpRatio = 1.22) {
    const wrist = lm[0];
    const dTip = dist(lm[tipIdx], wrist);
    const dPip = dist(lm[pipIdx], wrist);
    const dMcp = dist(lm[mcpIdx], wrist);
    return dTip > dPip * pipRatio && dTip > dMcp * mcpRatio;
  }

  function isThumbExtended(lm, palmSize) {
    return dist(lm[4], lm[17]) > dist(lm[3], lm[17]) * 1.1 && dist(lm[4], lm[5]) > palmSize * 0.42;
  }

  // Distance-invariant pointing angles from index MCP (lm[5]) to fingertip (lm[8])
  function getIndexAngles(lm) {
    const palmSize = Math.max(dist(lm[0], lm[9]), 0.001);
    const dx = lm[8].x - lm[5].x;
    const dy = lm[8].y - lm[5].y;
    return {
      yaw: Math.atan2(dx, palmSize),
      pitch: Math.atan2(dy, palmSize),
      palmSize
    };
  }

  function clamp01(v) {
    return Math.max(0.01, Math.min(0.99, v));
  }

  // Adaptive One Euro Filter (rock-steady when still, fast when moving)
  class OneEuroFilter1D {
    constructor(minCutoff = 1.0, beta = 0.35, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.xPrev = null;
      this.dxPrev = 0;
      this.tPrev = null;
    }

    alpha(cutoff, dt) {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / dt);
    }

    filter(x, tSec) {
      if (this.xPrev === null || this.tPrev === null) {
        this.xPrev = x;
        this.tPrev = tSec;
        return x;
      }
      const dt = Math.max(0.001, Math.min(0.2, tSec - this.tPrev));
      const dx = (x - this.xPrev) / dt;
      const aD = this.alpha(this.dCutoff, dt);
      const edx = aD * dx + (1 - aD) * this.dxPrev;
      const cutoff = this.minCutoff + this.beta * Math.abs(edx);
      const a = this.alpha(cutoff, dt);
      const xHat = a * x + (1 - a) * this.xPrev;
      this.xPrev = xHat;
      this.dxPrev = edx;
      this.tPrev = tSec;
      return xHat;
    }

    reset() {
      this.xPrev = null;
      this.dxPrev = 0;
      this.tPrev = null;
    }
  }

  // Classify hand landmarks into normalized gestures + laser pointer state (with hysteresis)
  function classifyLandmarks(lm, laserEnabled, wasLaserActive) {
    const palmSize = Math.max(dist(lm[0], lm[9]), 0.001);
    const thumb = isThumbExtended(lm, palmSize);
    const index = isFingerExtended(lm, 8, 6, 5);
    const indexLoose = isFingerExtended(lm, 8, 6, 5, 0.99, 1.08);
    const middle = isFingerExtended(lm, 12, 10, 9);
    const ring = isFingerExtended(lm, 16, 14, 13);
    const pinky = isFingerExtended(lm, 20, 18, 17);
    const otherExtendedCount = (middle ? 1 : 0) + (ring ? 1 : 0) + (pinky ? 1 : 0);

    const palmCenter = {
      x: (lm[0].x + lm[5].x + lm[9].x + lm[13].x + lm[17].x) / 5,
      y: (lm[0].y + lm[5].y + lm[9].y + lm[13].y + lm[17].y) / 5
    };

    const scores = {
      "Next_Right (比右)": 0,
      "Prev_Left (比左)": 0,
      "ThumbsUp (比讚)": 0,
      "Fist (握拳)": 0,
      "OpenPalm (張掌/揮手)": 0
    };

    let intent = "neutral";
    let label = "Neutral (待機)";
    let confidence = 0.0;
    let isLaser = false;

    // 1. Thumbs Up (thumb extended upward, four fingers folded)
    const thumbUp = thumb && !index && !middle && !ring && !pinky &&
      (lm[4].y < lm[3].y - palmSize * 0.1) &&
      (lm[4].y < lm[2].y - palmSize * 0.22);

    // 2. Fist (all four fingers folded, thumb not pointing strongly up)
    const fist = !index && !middle && !ring && !pinky && !thumbUp;

    // 3. Open palm (four fingers clearly extended)
    const openPalm = index && middle && ring && pinky;

    // 4. Index laser mode with hysteresis: easier to stay in laser than to enter
    const enterLaser = index && otherExtendedCount === 0;
    const stayLaser = wasLaserActive && indexLoose && otherExtendedCount <= 1;

    if (thumbUp) {
      intent = "thumbs_up";
      label = "ThumbsUp (比讚)";
      confidence = 0.93;
      scores["ThumbsUp (比讚)"] = confidence;
    } else if (openPalm) {
      intent = "open_palm";
      label = "OpenPalm (張掌/揮手)";
      confidence = 0.85;
      scores["OpenPalm (張掌/揮手)"] = confidence;
    } else if (laserEnabled && (enterLaser || stayLaser)) {
      isLaser = true;
      intent = "laser";
      label = "Laser (雷射筆)";
      confidence = 0.95;
    } else if (fist) {
      intent = "fist";
      label = "Fist (握拳)";
      confidence = 0.9;
      scores["Fist (握拳)"] = confidence;
    } else if (enterLaser && !laserEnabled) {
      const dx = lm[8].x - lm[5].x;
      const dy = lm[8].y - lm[5].y;
      const horizRatio = Math.abs(dx) / Math.max(Math.abs(dy), 0.001);
      if (horizRatio > 1.3 && Math.abs(dx) > palmSize * 0.55) {
        if (dx > 0) {
          intent = "next";
          label = "Next_Right (比右)";
          confidence = Math.min(0.96, 0.72 + Math.min(horizRatio, 3) * 0.08);
          scores["Next_Right (比右)"] = confidence;
        } else {
          intent = "prev";
          label = "Prev_Left (比左)";
          confidence = Math.min(0.96, 0.72 + Math.min(horizRatio, 3) * 0.08);
          scores["Prev_Left (比左)"] = confidence;
        }
      } else {
        intent = "laser";
        label = "Point (食指)";
        confidence = 0.75;
      }
    }

    return {
      intent,
      label,
      confidence,
      scores,
      palmCenter,
      isLaser,
      angles: isLaser ? getIndexAngles(lm) : null,
      rawTip: isLaser ? { x: lm[8].x, y: lm[8].y } : null,
      allowSwipe: openPalm || (index && middle && !isLaser)
    };
  }

  class MediaPipeEngine {
    constructor() {
      this.name = "mediapipe";
      this.hands = null;
      this.ready = false;
      this.busy = false;
      this.lastResult = null;
      this.swipeHistory = [];

      // Laser stabilization & relative angle baseline state
      this.filterX = new OneEuroFilter1D(1.0, 0.35, 1.0);
      this.filterY = new OneEuroFilter1D(1.0, 0.35, 1.0);
      this.lastLaserPoint = null;
      this.lastLaserAt = 0;
      this.laserActive = false;
      this.laserBaseline = null;     // { yaw, pitch }
      this.calibSamples = [];
      this.CALIB_FRAMES = 3;
      this.GRACE_MS = 280;
      this.BASELINE_EXPIRE_MS = 1600;
    }

    async init(onStatus) {
      if (this.ready && this.hands) return;
      if (typeof window.Hands === "undefined") {
        throw new Error("MediaPipe Hands 函式庫尚未載入，請檢查網路連線後重新整理頁面。");
      }
      if (onStatus) onStatus("正在初始化 MediaPipe Hands 骨架模型...");
      this.hands = new window.Hands({
        locateFile: (file) => MEDIAPIPE_BASE + file
      });
      this.hands.setOptions({
        maxNumHands: 1,
        modelComplexity: 1,
        minDetectionConfidence: 0.7,
        minTrackingConfidence: 0.7
      });
      this.hands.onResults((res) => {
        this.lastResult = res;
      });
      this.ready = true;
    }

    resetLaserBaseline() {
      this.laserBaseline = null;
      this.calibSamples = [];
      this.filterX.reset();
      this.filterY.reset();
      this.lastLaserPoint = null;
      this.lastLaserAt = 0;
      this.laserActive = false;
    }

    resetMotion() {
      this.swipeHistory = [];
      this.resetLaserBaseline();
    }

    updateFilterTuning(smoothPct) {
      // smoothPct: 0 (snappy) -> 100 (very steady)
      const s = Math.max(0, Math.min(100, smoothPct)) / 100;
      const minCutoff = 2.6 - s * 2.15; // 2.6 -> 0.45 Hz
      const beta = 0.75 - s * 0.55;     // 0.75 -> 0.20
      this.filterX.minCutoff = minCutoff;
      this.filterY.minCutoff = minCutoff;
      this.filterX.beta = beta;
      this.filterY.beta = beta;
    }

    computeLaserPoint(info, now, options) {
      const mode = options.laserMode || "angle";
      const sens = options.laserSensitivity || 1.8;
      this.updateFilterTuning(options.laserSmooth ?? 60);

      let rawX = 0.5;
      let rawY = 0.5;

      if (mode === "angle" && info.angles) {
        // Lock initial finger angle by averaging first CALIB_FRAMES frames
        if (!this.laserBaseline) {
          this.calibSamples.push({ yaw: info.angles.yaw, pitch: info.angles.pitch });
          if (this.calibSamples.length >= this.CALIB_FRAMES) {
            const sum = this.calibSamples.reduce(
              (acc, p) => ({ yaw: acc.yaw + p.yaw, pitch: acc.pitch + p.pitch }),
              { yaw: 0, pitch: 0 }
            );
            this.laserBaseline = {
              yaw: sum.yaw / this.calibSamples.length,
              pitch: sum.pitch / this.calibSamples.length
            };
          }
          // Start cleanly at screen center while calibrating
          rawX = 0.5;
          rawY = 0.5;
        } else {
          // Angle delta relative to initial detected finger angle
          const rangeRad = 0.78 / Math.max(0.5, sens); // ~±25° at sens=1.8
          const deltaYaw = info.angles.yaw - this.laserBaseline.yaw;
          const deltaPitch = info.angles.pitch - this.laserBaseline.pitch;
          rawX = clamp01(0.5 + (deltaYaw / rangeRad) * 0.5);
          rawY = clamp01(0.5 + (deltaPitch / rangeRad) * 0.5);
        }
      } else if (info.rawTip) {
        // Absolute mode with comfortable active zone [0.12, 0.88] -> [0, 1]
        rawX = clamp01((info.rawTip.x - 0.12) / 0.76);
        rawY = clamp01((info.rawTip.y - 0.12) / 0.76);
      }

      const tSec = now / 1000;
      const sx = this.filterX.filter(rawX, tSec);
      const sy = this.filterY.filter(rawY, tSec);

      // Micro dead-zone to eliminate resting tremor
      if (this.lastLaserPoint) {
        if (Math.hypot(sx - this.lastLaserPoint.x, sy - this.lastLaserPoint.y) < 0.0022) {
          this.lastLaserAt = now;
          return this.lastLaserPoint;
        }
      }

      this.lastLaserPoint = { x: sx, y: sy };
      this.lastLaserAt = now;
      return this.lastLaserPoint;
    }

    async detect(sourceCanvas, options) {
      if (!this.ready || !this.hands) return null;
      if (!this.busy) {
        this.busy = true;
        try {
          await this.hands.send({ image: sourceCanvas });
        } catch (err) {
          console.warn("MediaPipe send error:", err);
        } finally {
          this.busy = false;
        }
      }

      const res = this.lastResult;
      const now = performance.now();

      if (!res || !res.multiHandLandmarks || res.multiHandLandmarks.length === 0) {
        this.swipeHistory = this.swipeHistory.filter((p) => now - p.t < 220);
        const withinGrace = this.lastLaserPoint && (now - this.lastLaserAt < this.GRACE_MS);
        if (now - this.lastLaserAt > this.BASELINE_EXPIRE_MS) {
          this.resetLaserBaseline();
        } else if (!withinGrace) {
          this.laserActive = false;
        }
        return {
          landmarks: null,
          intent: "neutral",
          label: withinGrace ? "Laser (維持中)" : "Neutral (未偵測到手)",
          confidence: 0,
          isDynamicSwipe: false,
          laserPoint: withinGrace && options.laserEnabled ? this.lastLaserPoint : null,
          laserCalibrating: false,
          bars: [
            { label: "Next_Right (比右/右揮)", prob: 0 },
            { label: "Prev_Left (比左/左揮)", prob: 0 },
            { label: "ThumbsUp (比讚)", prob: 0 },
            { label: "Fist (握拳)", prob: 0 },
            { label: "OpenPalm (張掌/揮手)", prob: 0 }
          ]
        };
      }

      const lm = res.multiHandLandmarks[0];
      const info = classifyLandmarks(lm, options.laserEnabled, this.laserActive);

      // Compute stabilized laser point (with drop-out grace period)
      let laserPoint = null;
      let laserCalibrating = false;
      if (info.isLaser && options.laserEnabled) {
        this.laserActive = true;
        laserPoint = this.computeLaserPoint(info, now, options);
        laserCalibrating = (options.laserMode === "angle" && !this.laserBaseline);
      } else {
        const withinGrace = this.lastLaserPoint && (now - this.lastLaserAt < this.GRACE_MS);
        if (withinGrace && options.laserEnabled && info.intent === "neutral") {
          laserPoint = this.lastLaserPoint;
        } else if (now - this.lastLaserAt > this.BASELINE_EXPIRE_MS) {
          this.resetLaserBaseline();
        } else {
          this.laserActive = false;
        }
      }

      // Dynamic swipe detection (open palm / two+ fingers moving horizontally)
      let isDynamicSwipe = false;
      let intent = info.intent;
      let label = laserCalibrating ? "Laser (校正基準中...)" : info.label;
      let confidence = info.confidence;
      const swipeThreshold = options.swipeThreshold || 0.22;

      if (info.allowSwipe) {
        this.swipeHistory.push({ x: info.palmCenter.x, y: info.palmCenter.y, t: now });
        this.swipeHistory = this.swipeHistory.filter((p) => now - p.t <= 480);

        if (this.swipeHistory.length >= 3) {
          const oldest = this.swipeHistory[0];
          const newest = this.swipeHistory[this.swipeHistory.length - 1];
          const dt = newest.t - oldest.t;
          const dx = newest.x - oldest.x;
          const dy = newest.y - oldest.y;

          if (dt >= 70 && dt <= 480 && Math.abs(dx) >= swipeThreshold && Math.abs(dx) > Math.abs(dy) * 1.5) {
            isDynamicSwipe = true;
            confidence = Math.min(0.99, 0.78 + Math.min(Math.abs(dx) / swipeThreshold, 2) * 0.1);
            if (dx > 0) {
              intent = "next";
              label = "Swipe_Right (向右揮手)";
              info.scores["Next_Right (比右)"] = confidence;
            } else {
              intent = "prev";
              label = "Swipe_Left (向左揮手)";
              info.scores["Prev_Left (比左)"] = confidence;
            }
            this.swipeHistory = [];
          }
        }
      } else {
        this.swipeHistory = [];
      }

      return {
        landmarks: lm,
        intent,
        label,
        confidence,
        isDynamicSwipe,
        laserPoint,
        laserCalibrating,
        bars: [
          { label: "Next_Right (比右/右揮)", prob: info.scores["Next_Right (比右)"] },
          { label: "Prev_Left (比左/左揮)", prob: info.scores["Prev_Left (比左)"] },
          { label: "ThumbsUp (比讚)", prob: info.scores["ThumbsUp (比讚)"] },
          { label: "Fist (握拳)", prob: info.scores["Fist (握拳)"] },
          { label: "OpenPalm (張掌/揮手)", prob: info.scores["OpenPalm (張掌/揮手)"] }
        ]
      };
    }

    drawOverlay(ctx, width, height, landmarks) {
      if (!landmarks) return;
      if (typeof window.drawConnectors === "function" && window.HAND_CONNECTIONS) {
        window.drawConnectors(ctx, landmarks, window.HAND_CONNECTIONS, {
          color: "rgba(56, 189, 248, 0.8)",
          lineWidth: 2
        });
      }
      if (typeof window.drawLandmarks === "function") {
        window.drawLandmarks(ctx, landmarks, {
          color: "#10b981",
          fillColor: "#ecfdf5",
          lineWidth: 1,
          radius: 3
        });
      }

      const mcp = landmarks[5];
      const tip = landmarks[8];
      const mx = mcp.x * width;
      const my = mcp.y * height;
      const tx = tip.x * width;
      const ty = tip.y * height;

      // Draw initial calibrated angle baseline vector (dashed cyan) vs current finger vector (solid rose)
      if (this.laserActive && this.laserBaseline) {
        const rawBx = Math.tan(this.laserBaseline.yaw) * width;
        const rawBy = Math.tan(this.laserBaseline.pitch) * height;
        const bNorm = Math.max(0.001, Math.hypot(rawBx, rawBy));
        const arrowLen = Math.max(48, Math.min(90, Math.hypot(tx - mx, ty - my) * 1.1));
        const bx = mx + (rawBx / bNorm) * arrowLen;
        const by = my + (rawBy / bNorm) * arrowLen;

        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(56, 189, 248, 0.9)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(mx, my);
        ctx.lineTo(bx, by);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(56, 189, 248, 0.95)";
        ctx.fill();

        ctx.strokeStyle = "rgba(244, 63, 94, 0.95)";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(mx, my);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.restore();
      }

      // Highlight index fingertip (landmark 8)
      ctx.save();
      ctx.beginPath();
      ctx.arc(tx, ty, 6, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(244, 63, 94, 0.95)";
      ctx.fill();
      ctx.restore();
    }
  }

  class TeachableMachineEngine {
    constructor() {
      this.name = "tm";
      this.model = null;
      this.labels = [];
      this.sourceDesc = "";
      this.squareCanvas = document.createElement("canvas");
      this.squareCanvas.width = 224;
      this.squareCanvas.height = 224;
      this.squareCtx = this.squareCanvas.getContext("2d");
    }

    async loadFromUrl(rawUrl) {
      if (typeof window.tmImage === "undefined") {
        throw new Error("Teachable Machine 函式庫尚未載入，請檢查網路連線。");
      }
      const trimmed = (rawUrl || "./model/").trim();
      if (!trimmed.startsWith("./") && !trimmed.startsWith("/") &&
          !trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
        throw new Error("模型網址必須以 ./、https:// 或 http:// 開頭。");
      }
      const base = trimmed.endsWith("/") ? trimmed : trimmed + "/";
      this.model = await window.tmImage.load(base + "model.json", base + "metadata.json");
      this.labels = this.model.getClassLabels();
      this.sourceDesc = base;
      return this.labels;
    }

    async loadFromFiles(fileList) {
      if (typeof window.tmImage === "undefined") {
        throw new Error("Teachable Machine 函式庫尚未載入，請檢查網路連線。");
      }
      const files = Array.from(fileList || []);
      const modelFile = files.find((f) => f.name.endsWith("model.json"));
      const weightsFile = files.find((f) => f.name.endsWith(".bin"));
      const metadataFile = files.find((f) => f.name.endsWith("metadata.json"));
      if (!modelFile || !weightsFile || !metadataFile) {
        throw new Error("請同時選取 model.json、weights.bin、metadata.json 三個檔案。");
      }
      this.model = await window.tmImage.loadFromFiles(modelFile, weightsFile, metadataFile);
      this.labels = this.model.getClassLabels();
      this.sourceDesc = "本機上傳模型";
      return this.labels;
    }

    mapLabelToIntent(label) {
      const lower = label.toLowerCase();
      if (lower.includes("right") || lower.includes("next") || lower.includes("右")) return "next";
      if (lower.includes("left") || lower.includes("prev") || lower.includes("左")) return "prev";
      if (lower.includes("confirm") || lower.includes("thumb") || lower.includes("讚")) return "thumbs_up";
      if (lower.includes("fist") || lower.includes("lock") || lower.includes("拳") || lower.includes("鎖")) return "fist";
      return "neutral";
    }

    async detect(sourceCanvas) {
      if (!this.model) return null;

      // Center-crop sourceCanvas to 224x224 square to match Teachable Machine native ratio
      const sw = sourceCanvas.width;
      const sh = sourceCanvas.height;
      const side = Math.min(sw, sh);
      const sx = Math.max(0, (sw - side) / 2);
      const sy = Math.max(0, (sh - side) / 2);
      this.squareCtx.drawImage(sourceCanvas, sx, sy, side, side, 0, 0, 224, 224);

      const preds = await this.model.predict(this.squareCanvas);
      let topProb = 0;
      let topLabel = "Neutral";
      const bars = preds.map((p) => {
        if (p.probability > topProb) {
          topProb = p.probability;
          topLabel = p.className;
        }
        return { label: p.className, prob: p.probability };
      });

      return {
        landmarks: null,
        intent: this.mapLabelToIntent(topLabel),
        label: topLabel,
        confidence: topProb,
        isDynamicSwipe: false,
        laserPoint: null,
        bars
      };
    }
  }

  window.GestureEngines = {
    MediaPipeEngine,
    TeachableMachineEngine
  };
})();
