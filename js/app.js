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
  selectedUploadImg: null,
  selectedPdfFile: null,
  datasets: [],
};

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

// ==================== PWA SERVICE WORKER ====================
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// ==================== CAMERA & ROI ====================
const videoEl = document.getElementById('cameraVideo');
const captureCanvas = document.getElementById('captureCanvas');
const motionCanvas = document.getElementById('motionCanvas');
const placeholderEl = document.getElementById('cameraPlaceholder');
const roiOverlayEl = document.getElementById('roiOverlay');
const roiFrameEl = document.getElementById('roiFrame');

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    document.getElementById('cameraStatusMsg').textContent =
      'Trình duyệt không cho phép Camera trực tiếp (cần mở qua HTTPS). Bạn vẫn có thể bấm "Chụp qua Camera máy" hoặc "Ảnh/PDF".';
    showToast('Cần mở bằng HTTPS để dùng Camera trực tiếp', 3200);
    return;
  }

  try {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    });
    state.stream = stream;
    state.track = stream.getVideoTracks()[0] || null;
    videoEl.srcObject = stream;
    await videoEl.play();

    state.cameraActive = true;
    videoEl.classList.remove('hidden');
    roiOverlayEl.classList.remove('hidden');
    placeholderEl.classList.add('hidden');
    applyZoom();
    showToast('Đã bật Camera sau — sẵn sàng quét màn hình PC');
  } catch (err) {
    console.error(err);
    document.getElementById('cameraStatusMsg').textContent =
      `Không mở được Camera trực tiếp (${err.name}). Bạn có thể bấm "Chụp qua Camera máy" hoặc tải ảnh lên.`;
    showToast('Không thể mở Camera trực tiếp', 3000);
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

  const scale = Math.max(vRect.width / vw, vRect.height / vh);
  const dispW = vw * scale;
  const dispH = vh * scale;
  const offsetX = (vRect.width - dispW) / 2;
  const offsetY = (vRect.height - dispH) / 2;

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

  const padX = sw * 0.04;
  const padY = sh * 0.04;
  sx = Math.max(0, sx - padX);
  sy = Math.max(0, sy - padY);
  sw = Math.min(vw - sx, sw + padX * 2);
  sh = Math.min(vh - sy, sh + padY * 2);

  const outW = Math.min(1400, Math.max(320, Math.round(sw)));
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
  hudCard.classList.remove('matched', 'not-matched');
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
    const cleaned = await removePcScreenMoireClient(blobOrCanvas, {
      strength: state.settings.demoireStrength,
      maxSide: 1100,
      quality: 0.85,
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
    const dbQuestions = await getActiveQuestions();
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

    const matchRes = matchQuestion(visionRes.question, dbQuestions, visionRes.options || {}, minScore, 5);
    if (visionRes.question) {
      const r = matchRes.result;
      await recordScanHistory({
        source_type: sourceType,
        ocr_engine: visionRes.engine,
        scanned_question: visionRes.question,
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
  if (!state.cameraActive) {
    document.getElementById('nativeCameraInput').click();
    return;
  }
  try {
    const canvas = captureRoiCanvas();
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
      if (!state.autoScan || state.isScanning || !state.cameraActive) return;

      const currSig = getMotionSignature();
      if (!currSig) return;

      if (!state.settings.smartMotion) {
        state.stableCounter++;
        if (state.stableCounter >= 3) {
          state.stableCounter = 0;
          try {
            const canvas = captureRoiCanvas();
            await scanImageSource(canvas, 'auto');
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
            state.lastScannedFrameSig = currSig;
            await scanImageSource(canvas, 'auto');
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

  hudCard.classList.remove('matched', 'not-matched');
  roiFrameEl.classList.remove('state-matched', 'state-miss');

  const timingParts = [];
  if (data.total_ms) timingParts.push(`${(data.total_ms / 1000).toFixed(1)}s`);
  if (data.demoire_ms && data.demoire_strength !== 'off') timingParts.push(`Lọc sọc ${data.demoire_ms}ms`);
  timingEl.textContent = timingParts.join(' · ');

  const seqTag = data.scan_seq ? `#${data.scan_seq} · ` : '';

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
  hudCard.classList.remove('matched');
  hudCard.classList.add('not-matched');
  const tag = seqNum ? `#${seqNum} · ` : '';
  document.getElementById('hudBadges').innerHTML = `<span class="badge badge-danger">⚠ ${tag}Lỗi quét</span>`;
  document.getElementById('hudAnswerShort').textContent = msg;
}

function toggleHudExpand() {
  state.hudExpanded = !state.hudExpanded;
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
    const activeQs = await getActiveQuestions();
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

// ==================== TRA CỨU ẢNH, PDF & TEST VĂN BẢN ====================
function renderBatchResults(containerEl, items) {
  if (!items || !items.length) {
    containerEl.innerHTML = `<div class="muted">Không trích xuất được câu hỏi nào.</div>`;
    return;
  }
  containerEl.innerHTML = items
    .map((it) => {
      if (it.matched && it.result) {
        const r = it.result;
        const variantBadge =
          it.same_question_variants > 1
            ? Object.keys(it.scanned_options || {}).length > 0
              ? `<span class="badge ${(r.option_set_score || 0) >= 65 ? 'badge-success' : 'badge-shuffle'}">🧩 Bộ A-D ${Math.round(r.option_set_score || 0)}%</span>`
              : `<span class="badge badge-shuffle">⚠ ${it.same_question_variants} biến thể</span>`
            : '';
        return `
        <div class="item-card hit">
          <div class="row-wrap" style="justify-content:space-between;">
            <div class="hud-badges">
              ${r.pc_option_letter ? `<span class="badge badge-pc-letter">Chọn ${escapeHtml(r.pc_option_letter)}</span>` : ''}
              <span class="badge badge-success">Khớp ${Math.round(r.score)}%</span>
              ${variantBadge}
              ${r.is_shuffled ? `<span class="badge badge-shuffle">🔀 Đảo từ ${escapeHtml(r.original_label)}</span>` : ''}
            </div>
            <span class="muted">Câu #${it.index || ''}${r.sheet_name ? ` · ${escapeHtml(r.sheet_name)}` : ''}</span>
          </div>
          <div style="font-size:12.5px; color:#cbd5e1;">Hỏi: ${escapeHtml(r.question_short)}</div>
          <div style="font-size:14px; font-weight:800; color:var(--success-bright);">✔ ${escapeHtml(r.answer_short)}</div>
          <details>
            <summary class="muted" style="cursor:pointer;">Xem toàn văn câu hỏi & đáp án</summary>
            <div style="margin-top:6px; font-size:12.5px;">
              <div><b>Câu hỏi:</b> ${escapeHtml(r.question_full)}</div>
              <div style="margin-top:4px; color:#d1fae5;"><b>Đáp án đầy đủ:</b> ${escapeHtml(r.answer_full)}</div>
              ${r.explanation ? `<div class="muted" style="margin-top:4px;">💡 ${escapeHtml(r.explanation)}</div>` : ''}
            </div>
          </details>
        </div>`;
      }
      return `
      <div class="item-card miss">
        <div class="row" style="justify-content:space-between;">
          <span class="badge badge-danger">Dưới ngưỡng (${Math.round(it.best_score || 0)}%)</span>
          <span class="muted">Câu #${it.index || ''}</span>
        </div>
        <div style="font-size:12.5px;">${escapeHtml(it.scanned_question_short || it.scanned_question || '(Không rõ)')}</div>
      </div>`;
    })
    .join('');
}

async function previewDemoireOnUpload() {
  if (!state.selectedUploadImg) return;
  const btn = document.getElementById('btnPreviewDemoire');
  btn.disabled = true;
  btn.textContent = 'Đang xóa sọc...';

  try {
    document.getElementById('imgBefore').src = URL.createObjectURL(state.selectedUploadImg);
    const strength = state.settings.demoireStrength === 'off' ? 'standard' : state.settings.demoireStrength;
    const res = await removePcScreenMoireClient(state.selectedUploadImg, { strength });
    document.getElementById('imgAfter').src = res.cleanedDataUrl;
    document.getElementById('demoireStatsText').textContent =
      `Đã lọc sọc màn hình PC ngay trên máy trong ${res.elapsedMs} ms (mức ${res.strength} · ${res.width}×${res.height}px).`;
    document.getElementById('demoireCompareBox').classList.remove('hidden');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Xem xóa sọc Trước/Sau';
  }
}

async function scanUploadedImage() {
  if (!state.selectedUploadImg) return;
  const btn = document.getElementById('btnScanUploadedImg');
  btn.disabled = true;
  btn.textContent = 'Đang xóa sọc & tra cứu...';

  const multi = document.getElementById('chkUploadMulti').checked;
  const outBox = document.getElementById('uploadImageResults');
  outBox.innerHTML = `<div class="muted">Đang lọc sọc & nhận diện...</div>`;

  try {
    const data = await scanImageSource(state.selectedUploadImg, 'upload', { multi });
    if (!data) {
      outBox.innerHTML = '';
      return;
    }
    if (multi) {
      renderBatchResults(outBox, data.results || []);
    } else {
      renderBatchResults(outBox, [{ index: 1, ...data }]);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 Quét & Tìm Đáp Án';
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
    const dbQuestions = await getActiveQuestions();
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
  const dbQuestions = await getActiveQuestions();
  const data = matchQuestion(question, dbQuestions, options, state.settings.minScore, 5);
  data.total_ms = Math.max(1, Math.round(performance.now() - t0));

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
  document.getElementById('btnStartCamera').addEventListener('click', startCamera);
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
  document.getElementById('hudSummary').addEventListener('click', toggleHudExpand);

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

  document.getElementById('uploadImageInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    state.selectedUploadImg = f;
    document.getElementById('btnPreviewDemoire').disabled = false;
    document.getElementById('btnScanUploadedImg').disabled = false;
    document.getElementById('demoireCompareBox').classList.add('hidden');
    showToast(`Đã chọn ảnh: ${f.name}`);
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
}

// ==================== KHỞI CHẠY ====================
bindEvents();
renderDemoirePill();
syncSettingsForm();
refreshDatasetsUI();
loadHistory();
