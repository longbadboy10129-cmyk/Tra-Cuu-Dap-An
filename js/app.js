/**
 * Ứng dụng Standalone PWA Quét Đáp Án Màn Hình PC (Chạy độc lập 100% trên iPhone / GitHub Pages).
 */

import { removePcScreenMoireClient } from './demoire.js';
import {
  downloadSampleExcel,
  getSampleQuestionObjects,
  parseSourceFile,
  previewSourceFile,
} from './importer.js';
import { matchQuestion } from './matcher.js';
import { scanPdfDocumentClient } from './pdf_scanner.js';
import {
  clearScanHistory,
  createDatasetWithQuestions,
  deduplicateAllStoredQuestions,
  deleteDataset,
  getActiveQuestions,
  listDatasets,
  listScanHistory,
  recordScanHistory,
  searchQuestions,
  setDatasetActive,
} from './storage.js';
import { extractFromImageVision, listAvailableGeminiModels } from './vision.js';

const STORAGE_KEY = 'pc_answer_scanner_ios_settings_v1';

const DEFAULT_SETTINGS = {
  provider: 'gemini',
  apiKey: '',
  model: 'gemini-flash-latest',
  baseUrl: '',
  minScore: 90,
  demoireStrength: 'standard',
  autoIntervalMs: 2200,
  smartMotion: true,
  returnCleaned: false,
};

const state = {
  settings: loadSettings(),
  stream: null,
  track: null,
  cameraActive: false,
  cameraWanted: false,
  restartingCamera: false,
  zoomSteps: [1.0, 1.5, 2.0],
  zoomIndex: 0,
  roiSizes: ['medium', 'compact', 'wide'],
  roiIndex: 0,
  autoScan: false,
  autoTimer: null,
  isScanning: false,
  lastFrameSig: null,
  lastScannedFrameSig: null,
  stableCounter: 0,
  hudExpanded: false,
  scanSeq: 0,
  lastCapturedUrl: '',
  freezeTimer: null,
  selectedImportFile: null,
  selectedUploadImgs: [],
  uploadSeq: 0,
  selectedPdfFile: null,
  datasets: [],
  cachedActiveQuestions: null,
};

async function getCachedActiveQuestions(forceReload = false) {
  if (!forceReload && Array.isArray(state.cachedActiveQuestions)) {
    return state.cachedActiveQuestions;
  }
  const activeQs = await getActiveQuestions();
  state.cachedActiveQuestions = activeQs;
  return activeQs;
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
}

let toastTimer = null;
function showToast(msg, duration = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== PWA SERVICE WORKER (TỰ ĐỘNG CẬP NHẬT BẢN MỚI) ====================
const APP_VERSION = 'v12';
if ('serviceWorker' in navigator) {
  let reloadingForSw = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadingForSw) return;
    const key = `sw_reloaded_${APP_VERSION}`;
    if (!sessionStorage.getItem(key)) {
      reloadingForSw = true;
      sessionStorage.setItem(key, '1');
      window.location.reload();
    }
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  });
}

// ==================== CAMERA & ROI ====================
const videoEl = document.getElementById('cameraVideo');
const captureCanvas = document.getElementById('captureCanvas');
const motionCanvas = document.getElementById('motionCanvas');
const placeholderEl = document.getElementById('cameraPlaceholder');
const roiOverlayEl = document.getElementById('roiOverlay');
const roiFrameEl = document.getElementById('roiFrame');

function isCameraTrackHealthy() {
  return Boolean(
    state.cameraActive &&
      state.stream &&
      state.stream.active &&
      state.track &&
      state.track.readyState === 'live' &&
      !state.track.muted &&
      videoEl.readyState >= 2 &&
      videoEl.videoWidth > 0 &&
      videoEl.videoHeight > 0
  );
}

function isCanvasMostlyBlack(canvas) {
  try {
    const sw = 16;
    const sh = 16;
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    let sum = 0;
    let maxVal = 0;
    const total = sw * sh;
    for (let i = 0; i < data.length; i += 4) {
      const luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
      sum += luma;
      if (luma > maxVal) maxVal = luma;
    }
    return sum / total < 6 && maxVal < 18;
  } catch {
    return false;
  }
}

async function startCamera(options = {}) {
  const silent = Boolean(options.silent);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    document.getElementById('cameraStatusMsg').textContent =
      'Trình duyệt không cho phép Camera trực tiếp (cần mở qua HTTPS). Bạn vẫn có thể bấm "Chụp qua Camera máy" hoặc "Ảnh/PDF".';
    if (!silent) showToast('Cần mở bằng HTTPS để dùng Camera trực tiếp', 3200);
    return false;
  }

  if (state.restartingCamera) return false;
  state.restartingCamera = true;
  state.cameraWanted = true;

  try {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => {
        t.onended = null;
        t.onmute = null;
        t.stop();
      });
    }
    videoEl.srcObject = null;
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.setAttribute('playsinline', '');
    videoEl.setAttribute('webkit-playsinline', '');

    let stream;
    try {
      // Ưu tiên cảm biến 4:3 nét cao để không bị crop mất chiều ngang màn PC khi cầm iPhone dọc
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1440 },
        },
      });
    } catch {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: 'environment' },
        });
      }
    }

    state.stream = stream;
    state.track = stream.getVideoTracks()[0] || null;
    videoEl.srcObject = stream;

    // Đợi iOS Safari giải mã khung hình video đầu tiên trước khi coi là sẵn sàng
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      videoEl.onloadedmetadata = finish;
      setTimeout(finish, 900);
    });
    await videoEl.play().catch(() => {});

    if (state.track) {
      state.track.onended = () => {
        state.cameraActive = false;
        if (document.visibilityState === 'visible' && state.cameraWanted) {
          setTimeout(() => recoverCameraIfNeeded(false), 350);
        }
      };
      state.track.onmute = () => {
        if (document.visibilityState === 'visible' && state.cameraWanted) {
          setTimeout(() => recoverCameraIfNeeded(false), 600);
        }
      };
    }

    state.cameraActive = true;
    videoEl.classList.remove('hidden');
    roiOverlayEl.classList.remove('hidden');
    placeholderEl.classList.add('hidden');

    // Tự động mở khóa mức zoom góc siêu rộng (0.5x / 0.7x) nếu ống kính iPhone hỗ trợ
    if (state.track && typeof state.track.getCapabilities === 'function') {
      const caps = state.track.getCapabilities();
      if (caps && caps.zoom && caps.zoom.min < 0.95) {
        const minZ = Math.max(0.5, Math.round(caps.zoom.min * 10) / 10);
        state.zoomSteps = [minZ, 1.0, 1.5, 2.0];
        state.zoomIndex = 1; // Bắt đầu ở 1.0x, bấm 1 chạm chuyển nhanh sang góc rộng 0.5x
      }
    }
    applyZoom();
    if (!silent) showToast('Đã bật Camera góc rộng — có thể đưa gần màn hình PC hơn');
    return true;
  } catch (err) {
    console.error(err);
    state.cameraActive = false;
    if (!silent) {
      document.getElementById('cameraStatusMsg').textContent =
        `Không mở được Camera trực tiếp (${err.name}). Bạn có thể bấm "Chụp qua Camera máy" hoặc tải ảnh lên.`;
      showToast('Không thể mở Camera trực tiếp — bấm "Bật Camera" để thử lại', 3000);
    } else {
      placeholderEl.classList.remove('hidden');
      roiOverlayEl.classList.add('hidden');
      document.getElementById('cameraStatusMsg').textContent =
        'Camera vừa bị iOS tạm ngắt khi chuyển ứng dụng. Bấm "Bật Camera" để mở lại.';
    }
    return false;
  } finally {
    state.restartingCamera = false;
  }
}

async function recoverCameraIfNeeded(showNotice = false) {
  if (!state.cameraWanted || state.restartingCamera || document.visibilityState !== 'visible') return;
  if (isCameraTrackHealthy()) {
    if (videoEl.paused) {
      await videoEl.play().catch(() => {});
    }
    return;
  }
  // Nếu track vẫn sống nhưng video bị tạm dừng -> play lại trước
  if (state.track && state.track.readyState === 'live' && !state.track.muted) {
    try {
      await videoEl.play();
      if (videoEl.videoWidth > 0) {
        state.cameraActive = true;
        return;
      }
    } catch {}
  }
  const ok = await startCamera({ silent: !showNotice });
  if (ok && showNotice) {
    showToast('Đã tự bật lại Camera', 1800);
  }
}

function applyZoom() {
  const factor = state.zoomSteps[state.zoomIndex];
  document.getElementById('zoomBtnLabel').textContent = `🔍 ${factor.toFixed(1)}x`;

  if (state.track && typeof state.track.getCapabilities === 'function') {
    const caps = state.track.getCapabilities();
    if (caps && caps.zoom) {
      const target = Math.min(caps.zoom.max, Math.max(caps.zoom.min, factor));
      state.track.applyConstraints({ advanced: [{ zoom: target }] }).catch(() => {});
      videoEl.style.transform = '';
      return;
    }
  }
  videoEl.style.transform = factor > 1.0 ? `scale(${factor})` : '';
}

function cycleZoom() {
  state.zoomIndex = (state.zoomIndex + 1) % state.zoomSteps.length;
  applyZoom();
}

function cycleRoiSize() {
  state.roiIndex = (state.roiIndex + 1) % state.roiSizes.length;
  const mode = state.roiSizes[state.roiIndex];
  roiFrameEl.classList.remove('size-compact', 'size-wide');
  const btn = document.getElementById('btnRoiSize');
  if (mode === 'compact') {
    roiFrameEl.classList.add('size-compact');
    btn.textContent = 'Khung: Gọn';
  } else if (mode === 'wide') {
    roiFrameEl.classList.add('size-wide');
    btn.textContent = 'Khung: Rộng';
  } else {
    btn.textContent = 'Khung: Vừa';
  }
}

function captureRoiCanvas() {
  if (!state.cameraActive || !videoEl.videoWidth || !videoEl.videoHeight) {
    throw new Error('Camera chưa sẵn sàng.');
  }

  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const vRect = videoEl.getBoundingClientRect();
  const rRect = roiFrameEl.getBoundingClientRect();

  const vidStyle = getComputedStyle(videoEl);
  const isContain = vidStyle.objectFit === 'contain';
  const scale = isContain
    ? Math.min(vRect.width / vw, vRect.height / vh)
    : Math.max(vRect.width / vw, vRect.height / vh);
  const dispW = vw * scale;
  const dispH = vh * scale;
  const offsetX = (vRect.width - dispW) / 2;
  const posParts = String(vidStyle.objectPosition || '').trim().split(/\s+/);
  const isTopAligned = posParts[1] === '0%' || posParts[1] === '0px' || posParts[1] === 'top';
  const offsetY = isContain && isTopAligned ? 0 : (vRect.height - dispH) / 2;

  const zoomFactor = videoEl.style.transform ? state.zoomSteps[state.zoomIndex] : 1.0;

  let sx = (rRect.left - vRect.left - offsetX) / scale;
  let sy = (rRect.top - vRect.top - offsetY) / scale;
  let sw = rRect.width / scale;
  let sh = rRect.height / scale;

  if (zoomFactor > 1.0) {
    const cx = sx + sw / 2;
    const cy = sy + sh / 2;
    sw /= zoomFactor;
    sh /= zoomFactor;
    sx = cx - sw / 2;
    sy = cy - sh / 2;
  }

  // Kẹp tọa độ cắt gọn trong khung ảnh thật (không lấy dải đen rìa của object-fit: contain)
  const padX = sw * 0.03;
  const padY = sh * 0.03;
  const x1 = Math.max(0, Math.min(vw - 2, sx - padX));
  const y1 = Math.max(0, Math.min(vh - 2, sy - padY));
  const x2 = Math.max(x1 + 2, Math.min(vw, sx + sw + padX));
  const y2 = Math.max(y1 + 2, Math.min(vh, sy + sh + padY));
  sx = x1;
  sy = y1;
  sw = x2 - x1;
  sh = y2 - y1;

  const outW = Math.min(1280, Math.max(360, Math.round(sw)));
  const outH = Math.max(200, Math.round(outW * (sh / sw)));

  captureCanvas.width = outW;
  captureCanvas.height = outH;
  const ctx = captureCanvas.getContext('2d');
  ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, outW, outH);
  return captureCanvas;
}

function getMotionSignature() {
  if (!state.cameraActive || !videoEl.videoWidth) return null;
  const ctx = motionCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(videoEl, 0, 0, 64, 64);
  const data = ctx.getImageData(0, 0, 64, 64).data;
  const gray = new Uint8Array(64 * 64);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    gray[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return gray;
}

function computeFrameDiff(sigA, sigB) {
  if (!sigA || !sigB || sigA.length !== sigB.length) return 100;
  let sum = 0;
  for (let i = 0; i < sigA.length; i++) sum += Math.abs(sigA[i] - sigB[i]);
  return sum / sigA.length;
}

function triggerCaptureVisualFeedback(previewUrl, seqNum) {
  const flashEl = document.getElementById('roiFlash');
  const frozenEl = document.getElementById('roiFrozenImg');
  const capBadge = document.getElementById('roiCapturedBadge');
  const thumbEl = document.getElementById('hudThumbImg');

  // Hiệu ứng chớp màn hình như bấm máy ảnh iPhone
  if (flashEl) {
    flashEl.classList.add('active');
    setTimeout(() => flashEl.classList.remove('active'), 140);
  }

  // Đóng băng ảnh vừa chụp trong khung ngắm 0.9s để người dùng thấy rõ đã bắt trúng câu hỏi
  if (previewUrl) {
    state.lastCapturedUrl = previewUrl;
    if (thumbEl) {
      thumbEl.src = previewUrl;
      thumbEl.classList.remove('hidden');
    }
    if (frozenEl && state.cameraActive) {
      frozenEl.src = previewUrl;
      frozenEl.classList.remove('hidden');
      if (capBadge) {
        capBadge.textContent = `📸 ĐÃ CHỤP #${seqNum}`;
        capBadge.classList.remove('hidden');
      }
      clearTimeout(state.freezeTimer);
      state.freezeTimer = setTimeout(() => {
        frozenEl.classList.add('hidden');
        if (capBadge) capBadge.classList.add('hidden');
      }, 900);
    }
  }
}

function renderHudScanningState(seqNum) {
  const hudCard = document.getElementById('hudCard');
  hudCard.classList.remove('matched', 'not-matched', 'has-multi');
  const mainRow = document.getElementById('hudMainRow');
  const multiList = document.getElementById('hudMultiList');
  if (mainRow) mainRow.classList.remove('hidden');
  if (multiList) {
    multiList.classList.add('hidden');
    multiList.innerHTML = '';
  }
  document.getElementById('hudBadges').innerHTML =
    `<span class="badge badge-neutral">⏳ Đang quét ảnh #${seqNum}...</span>`;
  document.getElementById('hudQuestionShort').textContent = 'Đã chụp xong — đang lọc sọc PC & đọc nội dung câu hỏi...';
  document.getElementById('hudAnswerShort').textContent = 'Vui lòng chờ 1–2 giây...';
  document.getElementById('hudMappingNote').textContent = 'Ảnh vừa chụp đã hiển thị ở góc trái thẻ này';
  document.getElementById('hudTiming').textContent = '';
}

// ==================== QUÉT ẢNH ĐỘC LẬP 100% TRÊN THIẾT BỊ ====================
async function scanImageSource(blobOrCanvas, sourceType = 'camera', options = {}) {
  if (state.isScanning) return null;
  state.isScanning = true;
  state.scanSeq += 1;
  const currentSeq = state.scanSeq;
  const t0 = performance.now();

  const shutterBtn = document.getElementById('btnShutter');
  const shutterInner = document.getElementById('shutterInner');
  shutterBtn.classList.add('busy');
  if (shutterInner) shutterInner.textContent = '⏳';
  roiFrameEl.classList.remove('state-matched', 'state-miss');
  roiFrameEl.classList.add('state-scanning', 'beam-active');
  document.getElementById('roiHintText').textContent = `Đã chụp #${currentSeq} · Đang đọc AI...`;

  // Tạo ảnh xem trước ngay lập tức cho người dùng thấy đã chụp xong
  let quickPreviewUrl = '';
  if (blobOrCanvas instanceof HTMLCanvasElement) {
    quickPreviewUrl = blobOrCanvas.toDataURL('image/jpeg', 0.8);
  } else if (blobOrCanvas instanceof Blob) {
    quickPreviewUrl = URL.createObjectURL(blobOrCanvas);
  }
  if (!options.multi) {
    triggerCaptureVisualFeedback(quickPreviewUrl, currentSeq);
    renderHudScanningState(currentSeq);
  }

  try {
    // Nhường 1 frame để iOS vẽ ngay hiệu ứng chụp & trạng thái trước khi lọc ảnh
    await new Promise((r) => requestAnimationFrame(r));

    const cleaned = await removePcScreenMoireClient(blobOrCanvas, {
      strength: state.settings.demoireStrength,
      maxSide: options.multi ? 1200 : 960,
      quality: options.multi ? 0.84 : 0.8,
    });

    // Cập nhật thumbnail sang ảnh đã xóa sọc sắc nét
    if (!options.multi && cleaned.cleanedDataUrl) {
      state.lastCapturedUrl = cleaned.cleanedDataUrl;
      const thumbEl = document.getElementById('hudThumbImg');
      if (thumbEl) {
        thumbEl.src = cleaned.cleanedDataUrl;
        thumbEl.classList.remove('hidden');
      }
    }

    const visionRes = await extractFromImageVision(cleaned.cleanedBase64, state.settings, Boolean(options.multi));
    if (visionRes.modelSwitched && visionRes.resolvedModel) {
      state.settings.model = visionRes.resolvedModel;
      saveSettings();
      syncSettingsForm();
      showToast(`Đã tự chuyển sang model khả dụng: ${visionRes.resolvedModel}`, 3200);
    }
    const tMatch0 = performance.now();
    const dbQuestions = await getCachedActiveQuestions();
    const minScore = Number(state.settings.minScore || 90);

    if (options.multi) {
      let matchedCount = 0;
      const results = [];
      for (let i = 0; i < (visionRes.items || []).length; i++) {
        const it = visionRes.items[i];
        const m = matchQuestion(it.question, dbQuestions, it.options || {}, minScore, 2);
        if (m.matched && m.result) {
          matchedCount++;
          await recordScanHistory({
            source_type: sourceType,
            ocr_engine: visionRes.engine,
            scanned_question: it.question,
            matched_question_short: m.result.question_short,
            matched_answer_short: m.result.answer_short,
            pc_option_letter: m.result.pc_option_letter,
            is_shuffled: m.result.is_shuffled,
            score: m.result.score,
            matched: true,
          });
        }
        results.push({ index: i + 1, ...m });
      }
      await loadHistory();
      return {
        multi: true,
        engine: visionRes.engine,
        total_ms: Math.round(performance.now() - t0),
        demoire_ms: cleaned.elapsedMs,
        total_questions_found: results.length,
        matched_count: matchedCount,
        results,
      };
    }

    const extractedItems =
      Array.isArray(visionRes.items) && visionRes.items.length
        ? visionRes.items
        : visionRes.question
          ? [{ question: visionRes.question, options: visionRes.options || {} }]
          : [];

    if (extractedItems.length >= 2) {
      const multiItems = [];
      let matchedCount = 0;
      for (let i = 0; i < extractedItems.length; i++) {
        const it = extractedItems[i];
        const m = matchQuestion(it.question, dbQuestions, it.options || {}, minScore, 5);
        if (m.matched && m.result) {
          matchedCount++;
          await recordScanHistory({
            source_type: sourceType,
            ocr_engine: visionRes.engine,
            scanned_question: it.question,
            matched_question_short: m.result.question_short,
            matched_answer_short: m.result.answer_short,
            pc_option_letter: m.result.pc_option_letter,
            is_shuffled: m.result.is_shuffled,
            score: m.result.score,
            matched: true,
          });
        }
        multiItems.push({ index: i + 1, question_number: it.number || '', ...m });
      }
      if (matchedCount === 0 && multiItems[0]) {
        await recordScanHistory({
          source_type: sourceType,
          ocr_engine: visionRes.engine,
          scanned_question: multiItems[0].scanned_question,
          matched_question_short: multiItems[0].scanned_question_short,
          matched_answer_short: '',
          pc_option_letter: '',
          is_shuffled: false,
          score: multiItems[0].best_score,
          matched: false,
        });
      }
      const matchMs = Math.max(1, Math.round(performance.now() - tMatch0));
      const payload = {
        matched: matchedCount > 0,
        matched_count: matchedCount,
        total_found: multiItems.length,
        min_score: minScore,
        multi_items: multiItems,
        scan_seq: currentSeq,
        engine: visionRes.engine,
        demoire_ms: cleaned.elapsedMs,
        demoire_strength: cleaned.strength,
        ai_ms: visionRes.aiMs || 0,
        match_ms: matchMs,
        total_ms: Math.round(performance.now() - t0),
        cleaned_image_url: cleaned.cleanedDataUrl,
      };
      renderHudResult(payload);
      await loadHistory();
      return payload;
    }

    const firstItem = extractedItems[0] || { question: '', options: {} };
    const matchRes = matchQuestion(firstItem.question, dbQuestions, firstItem.options || {}, minScore, 5);
    const matchMs = Math.max(1, Math.round(performance.now() - tMatch0));
    if (firstItem.question) {
      const r = matchRes.result;
      await recordScanHistory({
        source_type: sourceType,
        ocr_engine: visionRes.engine,
        scanned_question: firstItem.question,
        matched_question_short: r ? r.question_short : matchRes.scanned_question_short,
        matched_answer_short: r ? r.answer_short : '',
        pc_option_letter: r ? r.pc_option_letter : '',
        is_shuffled: r ? r.is_shuffled : false,
        score: matchRes.best_score,
        matched: matchRes.matched,
      });
    }

    const payload = {
      ...matchRes,
      scan_seq: currentSeq,
      engine: visionRes.engine,
      demoire_ms: cleaned.elapsedMs,
      demoire_strength: cleaned.strength,
      ai_ms: visionRes.aiMs || 0,
      match_ms: matchMs,
      total_ms: Math.round(performance.now() - t0),
      cleaned_image_url: cleaned.cleanedDataUrl,
    };

    renderHudResult(payload);
    await loadHistory();
    return payload;
  } catch (err) {
    renderHudError(err.message, currentSeq);
    if (String(err.message).includes('API Key')) {
      showToast('Chưa nhập API Key — mở ⚙️ để dán Gemini API Key', 3800);
      if (state.autoScan) toggleAutoScan(false);
    } else {
      showToast(err.message, 3200);
    }
    return null;
  } finally {
    state.isScanning = false;
    shutterBtn.classList.remove('busy');
    if (shutterInner) shutterInner.textContent = '⚡';
    roiFrameEl.classList.remove('state-scanning');
    if (!state.autoScan) {
      roiFrameEl.classList.remove('beam-active');
      document.getElementById('roiHintText').textContent = `Xong #${currentSeq} · Bấm ⚡ chụp câu tiếp theo`;
    } else {
      document.getElementById('roiHintText').textContent = `AUTO xong #${currentSeq} · Đang canh câu mới...`;
    }
  }
}

async function handleManualCapture() {
  if (!state.cameraWanted && !state.cameraActive) {
    document.getElementById('nativeCameraInput').click();
    return;
  }
  if (!isCameraTrackHealthy()) {
    showToast('Camera bị iOS tạm ngắt — đang tự mở lại...', 2200);
    const ok = await startCamera({ silent: true });
    if (!ok) {
      showToast('Không tự bật lại được Camera — bấm "Bật Camera"', 2800);
      return;
    }
    await new Promise((r) => setTimeout(r, 260));
  }
  try {
    const canvas = captureRoiCanvas();
    if (isCanvasMostlyBlack(canvas)) {
      showToast('Khung camera đang bị đen — đang tự khởi động lại Camera...', 2600);
      await startCamera({ silent: true });
      return;
    }
    state.lastScannedFrameSig = getMotionSignature();
    await scanImageSource(canvas, 'camera');
  } catch (err) {
    showToast(err.message);
  }
}

function toggleAutoScan(forceValue = null) {
  const next = forceValue === null ? !state.autoScan : forceValue;
  if (next && !state.cameraActive) {
    startCamera().then(() => {
      if (state.cameraActive) toggleAutoScan(true);
    });
    return;
  }

  state.autoScan = next;
  const btn = document.getElementById('btnToggleAuto');
  const label = document.getElementById('autoBtnLabel');

  if (state.autoScan) {
    btn.classList.add('auto-on');
    label.textContent = '⏹ Dừng Auto';
    roiFrameEl.classList.add('beam-active');
    document.getElementById('roiHintText').textContent = 'AUTO: Đang quét liên tục...';
    state.lastScannedFrameSig = null;
    state.lastFrameSig = null;
    state.stableCounter = 0;

    setTimeout(async () => {
      if (state.autoScan && !state.isScanning) {
        try {
          const canvas = captureRoiCanvas();
          state.lastScannedFrameSig = getMotionSignature();
          await scanImageSource(canvas, 'auto');
        } catch {}
      }
    }, 250);

    clearInterval(state.autoTimer);
    const pollStep = Math.max(450, Math.round(state.settings.autoIntervalMs / 3));
    state.autoTimer = setInterval(async () => {
      if (!state.autoScan || state.isScanning) return;
      if (!isCameraTrackHealthy()) {
        recoverCameraIfNeeded(false);
        return;
      }

      const currSig = getMotionSignature();
      if (!currSig) return;

      if (!state.settings.smartMotion) {
        state.stableCounter++;
        if (state.stableCounter >= 3) {
          state.stableCounter = 0;
          try {
            const canvas = captureRoiCanvas();
            if (!isCanvasMostlyBlack(canvas)) {
              await scanImageSource(canvas, 'auto');
            }
          } catch {}
        }
        return;
      }

      const diffFromPrev = computeFrameDiff(currSig, state.lastFrameSig);
      const diffFromLastScan = computeFrameDiff(currSig, state.lastScannedFrameSig);
      state.lastFrameSig = currSig;

      if (diffFromLastScan >= 9.5 && diffFromPrev < 5.5) {
        state.stableCounter++;
        document.getElementById('roiHintText').textContent = 'AUTO: Phát hiện câu mới, giữ yên...';
        if (state.stableCounter >= 2) {
          state.stableCounter = 0;
          try {
            const canvas = captureRoiCanvas();
            if (!isCanvasMostlyBlack(canvas)) {
              state.lastScannedFrameSig = currSig;
              await scanImageSource(canvas, 'auto');
            }
          } catch {}
        }
      } else if (diffFromLastScan < 9.5) {
        state.stableCounter = 0;
        document.getElementById('roiHintText').textContent = 'AUTO: Đã khóa câu hiện tại — chuyển câu mới trên PC';
      } else {
        state.stableCounter = 0;
        document.getElementById('roiHintText').textContent = 'AUTO: Đang di chuyển camera...';
      }
    }, pollStep);
    showToast('Đã bật Quét liên tục — tự động bắt câu mới trên PC');
  } else {
    btn.classList.remove('auto-on');
    label.textContent = '🔄 Quét tự động';
    roiFrameEl.classList.remove('beam-active');
    document.getElementById('roiHintText').textContent = 'Đưa câu hỏi & đáp án vào khung';
    clearInterval(state.autoTimer);
    state.autoTimer = null;
  }
}

// ==================== HIỂN THỊ THẺ ĐÁP ÁN NỔI HUD ====================
function renderHudResult(data) {
  const hudCard = document.getElementById('hudCard');
  const badgesEl = document.getElementById('hudBadges');
  const qShortEl = document.getElementById('hudQuestionShort');
  const aShortEl = document.getElementById('hudAnswerShort');
  const mapNoteEl = document.getElementById('hudMappingNote');
  const timingEl = document.getElementById('hudTiming');
  const detailContent = document.getElementById('hudDetailContent');
  const mainRow = document.getElementById('hudMainRow');
  const multiListEl = document.getElementById('hudMultiList');

  hudCard.classList.remove('matched', 'not-matched', 'has-multi');
  roiFrameEl.classList.remove('state-matched', 'state-miss');

  const timingParts = [];
  if (data.total_ms) timingParts.push(`${(data.total_ms / 1000).toFixed(1)}s`);
  if (data.demoire_ms && data.demoire_strength !== 'off') timingParts.push(`Lọc ${data.demoire_ms}ms`);
  if (data.ai_ms) timingParts.push(`AI ${(data.ai_ms / 1000).toFixed(1)}s`);
  if (data.match_ms) timingParts.push(`Tìm ${data.match_ms}ms`);
  timingEl.textContent = timingParts.join(' · ');

  const seqTag = data.scan_seq ? `#${data.scan_seq} · ` : '';

  // Chế độ nhiều câu hỏi cùng lúc trong 1 khung chụp camera
  if (Array.isArray(data.multi_items) && data.multi_items.length >= 2) {
    const items = data.multi_items;
    const matchedCount = data.matched_count || items.filter((x) => x.matched && x.result).length;
    hudCard.classList.add('has-multi', matchedCount > 0 ? 'matched' : 'not-matched');
    roiFrameEl.classList.add(matchedCount > 0 ? 'state-matched' : 'state-miss');
    if (matchedCount > 0 && navigator.vibrate) navigator.vibrate(35);

    if (mainRow) mainRow.classList.add('hidden');
    if (multiListEl) {
      multiListEl.classList.remove('hidden');
      multiListEl.innerHTML = items
        .map((it) => {
          if (it.matched && it.result) {
            const r = it.result;
            const pcTag = r.pc_option_letter
              ? `<span class="badge badge-pc-letter" style="font-size:11px; padding:2px 7px;">CHỌN ${escapeHtml(r.pc_option_letter)}</span>`
              : '';
            const varTag =
              it.same_question_variants > 1
                ? Object.keys(it.scanned_options || {}).length > 0
                  ? `<span class="badge ${(r.option_set_score || 0) >= 65 ? 'badge-success' : 'badge-shuffle'}">A-D ${Math.round(r.option_set_score || 0)}%</span>`
                  : `<span class="badge badge-shuffle">⚠ ${it.same_question_variants} biến thể</span>`
                : '';
            return `
            <div class="hud-multi-item hit">
              <div class="hud-multi-top">
                <div class="hud-badges">
                  <span class="badge badge-neutral">${it.question_number ? `Câu ${escapeHtml(it.question_number)}` : `Câu ${it.index}`}</span>
                  ${pcTag}
                  <span class="badge badge-success">${Math.round(r.score)}%</span>
                  ${varTag}
                </div>
                ${r.is_shuffled ? `<span class="muted" style="font-size:10.5px;">🔀 Đảo từ ${escapeHtml(r.original_label)}</span>` : ''}
              </div>
              <div class="hud-multi-q">${escapeHtml(r.question_short)}</div>
              <div class="hud-multi-a">✔ ${escapeHtml(r.answer_short)}</div>
            </div>`;
          }
          return `
          <div class="hud-multi-item miss">
            <div class="hud-multi-top">
              <div class="hud-badges">
                <span class="badge badge-neutral">Câu ${it.index}</span>
                <span class="badge badge-danger">Dưới ngưỡng (${Math.round(it.best_score || 0)}%)</span>
              </div>
            </div>
            <div class="hud-multi-q">${escapeHtml(it.scanned_question_short || it.scanned_question || '(Không rõ)')}</div>
            <div class="hud-multi-a">Chưa đạt ≥ ${Math.round(it.min_score || 90)}% — chạm Chi tiết ↑ để xem gợi ý</div>
          </div>`;
        })
        .join('');
    }

    badgesEl.innerHTML =
      `<span class="badge ${matchedCount > 0 ? 'badge-success' : 'badge-danger'}">${matchedCount > 0 ? '✓' : '⚠'} ${seqTag}Đọc được ${items.length} câu · Khớp ${matchedCount}/${items.length}</span>`;
    mapNoteEl.textContent = 'Đã hiển thị đủ tất cả câu hỏi trong khung hình';

    detailContent.innerHTML =
      items
        .map((it) => {
          if (it.matched && it.result) {
            const r = it.result;
            const pcOpts = it.scanned_options || {};
            const dbOpts = r.options || {};
            const showOpts = Object.keys(pcOpts).length > 0 ? pcOpts : dbOpts;
            const activeLetter = Object.keys(pcOpts).length > 0 ? r.pc_option_letter : r.original_label;
            const optsHtml = Object.keys(showOpts).length
              ? `<div class="option-grid" style="margin-top:6px;">
                  ${Object.keys(showOpts)
                    .map(
                      (k) => `<div class="opt-row ${k === activeLetter ? 'is-correct' : ''}">
                        <strong>${escapeHtml(k)}.</strong>
                        <span>${escapeHtml(showOpts[k])}</span>
                      </div>`
                    )
                    .join('')}
                </div>`
              : '';
            return `
            <div class="detail-box" style="border-color: rgba(52,211,153,0.45);">
              <div class="detail-title" style="color:var(--success-bright);">Câu ${it.index} · Khớp ${Math.round(r.score)}%${r.pc_option_letter ? ` · PC: CHỌN ${escapeHtml(r.pc_option_letter)}` : ''}${r.sheet_name ? ` · ${escapeHtml(r.sheet_name)}` : ''}</div>
              <div style="font-size:12.5px; margin-bottom:4px;">${escapeHtml(r.question_full)}</div>
              <div style="font-size:13.5px; font-weight:800; color:#d1fae5;">✔ ${escapeHtml(r.answer_full)}</div>
              ${r.explanation ? `<div class="muted" style="margin-top:4px;">💡 ${escapeHtml(r.explanation)}</div>` : ''}
              ${optsHtml}
            </div>`;
          }
          const bestCand = (it.candidates || [])[0];
          return `
          <div class="detail-box" style="border-color: rgba(245,158,11,0.45);">
            <div class="detail-title" style="color:#fcd34d;">Câu ${it.index} · Chưa đạt ngưỡng (cao nhất ${Math.round(it.best_score || 0)}%)</div>
            <div style="font-size:12.5px;"><b>Đọc được:</b> ${escapeHtml(it.scanned_question || '(Trống)')}</div>
            ${bestCand ? `<div class="muted" style="margin-top:4px;">Gần nhất (${Math.round(bestCand.score)}%): ${escapeHtml(bestCand.answer_short)}</div>` : ''}
          </div>`;
        })
        .join('') +
      (data.cleaned_image_url
        ? `<div class="detail-box">
             <div class="detail-title">Ảnh sau khi xóa sọc màn hình PC</div>
             <img class="cleaned-preview-img" src="${data.cleaned_image_url}" alt="Ảnh sau xóa sọc" />
           </div>`
        : '');
    return;
  }

  if (mainRow) mainRow.classList.remove('hidden');
  if (multiListEl) {
    multiListEl.classList.add('hidden');
    multiListEl.innerHTML = '';
  }

  if (data.matched && data.result) {
    const r = data.result;
    hudCard.classList.add('matched');
    roiFrameEl.classList.add('state-matched');
    if (navigator.vibrate) navigator.vibrate(35);

    const badgeHtml = [];
    if (r.pc_option_letter) {
      badgeHtml.push(`<span class="badge badge-pc-letter">PC: CHỌN ${escapeHtml(r.pc_option_letter)}</span>`);
    }
    badgeHtml.push(`<span class="badge badge-success">✓ ${seqTag}Khớp ${Math.round(r.score)}%</span>`);
    if (data.same_question_variants > 1) {
      const hasPcOpts = Object.keys(data.scanned_options || {}).length > 0;
      if (hasPcOpts) {
        const optCls = (r.option_set_score || 0) >= 65 ? 'badge-success' : 'badge-shuffle';
        badgeHtml.push(`<span class="badge ${optCls}">🧩 Bộ A-D ${Math.round(r.option_set_score || 0)}%</span>`);
      } else {
        badgeHtml.push(`<span class="badge badge-shuffle">⚠ ${data.same_question_variants} biến thể</span>`);
      }
    }
    if (r.is_shuffled) {
      badgeHtml.push(`<span class="badge badge-shuffle">🔀 Đã đảo (gốc ${escapeHtml(r.original_label)})</span>`);
    } else if (r.original_label && r.pc_option_letter) {
      badgeHtml.push(`<span class="badge badge-neutral">Đúng gốc ${escapeHtml(r.original_label)}</span>`);
    }
    badgesEl.innerHTML = badgeHtml.join('');

    qShortEl.textContent = `Hỏi: ${r.question_short}`;
    aShortEl.textContent = `✔ ${r.answer_short}`;
    mapNoteEl.textContent = r.mapping_note || `Nguồn: ${r.dataset_name}`;

    const pcOpts = data.scanned_options || {};
    const pcOptKeys = Object.keys(pcOpts);
    const dbOpts = r.options || {};
    const dbOptKeys = Object.keys(dbOpts);
    const optsHtml =
      pcOptKeys.length > 0
        ? `<div class="detail-box">
             <div class="detail-title">Các phương án trên màn hình PC ${r.is_shuffled ? '(Đã đảo thứ tự)' : ''}</div>
             <div class="option-grid">
               ${pcOptKeys
                 .map(
                   (k) => `<div class="opt-row ${k === r.pc_option_letter ? 'is-correct' : ''}">
                     <strong>${escapeHtml(k)}.</strong>
                     <span>${escapeHtml(pcOpts[k])}</span>
                   </div>`
                 )
                 .join('')}
             </div>
           </div>`
        : dbOptKeys.length > 0
          ? `<div class="detail-box">
               <div class="detail-title">Các phương án gốc trong kho</div>
               <div class="option-grid">
                 ${dbOptKeys
                   .map(
                     (k) => `<div class="opt-row ${k === r.original_label ? 'is-correct' : ''}">
                       <strong>${escapeHtml(k)}.</strong>
                       <span>${escapeHtml(dbOpts[k])}</span>
                     </div>`
                   )
                   .join('')}
               </div>
             </div>`
          : '';

    const otherVariants = data.same_question_variants > 1 ? (data.candidates || []).slice(1) : [];
    const variantsHtml = otherVariants.length
      ? `<div class="detail-box" style="border-color: rgba(245,158,11,0.45);">
           <div class="detail-title" style="color: #fcd34d;">Các biến thể khác cùng đề bài (${data.same_question_variants} biến thể trong kho)</div>
           <div class="list-stack" style="margin-top:6px;">
             ${otherVariants
               .map((v, idx) => {
                 const vOpts = Object.entries(v.options || {})
                   .map(([k, val]) => `${k}. ${val}`)
                   .join(' · ');
                 return `
                 <div class="item-card" style="padding:8px 10px;">
                   <div class="row-wrap" style="justify-content:space-between;">
                     <span class="badge badge-neutral">Biến thể #${idx + 2}${pcOptKeys.length ? ` · Bộ A-D ${Math.round(v.option_set_score || 0)}%` : ''}</span>
                     <span class="muted">${escapeHtml(v.sheet_name || v.dataset_name || '')}</span>
                   </div>
                   <div style="font-size:13px; font-weight:700; color:#fde68a;">✔ ${escapeHtml(v.answer_full)}</div>
                   ${vOpts ? `<div class="muted" style="font-size:11.5px;">${escapeHtml(vOpts)}</div>` : ''}
                 </div>`;
               })
               .join('')}
           </div>
         </div>`
      : '';

    detailContent.innerHTML = `
      <div class="detail-box">
        <div class="detail-title">Câu hỏi gốc trong kho (${escapeHtml(r.dataset_name)}${r.sheet_name ? ` · ${escapeHtml(r.sheet_name)}` : ''})</div>
        <div style="font-size:13px;">${escapeHtml(r.question_full)}</div>
      </div>
      <div class="detail-box" style="border-color: rgba(52,211,153,0.45);">
        <div class="detail-title" style="color: var(--success-bright);">Đáp án đúng đầy đủ</div>
        <div style="font-size:14px; font-weight:700; color:#d1fae5;">${escapeHtml(r.answer_full)}</div>
        ${r.explanation ? `<div class="muted" style="margin-top:6px;">💡 ${escapeHtml(r.explanation)}</div>` : ''}
      </div>
      ${optsHtml}
      ${variantsHtml}
      ${
        data.cleaned_image_url
          ? `<div class="detail-box">
               <div class="detail-title">Ảnh sau khi xóa sọc màn hình PC</div>
               <img class="cleaned-preview-img" src="${data.cleaned_image_url}" alt="Ảnh sau xóa sọc" />
             </div>`
          : ''
      }
    `;
  } else {
    hudCard.classList.add('not-matched');
    roiFrameEl.classList.add('state-miss');

    badgesEl.innerHTML = `<span class="badge badge-danger">${seqTag}Chưa đạt ≥ ${Math.round(data.min_score || 90)}%</span>
      <span class="badge badge-neutral">Cao nhất: ${Math.round(data.best_score || 0)}%</span>`;
    qShortEl.textContent = data.scanned_question_short
      ? `Đọc được: ${data.scanned_question_short}`
      : 'Chưa đọc được câu hỏi rõ ràng từ ảnh';
    aShortEl.textContent = data.message || 'Không tìm thấy câu hỏi khớp trên 90%';
    mapNoteEl.textContent = 'Đưa gần màn PC hơn hoặc chạm thẻ để xem câu gần giống nhất';

    const candList = (data.candidates || [])
      .map(
        (c) => `
      <div class="item-card miss">
        <div class="row" style="justify-content:space-between;">
          <span class="badge badge-neutral">Khớp ${Math.round(c.score)}%</span>
          <span class="muted">${escapeHtml(c.dataset_name)}</span>
        </div>
        <div style="font-size:12.5px;">${escapeHtml(c.question_short)}</div>
        <div style="font-size:13px; font-weight:700; color:#fde68a;">Gợi ý: ${escapeHtml(c.answer_short)}</div>
      </div>`
      )
      .join('');

    detailContent.innerHTML = `
      <div class="detail-box">
        <div class="detail-title">Văn bản đọc được từ màn hình</div>
        <div style="font-size:12.5px;">${escapeHtml(data.scanned_question || '(Trống)')}</div>
      </div>
      ${
        candList
          ? `<div class="detail-box"><div class="detail-title">Các câu gần giống nhất (dưới ngưỡng 90%)</div><div class="list-stack" style="margin-top:6px;">${candList}</div></div>`
          : ''
      }
      ${
        data.cleaned_image_url
          ? `<div class="detail-box">
               <div class="detail-title">Ảnh sau khi xóa sọc màn hình PC</div>
               <img class="cleaned-preview-img" src="${data.cleaned_image_url}" alt="Ảnh sau xóa sọc" />
             </div>`
          : ''
      }
    `;
  }
}

function renderHudError(msg, seqNum = null) {
  const hudCard = document.getElementById('hudCard');
  hudCard.classList.remove('matched', 'has-multi');
  hudCard.classList.add('not-matched');
  const mainRow = document.getElementById('hudMainRow');
  const multiList = document.getElementById('hudMultiList');
  if (mainRow) mainRow.classList.remove('hidden');
  if (multiList) multiList.classList.add('hidden');
  const tag = seqNum ? `#${seqNum} · ` : '';
  document.getElementById('hudBadges').innerHTML = `<span class="badge badge-danger">⚠ ${tag}Lỗi quét</span>`;
  document.getElementById('hudAnswerShort').textContent = msg;
  document.getElementById('hudDetailContent').innerHTML = `
    <div class="detail-box" style="border-color: rgba(239,68,68,0.45);">
      <div class="detail-title" style="color:#fca5a5;">Chi tiết lỗi</div>
      <div style="font-size:12.5px; word-break:break-word;">${escapeHtml(msg)}</div>
    </div>`;
}

function setHudExpanded(expanded) {
  state.hudExpanded = Boolean(expanded);
  const card = document.getElementById('hudCard');
  const details = document.getElementById('hudDetails');
  const label = document.getElementById('hudExpandLabel');
  if (state.hudExpanded) {
    card.classList.add('expanded');
    details.classList.remove('hidden');
    label.textContent = 'Thu gọn ↓';
  } else {
    card.classList.remove('expanded');
    details.classList.add('hidden');
    label.textContent = 'Chi tiết ↑';
  }
}

function toggleHudExpand() {
  setHudExpanded(!state.hudExpanded);
}

function bindHudSwipeGestures() {
  const grabber = document.getElementById('hudGrabber');
  const summary = document.getElementById('hudSummary');
  const details = document.getElementById('hudDetails');

  let startY = null;
  let startTime = 0;

  const onStart = (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    startTime = Date.now();
  };

  const onEnd = (e) => {
    if (startY === null || !e.changedTouches || !e.changedTouches.length) return;
    const dy = e.changedTouches[0].clientY - startY;
    const dt = Date.now() - startTime;
    startY = null;
    if (dt < 700) {
      if (dy > 26) {
        setHudExpanded(false);
      } else if (dy < -26) {
        setHudExpanded(true);
      }
    }
  };

  [grabber, summary].forEach((el) => {
    if (!el) return;
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchend', onEnd, { passive: true });
  });

  if (details) {
    let detStartY = null;
    details.addEventListener(
      'touchstart',
      (e) => {
        if (details.scrollTop <= 2 && e.touches?.length === 1) {
          detStartY = e.touches[0].clientY;
        } else {
          detStartY = null;
        }
      },
      { passive: true }
    );
    details.addEventListener(
      'touchend',
      (e) => {
        if (detStartY === null || !e.changedTouches?.length) return;
        const dy = e.changedTouches[0].clientY - detStartY;
        detStartY = null;
        if (dy > 44 && details.scrollTop <= 2) {
          setHudExpanded(false);
        }
      },
      { passive: true }
    );
  }
}

// ==================== LỌC SỌC PC PILL ====================
const DEMOIRE_CYCLE = ['standard', 'strong', 'light', 'off'];
const DEMOIRE_LABELS = {
  standard: 'Sọc: Chuẩn',
  strong: 'Sọc: Mạnh',
  light: 'Sọc: Nhẹ',
  off: 'Sọc: Tắt',
};

function renderDemoirePill() {
  const s = state.settings.demoireStrength;
  const pill = document.getElementById('btnToggleDemoire');
  const dot = document.getElementById('demoireDot');
  document.getElementById('demoirePillText').textContent = DEMOIRE_LABELS[s] || 'Khử sọc: Chuẩn';
  pill.classList.remove('active-green', 'active-warn');
  if (s === 'off') {
    pill.classList.add('active-warn');
    dot.classList.add('off');
  } else {
    pill.classList.add('active-green');
    dot.classList.remove('off');
  }
}

function cycleDemoire() {
  const idx = DEMOIRE_CYCLE.indexOf(state.settings.demoireStrength);
  state.settings.demoireStrength = DEMOIRE_CYCLE[(idx + 1) % DEMOIRE_CYCLE.length];
  saveSettings();
  renderDemoirePill();
  syncSettingsForm();
  showToast(`Bộ lọc xóa sọc màn PC: ${DEMOIRE_LABELS[state.settings.demoireStrength]}`);
}

// ==================== KHO DỮ LIỆU NGUỒN (INDEXEDDB) ====================
async function refreshDatasetsUI() {
  try {
    state.datasets = await listDatasets();
    const activeQs = await getCachedActiveQuestions(true);
    document.getElementById('datasetCountLabel').textContent = `Nguồn (${activeQs.length})`;
    document.getElementById('totalStoredLabel').textContent = `${activeQs.length} câu đang bật`;

    const box = document.getElementById('datasetList');
    if (!state.datasets.length) {
      box.innerHTML = `<div class="muted">Chưa có bộ dữ liệu nào trên máy. Bấm "⚡ Nạp bộ mẫu" hoặc chọn file Excel/CSV ở trên.</div>`;
      return;
    }

    box.innerHTML = state.datasets
      .map(
        (d) => `
      <div class="item-card ${d.is_active ? 'hit' : ''}">
        <div class="row" style="justify-content:space-between;">
          <div>
            <strong>${escapeHtml(d.name)}</strong>
            <div class="muted">${d.question_count} câu hỏi · ${escapeHtml(d.source_filename || 'Thủ công')}</div>
          </div>
          <div class="row">
            <button class="btn btn-sm ${d.is_active ? 'btn-success' : 'btn-secondary'}" data-toggle-ds="${d.id}" data-next-active="${d.is_active ? '0' : '1'}">
              ${d.is_active ? 'Đang bật' : 'Đã tắt'}
            </button>
            <button class="btn btn-sm btn-danger" data-del-ds="${d.id}">Xóa</button>
          </div>
        </div>
      </div>`
      )
      .join('');

    box.querySelectorAll('[data-toggle-ds]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await setDatasetActive(btn.dataset.toggleDs, btn.dataset.nextActive === '1');
        await refreshDatasetsUI();
        await renderDbSearch();
      });
    });

    box.querySelectorAll('[data-del-ds]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Xóa bộ dữ liệu này khỏi bộ nhớ máy?')) return;
        await deleteDataset(btn.dataset.delDs);
        showToast('Đã xóa bộ dữ liệu');
        await refreshDatasetsUI();
        await renderDbSearch();
      });
    });
  } catch (err) {
    console.error(err);
  }
}

function renderImportSamplePreview(samples) {
  const box = document.getElementById('importSamplePreview');
  if (!box) return;
  if (!samples || !samples.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML =
    `<div class="muted" style="font-weight:700; color:#93c5fd;">Xem trước ${samples.length} câu đầu sẽ được lưu (kiểm tra xem đúng cột Câu hỏi & Đáp án chưa):</div>` +
    samples
      .map((s, i) => {
        const optKeys = Object.keys(s.options || {});
        const metaParts = [];
        if (s.sheet_name) metaParts.push(s.sheet_name);
        if (optKeys.length) metaParts.push(`A-D: ${optKeys.join('/')}`);
        const metaNote = metaParts.length ? ` <span class="muted">(${escapeHtml(metaParts.join(' · '))})</span>` : '';
        return `
      <div class="item-card" style="padding:8px 10px;">
        <div style="font-size:12px;"><b>Hỏi ${i + 1}:</b> ${escapeHtml(s.question_text)}${metaNote}</div>
        <div style="font-size:12.5px; font-weight:700; color:var(--success-bright);">✔ Đáp án: ${escapeHtml(s.answer_text)}</div>
      </div>`;
      })
      .join('');
}

async function refreshImportPreviewOnColChange() {
  if (!state.selectedImportFile || state.selectedImportFile.name.toLowerCase().endsWith('.json')) return;
  try {
    const sheetSel = document.getElementById('importSheetSelect');
    const info = await previewSourceFile(state.selectedImportFile, {
      sheetName: sheetSel ? sheetSel.value : 'ALL',
      questionCol: document.getElementById('importQCol').value,
      answerCol: document.getElementById('importACol').value,
    });
    renderImportSamplePreview(info.sample_preview || []);
  } catch {}
}

async function handleImportSheetChange() {
  if (!state.selectedImportFile || state.selectedImportFile.name.toLowerCase().endsWith('.json')) return;
  try {
    const sheetSel = document.getElementById('importSheetSelect');
    const selectedSheet = sheetSel ? sheetSel.value : 'ALL';
    const info = await previewSourceFile(state.selectedImportFile, { sheetName: selectedSheet });
    const headers = info.headers || [];
    const isAllMulti = selectedSheet === 'ALL' && (info.sheets || []).length > 1;
    const colOptionsHtml =
      (isAllMulti ? '<option value="auto">✨ Tự động nhận diện riêng từng sheet (Khuyên dùng)</option>' : '') +
      headers.map((h, i) => `<option value="${i}">Cột ${i + 1}: ${escapeHtml(h)}</option>`).join('');

    const qSel = document.getElementById('importQCol');
    const aSel = document.getElementById('importACol');
    qSel.innerHTML = colOptionsHtml;
    aSel.innerHTML = colOptionsHtml;
    if (isAllMulti) {
      qSel.value = 'auto';
      aSel.value = 'auto';
    } else {
      qSel.value = String(info.question_col ?? 0);
      aSel.value = String(info.answer_col ?? 1);
    }
    renderImportSamplePreview(info.sample_preview || []);
  } catch {}
}

async function handleSelectImportFile(file) {
  state.selectedImportFile = file;
  const previewBox = document.getElementById('importPreviewBox');
  const sheetRow = document.getElementById('importSheetRow');
  const sheetSel = document.getElementById('importSheetSelect');
  document.getElementById('importDatasetName').value = file.name.replace(/\.[^.]+$/, '');

  if (file.name.toLowerCase().endsWith('.json')) {
    previewBox.classList.remove('hidden');
    sheetRow.classList.add('hidden');
    document.getElementById('importQCol').innerHTML = '<option value="auto">Tự động (JSON)</option>';
    document.getElementById('importACol').innerHTML = '<option value="auto">Tự động (JSON)</option>';
    document.getElementById('importDetectInfo').textContent = 'File JSON — sẵn sàng lưu vào bộ nhớ máy.';
    renderImportSamplePreview([]);
    return;
  }

  try {
    const info = await previewSourceFile(file);
    const headers = info.headers || [];
    const sheets = info.sheets || [];
    const multiSheet = sheets.length > 1;

    if (multiSheet) {
      sheetRow.classList.remove('hidden');
      sheetSel.innerHTML =
        `<option value="ALL">📚 Tất cả ${sheets.length} sheet (Tổng ~${info.total_rows} dòng)</option>` +
        sheets.map((s) => `<option value="${escapeHtml(s.name)}">Sheet: ${escapeHtml(s.name)} (~${s.total_rows} dòng)</option>`).join('');
      sheetSel.value = 'ALL';
    } else {
      sheetRow.classList.add('hidden');
      sheetSel.innerHTML = '<option value="ALL">Tất cả</option>';
    }

    const colOptionsHtml =
      (multiSheet ? '<option value="auto">✨ Tự động nhận diện riêng từng sheet (Khuyên dùng)</option>' : '') +
      headers.map((h, i) => `<option value="${i}">Cột ${i + 1}: ${escapeHtml(h)}</option>`).join('');

    const qSel = document.getElementById('importQCol');
    const aSel = document.getElementById('importACol');
    qSel.innerHTML = colOptionsHtml;
    aSel.innerHTML = colOptionsHtml;

    if (multiSheet) {
      qSel.value = 'auto';
      aSel.value = 'auto';
    } else {
      qSel.value = String(info.question_col ?? 0);
      aSel.value = String(info.answer_col ?? 1);
    }

    const optKeys = Object.keys(info.option_cols || {});
    const sheetNamesText = multiSheet ? ` · Các sheet: ${sheets.map((s) => `${s.name} (${s.total_rows})`).join(', ')}` : '';
    const skippedNote =
      info.skipped_sheets > 0
        ? ` · Tự bỏ qua ${info.skipped_sheets} sheet thống kê (${(info.skipped_sheet_names || []).join(', ')})`
        : '';
    const hdrRowNote = info.header_row_idx >= 0 ? ` · Dòng tiêu đề: #${info.header_row_idx + 1}` : '';
    document.getElementById('importDetectInfo').textContent =
      `Phát hiện ${sheets.length} sheet câu hỏi, tổng ~${info.total_rows} dòng${hdrRowNote}${sheetNamesText}${skippedNote}` +
      (optKeys.length ? ` · Cột đáp án A-D: ${optKeys.join(', ')}` : '');
    renderImportSamplePreview(info.sample_preview || []);
    previewBox.classList.remove('hidden');
  } catch (err) {
    showToast(err.message, 3500);
  }
}

async function confirmImportDataset() {
  if (!state.selectedImportFile) return;
  const btn = document.getElementById('btnConfirmImport');
  btn.disabled = true;
  btn.textContent = 'Đang đọc hết các sheet & lưu...';

  try {
    const sheetSel = document.getElementById('importSheetSelect');
    const parsed = await parseSourceFile(state.selectedImportFile, {
      sheetName: sheetSel ? sheetSel.value : 'ALL',
      questionCol: document.getElementById('importQCol').value,
      answerCol: document.getElementById('importACol').value,
    });
    const items = parsed.items || [];
    const sheetStats = parsed.sheet_stats || [];
    const name = document.getElementById('importDatasetName').value.trim() || state.selectedImportFile.name;
    const res = await createDatasetWithQuestions(name, state.selectedImportFile.name, items, { deduplicate: true });

    const sheetMsg = sheetStats.length > 1 ? ` từ ${sheetStats.length} sheet` : '';
    const mergeMsg = res.total_merged > 0 ? ` · Đã gộp ${res.total_merged} câu trùng` : '';
    if (res.imported_count === 0 && res.total_merged > 0) {
      showToast(`Toàn bộ ${res.total_merged} câu đã có sẵn (trùng câu hỏi & đáp án) — đã tự động gộp!`, 4200);
    } else {
      showToast(`Đã lưu ${res.imported_count} câu mới${sheetMsg}${mergeMsg}!`, 4000);
    }
    document.getElementById('importPreviewBox').classList.add('hidden');
    document.getElementById('datasetFileInput').value = '';
    state.selectedImportFile = null;
    await refreshDatasetsUI();
    await renderDbSearch();
  } catch (err) {
    showToast(err.message, 3500);
  } finally {
    btn.disabled = false;
    btn.textContent = '💾 Lưu vào bộ nhớ App';
  }
}

async function loadSampleDataset() {
  const items = getSampleQuestionObjects();
  const res = await createDatasetWithQuestions('Bộ đề mẫu CNTT (Test nhanh)', 'de_mau_cntt.xlsx', items, { deduplicate: true });
  if (res.imported_count === 0 && res.total_merged > 0) {
    showToast(`Bộ mẫu đã có sẵn trong kho (${res.total_merged} câu trùng đã được gộp)!`, 3200);
  } else {
    const mergeMsg = res.total_merged > 0 ? ` · Gộp ${res.total_merged} câu trùng` : '';
    showToast(`Đã nạp ${res.imported_count} câu hỏi mẫu vào bộ nhớ máy${mergeMsg}!`, 3200);
  }
  await refreshDatasetsUI();
  await renderDbSearch();
}

async function handleDedupeAll() {
  const res = await deduplicateAllStoredQuestions();
  if (res.removed_duplicates === 0) {
    showToast(`Kho sạch đẹp — không có câu nào trùng (đang có ${res.remaining_questions} câu).`, 3000);
  } else {
    showToast(`Đã gộp ${res.removed_duplicates} câu trùng (câu hỏi & đáp án) · Còn ${res.remaining_questions} câu duy nhất!`, 3800);
  }
  await refreshDatasetsUI();
  await renderDbSearch();
}

async function renderDbSearch() {
  const q = document.getElementById('searchDbInput').value.trim();
  const items = await searchQuestions(q, 40);
  const listEl = document.getElementById('dbQuestionsList');
  if (!items.length) {
    listEl.innerHTML = `<div class="muted">Không có câu hỏi nào khớp từ khóa.</div>`;
    return;
  }
  listEl.innerHTML = items
    .map((it) => {
      const opts = it.options || {};
      const optKeys = Object.keys(opts);
      const optsHtml = optKeys.length
        ? `<div class="option-grid" style="margin-top:6px;">
            ${optKeys
              .map(
                (k) => `<div class="opt-row ${k === it.original_label ? 'is-correct' : ''}">
                  <strong>${escapeHtml(k)}.</strong>
                  <span>${escapeHtml(opts[k])}</span>
                </div>`
              )
              .join('')}
          </div>`
        : '';
      return `
      <div class="item-card hit">
        <div class="row" style="justify-content:space-between;">
          <span class="muted">${escapeHtml(it.dataset_name || '')}${it.sheet_name ? ` · ${escapeHtml(it.sheet_name)}` : ''}</span>
          ${it.original_label ? `<span class="badge badge-success">Gốc ${escapeHtml(it.original_label)}</span>` : ''}
        </div>
        <div style="font-size:13px; font-weight:600;">${escapeHtml(it.question_text)}</div>
        <div style="font-size:13.5px; font-weight:800; color:var(--success-bright);">✔ ${escapeHtml(it.answer_text)}</div>
        ${
          optsHtml || it.explanation
            ? `<details>
                <summary class="muted" style="cursor:pointer; color:#93c5fd;">Xem chi tiết phương án & giải thích ▾</summary>
                ${optsHtml}
                ${it.explanation ? `<div class="muted" style="margin-top:6px;">💡 ${escapeHtml(it.explanation)}</div>` : ''}
              </details>`
            : ''
        }
      </div>`;
    })
    .join('');
}

// ==================== TRA CỨU NHIỀU ẢNH, PDF & TEST VĂN BẢN ====================
function renderBatchResultsHtml(items) {
  if (!items || !items.length) {
    return `<div class="muted">Không trích xuất được câu hỏi nào.</div>`;
  }
  return items
    .map((it) => {
      const qNumLabel = it.question_number ? `Câu ${escapeHtml(it.question_number)}` : `Câu #${it.index || ''}`;
      const qPrefixInline = it.question_number ? `<strong style="color:#93c5fd;">Câu ${escapeHtml(it.question_number)}:</strong> ` : '';
      if (it.matched && it.result) {
        const r = it.result;
        const variantBadge =
          it.same_question_variants > 1
            ? Object.keys(it.scanned_options || {}).length > 0
              ? `<span class="badge ${(r.option_set_score || 0) >= 65 ? 'badge-success' : 'badge-shuffle'}">🧩 Bộ A-D ${Math.round(r.option_set_score || 0)}%</span>`
              : `<span class="badge badge-shuffle">⚠ ${it.same_question_variants} biến thể</span>`
            : '';
        const showOpts = Object.keys(it.scanned_options || {}).length > 0 ? it.scanned_options : r.options || {};
        const activeLetter = Object.keys(it.scanned_options || {}).length > 0 ? r.pc_option_letter : r.original_label;
        const optsHtml = Object.keys(showOpts).length
          ? `<div class="option-grid" style="margin-top:6px;">
              ${Object.keys(showOpts)
                .map(
                  (k) => `<div class="opt-row ${k === activeLetter ? 'is-correct' : ''}">
                    <strong>${escapeHtml(k)}.</strong>
                    <span>${escapeHtml(showOpts[k])}</span>
                  </div>`
                )
                .join('')}
            </div>`
          : '';
        return `
        <div class="item-card hit">
          <div class="row-wrap" style="justify-content:space-between;">
            <div class="hud-badges">
              <span class="badge badge-neutral" style="font-weight:800;">${qNumLabel}</span>
              ${r.pc_option_letter ? `<span class="badge badge-pc-letter">Chọn ${escapeHtml(r.pc_option_letter)}</span>` : ''}
              <span class="badge badge-success">Khớp ${Math.round(r.score)}%</span>
              ${variantBadge}
              ${r.is_shuffled ? `<span class="badge badge-shuffle">🔀 Đảo từ ${escapeHtml(r.original_label)}</span>` : ''}
            </div>
            <span class="muted">${r.sheet_name ? escapeHtml(r.sheet_name) : ''}</span>
          </div>
          <div style="font-size:12.5px; color:#cbd5e1;">${qPrefixInline}${escapeHtml(r.question_short)}</div>
          <div style="font-size:14px; font-weight:800; color:var(--success-bright);">✔ ${escapeHtml(r.answer_short)}</div>
          <details>
            <summary class="muted" style="cursor:pointer;">Xem toàn văn câu hỏi, A/B/C/D & đáp án</summary>
            <div style="margin-top:6px; font-size:12.5px;">
              <div><b>Câu hỏi:</b> ${escapeHtml(r.question_full)}</div>
              <div style="margin-top:4px; color:#d1fae5;"><b>Đáp án đầy đủ:</b> ${escapeHtml(r.answer_full)}</div>
              ${r.explanation ? `<div class="muted" style="margin-top:4px;">💡 ${escapeHtml(r.explanation)}</div>` : ''}
              ${optsHtml}
            </div>
          </details>
        </div>`;
      }
      const bestCand = (it.candidates || [])[0];
      return `
      <div class="item-card miss">
        <div class="row" style="justify-content:space-between;">
          <div class="hud-badges">
            <span class="badge badge-neutral" style="font-weight:800;">${qNumLabel}</span>
            <span class="badge badge-danger">Dưới ngưỡng (${Math.round(it.best_score || 0)}%)</span>
          </div>
        </div>
        <div style="font-size:12.5px;">${qPrefixInline}${escapeHtml(it.scanned_question_short || it.scanned_question || '(Không rõ)')}</div>
        ${bestCand ? `<div class="muted">Gần nhất (${Math.round(bestCand.score)}%): ${escapeHtml(bestCand.answer_short)}</div>` : ''}
      </div>`;
    })
    .join('');
}

function renderBatchResults(containerEl, items) {
  containerEl.innerHTML = renderBatchResultsHtml(items);
}

function renderUploadSelectedList() {
  const listEl = document.getElementById('uploadSelectedList');
  const clearBtn = document.getElementById('btnClearUploadImgs');
  const previewBtn = document.getElementById('btnPreviewDemoire');
  const scanBtn = document.getElementById('btnScanUploadedImg');
  const count = state.selectedUploadImgs.length;

  previewBtn.disabled = count === 0;
  scanBtn.disabled = count === 0;
  scanBtn.textContent = count > 1 ? `🔍 Quét & Tìm Đáp Án (${count} ảnh)` : '🔍 Quét & Tìm Đáp Án';
  if (clearBtn) clearBtn.classList.toggle('hidden', count === 0);

  if (!count) {
    listEl.classList.add('hidden');
    listEl.innerHTML = '';
    return;
  }

  listEl.classList.remove('hidden');
  listEl.innerHTML = state.selectedUploadImgs
    .map(
      (entry, idx) => `
    <div class="upload-file-chip">
      <button type="button" class="upload-file-remove" data-rm-upload="${entry.id}" title="Bỏ ảnh này">✕</button>
      <img src="${entry.url}" alt="Ảnh ${idx + 1}" />
      <div class="upload-file-name" title="${escapeHtml(entry.file.name)}">#${idx + 1} · ${escapeHtml(entry.file.name)}</div>
    </div>`
    )
    .join('');

  listEl.querySelectorAll('[data-rm-upload]').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeUploadImageById(Number(btn.dataset.rmUpload));
    });
  });
}

function addUploadImages(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && (f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|heic)$/i.test(f.name || '')));
  if (!files.length) return 0;
  for (const file of files) {
    state.uploadSeq += 1;
    state.selectedUploadImgs.push({
      id: state.uploadSeq,
      file,
      url: URL.createObjectURL(file),
    });
  }
  document.getElementById('demoireCompareBox').classList.add('hidden');
  renderUploadSelectedList();
  return files.length;
}

function removeUploadImageById(id) {
  const idx = state.selectedUploadImgs.findIndex((x) => x.id === id);
  if (idx >= 0) {
    URL.revokeObjectURL(state.selectedUploadImgs[idx].url);
    state.selectedUploadImgs.splice(idx, 1);
  }
  renderUploadSelectedList();
}

function clearUploadImages() {
  for (const entry of state.selectedUploadImgs) {
    URL.revokeObjectURL(entry.url);
  }
  state.selectedUploadImgs = [];
  document.getElementById('demoireCompareBox').classList.add('hidden');
  document.getElementById('uploadBatchSummary').classList.add('hidden');
  document.getElementById('uploadImageResults').innerHTML = '';
  renderUploadSelectedList();
}

async function previewDemoireOnUpload() {
  const first = state.selectedUploadImgs[0];
  if (!first) return;
  const btn = document.getElementById('btnPreviewDemoire');
  btn.disabled = true;
  btn.textContent = 'Đang xóa sọc...';

  try {
    document.getElementById('imgBefore').src = first.url;
    const strengthSel = document.getElementById('uploadDemoireStrength');
    const chosen = strengthSel ? strengthSel.value : 'heavy';
    const strength = chosen === 'off' ? 'heavy' : chosen;
    const res = await removePcScreenMoireClient(first.file, { strength, maxSide: 1600, quality: 0.88 });
    document.getElementById('imgAfter').src = res.cleanedDataUrl;
    document.getElementById('demoireStatsText').textContent =
      `Ảnh #1 (${first.file.name}): Đã xóa sọc 2 chiều ngay trên máy trong ${res.elapsedMs} ms (mức ${res.strength} · ${res.width}×${res.height}px).`;
    document.getElementById('demoireCompareBox').classList.remove('hidden');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Xem xóa sọc Trước/Sau';
  }
}

async function processOneUploadImage(file, demoireStrength, multi, dbQuestions, minScore) {
  const t0 = performance.now();
  const cleaned = await removePcScreenMoireClient(file, {
    strength: demoireStrength,
    maxSide: 1600,
    quality: 0.88,
  });

  const visionRes = await extractFromImageVision(cleaned.cleanedBase64, state.settings, multi);
  if (visionRes.modelSwitched && visionRes.resolvedModel) {
    state.settings.model = visionRes.resolvedModel;
    saveSettings();
    syncSettingsForm();
  }

  const extracted =
    Array.isArray(visionRes.items) && visionRes.items.length
      ? visionRes.items
      : visionRes.question
        ? [{ number: '', question: visionRes.question, options: visionRes.options || {} }]
        : [];

  let matchedCount = 0;
  const results = [];
  for (let i = 0; i < extracted.length; i++) {
    const it = extracted[i];
    const m = matchQuestion(it.question, dbQuestions, it.options || {}, minScore, 5);
    if (m.matched && m.result) {
      matchedCount++;
      await recordScanHistory({
        source_type: 'upload',
        ocr_engine: visionRes.engine,
        scanned_question: it.question,
        matched_question_short: m.result.question_short,
        matched_answer_short: m.result.answer_short,
        pc_option_letter: m.result.pc_option_letter,
        is_shuffled: m.result.is_shuffled,
        score: m.result.score,
        matched: true,
      });
    }
    results.push({ index: i + 1, question_number: it.number || '', ...m });
  }

  return {
    filename: file.name,
    demoire_ms: cleaned.elapsedMs,
    ai_ms: visionRes.aiMs || 0,
    total_ms: Math.round(performance.now() - t0),
    total_questions_found: results.length,
    matched_count: matchedCount,
    results,
    error: '',
  };
}

async function scanUploadedImage() {
  const entries = [...state.selectedUploadImgs];
  if (!entries.length) return;

  const btn = document.getElementById('btnScanUploadedImg');
  const summaryEl = document.getElementById('uploadBatchSummary');
  const outBox = document.getElementById('uploadImageResults');
  btn.disabled = true;
  btn.textContent = entries.length > 1 ? `Đang quét ${entries.length} ảnh...` : 'Đang xóa sọc & tra cứu...';

  const multi = document.getElementById('chkUploadMulti').checked;
  const strengthSel = document.getElementById('uploadDemoireStrength');
  const demoireStrength = strengthSel ? strengthSel.value : 'heavy';
  const dbQuestions = await getCachedActiveQuestions();
  const minScore = Number(state.settings.minScore || 90);

  summaryEl.classList.add('hidden');
  outBox.innerHTML = `<div class="muted">Đang xóa sọc chuyên sâu (${escapeHtml(demoireStrength)}) và nhận diện ${entries.length} ảnh...</div>`;

  const tBatch0 = performance.now();
  const groupOutputs = new Array(entries.length);
  let completed = 0;

  const renderProgress = () => {
    const doneGroups = groupOutputs.filter(Boolean);
    const totalQ = doneGroups.reduce((s, g) => s + (g.total_questions_found || 0), 0);
    const totalHit = doneGroups.reduce((s, g) => s + (g.matched_count || 0), 0);

    summaryEl.classList.remove('hidden');
    summaryEl.innerHTML = `
      <strong>${completed < entries.length ? `⏳ Đang quét ${completed}/${entries.length} ảnh...` : `✅ Đã quét xong ${entries.length} ảnh`}</strong>
      <div class="muted">Xóa sọc mức: ${escapeHtml(demoireStrength)} · Thời gian: ${((performance.now() - tBatch0) / 1000).toFixed(1)}s</div>
      <div style="font-size:14px; font-weight:800; color:var(--success-bright);">
        Khớp ≥ ${Math.round(minScore)}%: ${totalHit} / ${totalQ} câu
      </div>
    `;

    outBox.innerHTML = groupOutputs
      .map((g, idx) => {
        if (!g) {
          return `<div class="upload-group-header"><span>⏳ Ảnh ${idx + 1}/${entries.length}: ${escapeHtml(entries[idx].file.name)}</span><span class="muted">Đang xử lý...</span></div>`;
        }
        if (g.error) {
          return `
            <div class="upload-group-header" style="border-color:rgba(239,68,68,0.45);">
              <span>❌ Ảnh ${idx + 1}/${entries.length}: ${escapeHtml(g.filename)}</span>
              <span class="badge badge-danger">Lỗi</span>
            </div>
            <div class="item-card miss">${escapeHtml(g.error)}</div>`;
        }
        const headerHtml =
          entries.length > 1
            ? `<div class="upload-group-header">
                 <span>🖼️ Ảnh ${idx + 1}/${entries.length}: ${escapeHtml(g.filename)}</span>
                 <span class="muted">Khớp ${g.matched_count}/${g.total_questions_found} · Lọc ${g.demoire_ms}ms · AI ${(g.ai_ms / 1000).toFixed(1)}s</span>
               </div>`
            : '';
        return headerHtml + renderBatchResultsHtml(g.results);
      })
      .join('');
  };

  try {
    // Chạy song song tối đa 2 ảnh cùng lúc (nhanh gấp đôi nhưng vẫn an toàn quota API)
    const concurrency = Math.min(2, entries.length);
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < entries.length) {
        const myIdx = nextIdx++;
        const entry = entries[myIdx];
        try {
          groupOutputs[myIdx] = await processOneUploadImage(entry.file, demoireStrength, multi, dbQuestions, minScore);
        } catch (err) {
          groupOutputs[myIdx] = {
            filename: entry.file.name,
            total_questions_found: 0,
            matched_count: 0,
            results: [],
            error: err.message || 'Lỗi quét ảnh',
          };
        }
        completed++;
        renderProgress();
      }
    }

    renderProgress();
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await loadHistory();
  } finally {
    btn.disabled = state.selectedUploadImgs.length === 0;
    btn.textContent =
      state.selectedUploadImgs.length > 1
        ? `🔍 Quét & Tìm Đáp Án (${state.selectedUploadImgs.length} ảnh)`
        : '🔍 Quét & Tìm Đáp Án';
  }
}

async function scanUploadedPdf() {
  if (!state.selectedPdfFile) return;
  const btn = document.getElementById('btnScanPdf');
  btn.disabled = true;
  btn.textContent = 'Đang tra cứu PDF...';

  const summaryEl = document.getElementById('pdfSummaryBox');
  const listEl = document.getElementById('pdfResultsList');
  summaryEl.classList.add('hidden');
  listEl.innerHTML = `<div class="muted">Đang mở file PDF trên máy...</div>`;

  try {
    const dbQuestions = await getCachedActiveQuestions();
    const data = await scanPdfDocumentClient(state.selectedPdfFile, dbQuestions, state.settings, (msg) => {
      listEl.innerHTML = `<div class="muted">${escapeHtml(msg)}</div>`;
    });

    summaryEl.classList.remove('hidden');
    summaryEl.innerHTML = `
      <strong>${escapeHtml(data.filename)}</strong>
      <div class="muted">${escapeHtml(data.mode_used)} · ${data.pages_processed}/${data.total_pages} trang · ${(data.total_ms / 1000).toFixed(1)}s</div>
      <div style="font-size:14px; font-weight:800; color:var(--success-bright);">
        Khớp ≥ ${Math.round(data.min_score)}%: ${data.matched_count} / ${data.total_questions_found} câu
      </div>
    `;
    renderBatchResults(listEl, data.results || []);
  } catch (err) {
    listEl.innerHTML = `<div class="item-card miss">${escapeHtml(err.message)}</div>`;
    showToast(err.message, 3500);
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 Tra cứu PDF';
  }
}

async function runTextTest() {
  const question = document.getElementById('testQuestionInput').value.trim();
  if (!question) {
    showToast('Nhập nội dung câu hỏi để kiểm thử');
    return;
  }
  const options = {};
  ['A', 'B', 'C', 'D'].forEach((k) => {
    const v = document.getElementById(`testOpt${k}`).value.trim();
    if (v) options[k] = v;
  });

  const t0 = performance.now();
  const dbQuestions = await getCachedActiveQuestions();
  const data = matchQuestion(question, dbQuestions, options, state.settings.minScore, 5);
  data.match_ms = Math.max(1, Math.round(performance.now() - t0));
  data.total_ms = data.match_ms;

  const r = data.result;
  await recordScanHistory({
    source_type: 'test',
    ocr_engine: 'Kiểm thử nhanh',
    scanned_question: question,
    matched_question_short: r ? r.question_short : data.scanned_question_short,
    matched_answer_short: r ? r.answer_short : '',
    pc_option_letter: r ? r.pc_option_letter : '',
    is_shuffled: r ? r.is_shuffled : false,
    score: data.best_score,
    matched: data.matched,
  });

  renderHudResult(data);
  await loadHistory();
  closeModal('modalTools');
  showToast(data.matched ? `Đã tìm thấy đáp án khớp ${Math.round(data.best_score)}%!` : data.message);
}

// ==================== LỊCH SỬ QUÉT ====================
async function loadHistory() {
  try {
    const items = await listScanHistory(15);
    const el = document.getElementById('hudHistoryList');
    if (!items.length) {
      el.innerHTML = `<div class="muted">Chưa có lịch sử quét.</div>`;
      return;
    }
    el.innerHTML = items
      .map(
        (h) => `
      <div class="item-card ${h.matched ? 'hit' : 'miss'}" style="padding:8px 10px;">
        <div class="row" style="justify-content:space-between;">
          <span class="badge ${h.matched ? 'badge-success' : 'badge-danger'}">
            ${h.pc_option_letter ? `PC: ${escapeHtml(h.pc_option_letter)} · ` : ''}${Math.round(h.score)}%
          </span>
          <span class="muted">${h.is_shuffled ? '🔀 Đã đảo' : escapeHtml(h.source_type)}</span>
        </div>
        <div style="font-size:12px; color:#cbd5e1;">${escapeHtml(h.matched_question_short || h.scanned_question)}</div>
        ${h.matched_answer_short ? `<div style="font-size:12.5px; font-weight:700; color:var(--success-bright);">✔ ${escapeHtml(h.matched_answer_short)}</div>` : ''}
      </div>`
      )
      .join('');
  } catch {}
}

// ==================== MODAL & CÀI ĐẶT ====================
function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

function syncSettingsForm() {
  document.getElementById('cfgProvider').value = state.settings.provider;
  document.getElementById('cfgApiKey').value = state.settings.apiKey;
  document.getElementById('cfgModel').value = state.settings.model;
  document.getElementById('cfgBaseUrl').value = state.settings.baseUrl;
  document.getElementById('cfgMinScore').value = String(state.settings.minScore);
  document.getElementById('cfgMinScoreVal').textContent = `${state.settings.minScore}%`;
  document.getElementById('cfgDemoireStrength').value = state.settings.demoireStrength;
  document.getElementById('cfgAutoInterval').value = String(state.settings.autoIntervalMs);
  document.getElementById('cfgSmartMotion').checked = Boolean(state.settings.smartMotion);
  document.getElementById('cfgReturnCleaned').checked = Boolean(state.settings.returnCleaned);
  document.getElementById('cfgBaseUrlRow').classList.toggle('hidden', state.settings.provider !== 'custom');
}

function bindEvents() {
  document.getElementById('btnStartCamera').addEventListener('click', () => startCamera({ silent: false }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recoverCameraIfNeeded(false);
  });
  window.addEventListener('pageshow', () => recoverCameraIfNeeded(false));
  window.addEventListener('focus', () => recoverCameraIfNeeded(false));
  roiFrameEl.addEventListener('click', () => {
    if (state.cameraWanted && !isCameraTrackHealthy()) {
      recoverCameraIfNeeded(true);
    }
  });
  document.getElementById('btnNativeCapture').addEventListener('click', () => {
    document.getElementById('nativeCameraInput').click();
  });
  document.getElementById('nativeCameraInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      await scanImageSource(file, 'camera_native');
      e.target.value = '';
    }
  });

  document.getElementById('btnShutter').addEventListener('click', handleManualCapture);
  document.getElementById('btnToggleAuto').addEventListener('click', () => toggleAutoScan());
  document.getElementById('btnZoomToggle').addEventListener('click', cycleZoom);
  document.getElementById('btnRoiSize').addEventListener('click', cycleRoiSize);
  document.getElementById('btnToggleDemoire').addEventListener('click', cycleDemoire);

  document.getElementById('hudGrabber').addEventListener('click', toggleHudExpand);
  document.getElementById('hudExpandLabel').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleHudExpand();
  });
  document.getElementById('hudSummary').addEventListener('click', (e) => {
    if (e.target.closest('#hudMultiList')) return;
    toggleHudExpand();
  });
  bindHudSwipeGestures();
  roiOverlayEl.addEventListener('click', (e) => {
    if (state.hudExpanded && !e.target.closest('button')) {
      setHudExpanded(false);
    }
  });

  document.getElementById('btnOpenDatasets').addEventListener('click', () => {
    openModal('modalDatasets');
    refreshDatasetsUI();
    renderDbSearch();
  });
  document.getElementById('btnOpenTools').addEventListener('click', () => openModal('modalTools'));
  document.getElementById('btnOpenSettings').addEventListener('click', () => {
    syncSettingsForm();
    openModal('modalSettings');
  });

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      ['tabImage', 'tabPdf', 'tabTextTest'].forEach((id) => {
        document.getElementById(id).classList.toggle('hidden', id !== btn.dataset.tab);
      });
    });
  });

  document.getElementById('datasetFileInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleSelectImportFile(f);
  });
  document.getElementById('importSheetSelect').addEventListener('change', handleImportSheetChange);
  document.getElementById('importQCol').addEventListener('change', refreshImportPreviewOnColChange);
  document.getElementById('importACol').addEventListener('change', refreshImportPreviewOnColChange);
  document.getElementById('btnConfirmImport').addEventListener('click', confirmImportDataset);
  document.getElementById('btnLoadSample').addEventListener('click', loadSampleDataset);
  document.getElementById('btnDedupeAll').addEventListener('click', handleDedupeAll);
  document.getElementById('btnDownloadSampleXlsx').addEventListener('click', () => {
    try {
      downloadSampleExcel();
      showToast('Đã tạo & tải file Excel mẫu (.xlsx)');
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById('btnSearchDb').addEventListener('click', renderDbSearch);
  document.getElementById('searchDbInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') renderDbSearch();
  });

  const btnQuickTools = document.getElementById('btnQuickOpenTools');
  if (btnQuickTools) {
    btnQuickTools.addEventListener('click', () => openModal('modalTools'));
  }
  document.getElementById('uploadImageInput').addEventListener('change', (e) => {
    const added = addUploadImages(e.target.files);
    if (added > 0) {
      showToast(`Đã thêm ${added} ảnh (Tổng ${state.selectedUploadImgs.length} ảnh sẵn sàng quét)`);
    }
    e.target.value = '';
  });
  const btnClearUploads = document.getElementById('btnClearUploadImgs');
  if (btnClearUploads) {
    btnClearUploads.addEventListener('click', clearUploadImages);
  }
  const uploadDropzone = document.getElementById('uploadImageDropzone');
  if (uploadDropzone) {
    ['dragenter', 'dragover'].forEach((evt) => {
      uploadDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        uploadDropzone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      uploadDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        uploadDropzone.classList.remove('drag-over');
      });
    });
    uploadDropzone.addEventListener('drop', (e) => {
      const added = addUploadImages(e.dataTransfer?.files);
      if (added > 0) {
        showToast(`Đã kéo-thả ${added} ảnh (Tổng ${state.selectedUploadImgs.length} ảnh)`);
      }
    });
  }
  // Hỗ trợ Ctrl+V dán ảnh trực tiếp trên máy tính (từ Zalo, Snipping Tool...)
  window.addEventListener('paste', (e) => {
    const activeTag = (document.activeElement?.tagName || '').toLowerCase();
    if (activeTag === 'input' || activeTag === 'textarea') return;
    const clipItems = Array.from(e.clipboardData?.items || []);
    const imgFiles = clipItems
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!imgFiles.length) return;
    e.preventDefault();
    openModal('modalTools');
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'tabImage'));
    ['tabImage', 'tabPdf', 'tabTextTest'].forEach((id) => {
      document.getElementById(id).classList.toggle('hidden', id !== 'tabImage');
    });
    const added = addUploadImages(imgFiles);
    if (added > 0) {
      showToast(`📋 Đã dán ${added} ảnh từ bộ nhớ tạm (Tổng ${state.selectedUploadImgs.length} ảnh)`);
    }
  });
  document.getElementById('btnPreviewDemoire').addEventListener('click', previewDemoireOnUpload);
  document.getElementById('btnScanUploadedImg').addEventListener('click', scanUploadedImage);

  document.getElementById('uploadPdfInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    state.selectedPdfFile = f;
    document.getElementById('pdfFileName').textContent = f.name;
    document.getElementById('btnScanPdf').disabled = false;
  });
  document.getElementById('btnScanPdf').addEventListener('click', scanUploadedPdf);

  document.getElementById('btnFillDemoTest').addEventListener('click', () => {
    document.getElementById('testQuestionInput').value =
      'Câu 14: Giao thức nào hoạt động ở tầng Transport đảm bảo truyền dữ liệu tin cậy theo kết nối?';
    document.getElementById('testOptA').value = 'UDP (User Datagram Protocol)';
    document.getElementById('testOptB').value = 'ICMP (Internet Control Message Protocol)';
    document.getElementById('testOptC').value = 'TCP (Transmission Control Protocol)';
    document.getElementById('testOptD').value = 'ARP (Address Resolution Protocol)';
  });
  document.getElementById('btnRunTextTest').addEventListener('click', runTextTest);

  document.getElementById('btnClearHistory').addEventListener('click', async () => {
    await clearScanHistory();
    await loadHistory();
    showToast('Đã xóa lịch sử quét');
  });

  document.getElementById('cfgProvider').addEventListener('change', (e) => {
    const p = e.target.value;
    document.getElementById('cfgBaseUrlRow').classList.toggle('hidden', p !== 'custom');
    const modelInput = document.getElementById('cfgModel');
    if (p === 'gemini' && (!modelInput.value || modelInput.value.startsWith('gpt'))) {
      modelInput.value = 'gemini-2.5-flash';
    } else if (p === 'openai' && (!modelInput.value || modelInput.value.startsWith('gemini'))) {
      modelInput.value = 'gpt-4o-mini';
    }
  });
  document.getElementById('cfgMinScore').addEventListener('input', (e) => {
    document.getElementById('cfgMinScoreVal').textContent = `${e.target.value}%`;
  });
  document.getElementById('btnToggleKeyVis').addEventListener('click', () => {
    const inp = document.getElementById('cfgApiKey');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  document.getElementById('btnDetectModels').addEventListener('click', async () => {
    const key = document.getElementById('cfgApiKey').value.trim();
    const box = document.getElementById('detectedModelsBox');
    const btn = document.getElementById('btnDetectModels');
    if (!key) {
      showToast('Hãy dán Gemini API Key trước khi dò model');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Đang dò...';
    try {
      const models = await listAvailableGeminiModels(key);
      if (!models.length) {
        showToast('Không tìm thấy model Gemini khả dụng');
        return;
      }
      document.getElementById('cfgModel').value = models[0];
      box.classList.remove('hidden');
      box.innerHTML = models
        .slice(0, 6)
        .map((m) => `<button type="button" class="btn btn-secondary btn-sm" data-pick-model="${escapeHtml(m)}">${escapeHtml(m)}</button>`)
        .join('');
      box.querySelectorAll('[data-pick-model]').forEach((b) => {
        b.addEventListener('click', () => {
          document.getElementById('cfgModel').value = b.dataset.pickModel;
          showToast(`Đã chọn model: ${b.dataset.pickModel}`);
        });
      });
      showToast(`Tìm thấy ${models.length} model · Đã chọn: ${models[0]}`, 3200);
    } catch (err) {
      showToast(err.message, 3500);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 Dò model';
    }
  });
  document.getElementById('btnSaveSettings').addEventListener('click', () => {
    state.settings.provider = document.getElementById('cfgProvider').value;
    state.settings.apiKey = document.getElementById('cfgApiKey').value.trim();
    state.settings.model = document.getElementById('cfgModel').value.trim() || 'gemini-2.5-flash';
    state.settings.baseUrl = document.getElementById('cfgBaseUrl').value.trim();
    state.settings.minScore = Number(document.getElementById('cfgMinScore').value) || 90;
    state.settings.demoireStrength = document.getElementById('cfgDemoireStrength').value;
    state.settings.autoIntervalMs = Number(document.getElementById('cfgAutoInterval').value) || 2200;
    state.settings.smartMotion = document.getElementById('cfgSmartMotion').checked;
    state.settings.returnCleaned = document.getElementById('cfgReturnCleaned').checked;
    saveSettings();
    renderDemoirePill();
    closeModal('modalSettings');
    showToast('Đã lưu cài đặt vào máy');
  });
  const btnForceUpdate = document.getElementById('btnForceUpdateApp');
  if (btnForceUpdate) {
    btnForceUpdate.addEventListener('click', async () => {
      btnForceUpdate.disabled = true;
      btnForceUpdate.textContent = 'Đang xóa cache & tải bản mới...';
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
        }
        const url = new URL(window.location.href);
        url.searchParams.set('r', String(Date.now()));
        window.location.replace(url.toString());
      } catch (err) {
        showToast('Không xóa được cache tự động — hãy tải lại trang', 3000);
        btnForceUpdate.disabled = false;
        btnForceUpdate.textContent = '🔄 Cập nhật bản mới nhất (Xóa cache ứng dụng)';
      }
    });
  }
}
bindEvents();
renderDemoirePill();
syncSettingsForm();
refreshDatasetsUI();
loadHistory();
