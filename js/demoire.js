/**
 * Bộ lọc xóa sọc màn hình máy tính (De-Moiré) chạy trực tiếp 100% trên trình duyệt Safari iPhone / Android.
 *
 * Quy trình xử lý ảnh 4 bước trên Canvas 2D:
 * 1. Tách không gian màu YCbCr và làm mịn mạnh kênh sắc độ (Cb, Cr) bằng bộ lọc separable 2 lượt
 *    -> triệt tiêu hoàn toàn vệt sọc cầu vồng xanh/tím/vàng khi chụp màn hình PC mà KHÔNG làm mờ chữ.
 * 2. Triệt tiêu dải sọc ngang/dọc tuần hoàn (scanline banding) trên kênh sáng Y + lọc bảo toàn cạnh
 *    (edge-preserving bilateral filter) để làm phẳng nhiễu lưới pixel màn PC nhưng giữ sắc cạnh chữ.
 * 3. Cân bằng tương phản chống chói sáng (adaptive percentile stretch).
 * 4. Tăng nét chữ (Unsharp Mask) trước khi gửi AI Vision.
 */

function separableBoxBlurFloat(src, w, h, radius) {
  if (radius <= 0) return new Float32Array(src);
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const windowSize = radius * 2 + 1;

  // Ngang
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cx = Math.min(w - 1, Math.max(0, k));
      sum += src[rowOff + cx];
    }
    for (let x = 0; x < w; x++) {
      tmp[rowOff + x] = sum / windowSize;
      const outX = Math.max(0, x - radius);
      const inX = Math.min(w - 1, x + radius + 1);
      sum += src[rowOff + inX] - src[rowOff + outX];
    }
  }

  // Dọc
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cy = Math.min(h - 1, Math.max(0, k));
      sum += tmp[cy * w + x];
    }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / windowSize;
      const outY = Math.max(0, y - radius);
      const inY = Math.min(h - 1, y + radius + 1);
      sum += tmp[inY * w + x] - tmp[outY * w + x];
    }
  }
  return dst;
}

/**
 * Triệt tiêu sọc quét tuần hoàn ngang & dọc (scanline + vertical column moiré) bằng cách tách thành phần cao tần
 * dọc theo trung bình hàng/cột và giảm biên độ dao động sọc.
 */
function suppressPeriodicScanlines(Y, w, h, factor, alsoVertical = false) {
  const rowMean = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const off = y * w;
    for (let x = 0; x < w; x++) s += Y[off + x];
    rowMean[y] = s / w;
  }

  // Làm mịn 1D hồ sơ hàng (cửa sổ 9px) để tìm thành phần sọc ngang tần số cao
  const rowSmooth = new Float32Array(h);
  const r = 4;
  for (let y = 0; y < h; y++) {
    let s = 0;
    let c = 0;
    for (let k = -r; k <= r; k++) {
      const ny = Math.min(h - 1, Math.max(0, y + k));
      s += rowMean[ny];
      c++;
    }
    rowSmooth[y] = s / c;
  }

  let rippleEnergy = 0;
  for (let y = 0; y < h; y++) {
    const diff = rowMean[y] - rowSmooth[y];
    // Chỉ trừ dao động sọc vừa phải (tránh trừ nhầm cả dòng chữ đen dài)
    if (Math.abs(diff) < 16) {
      rippleEnergy += Math.abs(diff);
      const corr = diff * factor;
      const off = y * w;
      for (let x = 0; x < w; x++) {
        Y[off + x] -= corr;
      }
    }
  }

  // Khử thêm sọc dọc tuần hoàn (vertical banding) cho ảnh chụp từ điện thoại không có khử sọc
  if (alsoVertical) {
    const colMean = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = 0; y < h; y++) s += Y[y * w + x];
      colMean[x] = s / h;
    }
    const colSmooth = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      let s = 0;
      let c = 0;
      for (let k = -r; k <= r; k++) {
        const nx = Math.min(w - 1, Math.max(0, x + k));
        s += colMean[nx];
        c++;
      }
      colSmooth[x] = s / c;
    }
    const vFactor = factor * 0.85;
    for (let x = 0; x < w; x++) {
      const diff = colMean[x] - colSmooth[x];
      if (Math.abs(diff) < 14) {
        const corr = diff * vFactor;
        for (let y = 0; y < h; y++) {
          Y[y * w + x] -= corr;
        }
      }
    }
  }

  return rippleEnergy / h;
}

/**
 * Lọc Bilateral siêu tốc dùng bảng tra cứu LUT (không gọi Math.exp trong vòng lặp pixel).
 * radius = 1 (3x3) cho mức Nhẹ/Chuẩn (nhanh gấp ~12 lần), radius = 2 (5x5) cho mức Mạnh.
 */
function fastBilateralLUT(src, w, h, sigmaRange, radius = 1) {
  const dst = new Float32Array(w * h);
  const inv2SigR = 1.0 / (2.0 * sigmaRange * sigmaRange);
  const rangeLut = new Float32Array(256);
  for (let d = 0; d < 256; d++) {
    rangeLut[d] = Math.exp(-(d * d) * inv2SigR);
  }

  if (radius <= 1) {
    const wCorner = 0.65;
    const wEdge = 0.88;
    for (let y = 0; y < h; y++) {
      const yUp = y > 0 ? (y - 1) * w : 0;
      const yMid = y * w;
      const yDn = y < h - 1 ? (y + 1) * w : (h - 1) * w;
      for (let x = 0; x < w; x++) {
        const xL = x > 0 ? x - 1 : 0;
        const xR = x < w - 1 ? x + 1 : w - 1;
        const center = src[yMid + x];
        let sum = center;
        let wSum = 1.0;

        let v, d, wt;
        v = src[yUp + xL]; d = Math.abs(v - center) | 0; wt = wCorner * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;
        v = src[yUp + x];  d = Math.abs(v - center) | 0; wt = wEdge   * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;
        v = src[yUp + xR]; d = Math.abs(v - center) | 0; wt = wCorner * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;

        v = src[yMid + xL]; d = Math.abs(v - center) | 0; wt = wEdge * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;
        v = src[yMid + xR]; d = Math.abs(v - center) | 0; wt = wEdge * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;

        v = src[yDn + xL]; d = Math.abs(v - center) | 0; wt = wCorner * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;
        v = src[yDn + x];  d = Math.abs(v - center) | 0; wt = wEdge   * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;
        v = src[yDn + xR]; d = Math.abs(v - center) | 0; wt = wCorner * rangeLut[d > 255 ? 255 : d]; sum += v * wt; wSum += wt;

        dst[yMid + x] = sum / wSum;
      }
    }
    return dst;
  }

  const spatial = [
    [0.37, 0.61, 0.72, 0.61, 0.37],
    [0.61, 0.85, 0.94, 0.85, 0.61],
    [0.72, 0.94, 1.0, 0.94, 0.72],
    [0.61, 0.85, 0.94, 0.85, 0.61],
    [0.37, 0.61, 0.72, 0.61, 0.37],
  ];

  for (let y = 0; y < h; y++) {
    const yOff = y * w;
    for (let x = 0; x < w; x++) {
      const center = src[yOff + x];
      let sum = 0;
      let wSum = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = y + dy < 0 ? 0 : y + dy >= h ? h - 1 : y + dy;
        const rowOff = ny * w;
        const spRow = spatial[dy + 2];
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx < 0 ? 0 : x + dx >= w ? w - 1 : x + dx;
          const val = src[rowOff + nx];
          const diff = Math.abs(val - center) | 0;
          const weight = spRow[dx + 2] * rangeLut[diff > 255 ? 255 : diff];
          sum += val * weight;
          wSum += weight;
        }
      }
      dst[yOff + x] = wSum > 0 ? sum / wSum : center;
    }
  }
  return dst;
}

function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Không thể đọc tệp ảnh đầu vào.'));
    };
    img.src = url;
  });
}

export async function removePcScreenMoireClient(blobOrCanvas, options = {}) {
  const t0 = performance.now();
  const strength = options.strength || 'standard'; // off | light | standard | strong
  const maxSide = options.maxSide || 1400;
  const quality = options.quality || 0.9;

  let srcEl = blobOrCanvas;
  let origW = 0;
  let origH = 0;

  if (blobOrCanvas instanceof Blob) {
    srcEl = await loadImageFromBlob(blobOrCanvas);
    origW = srcEl.naturalWidth || srcEl.width;
    origH = srcEl.naturalHeight || srcEl.height;
  } else {
    origW = srcEl.width;
    origH = srcEl.height;
  }

  let w = origW;
  let h = origH;
  if (Math.max(w, h) > maxSide) {
    const scale = maxSide / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcEl, 0, 0, w, h);

  if (strength === 'off') {
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    return {
      cleanedDataUrl: dataUrl,
      cleanedBase64: dataUrl.split(',')[1],
      width: w,
      height: h,
      moireScore: 0,
      strength: 'off',
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;
  const n = w * h;

  const Y = new Float32Array(n);
  const Cb = new Float32Array(n);
  const Cr = new Float32Array(n);

  // 1. RGB -> YCbCr
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    Cb[i] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    Cr[i] = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  }

  // Tham số theo mức độ xóa sọc:
  // - light/standard/strong: LUT 3x3 cực nhanh cho camera iPhone
  // - heavy: chuyên sâu cho ảnh chụp màn hình PC gửi từ máy ảnh/Zalo (khử sọc cầu vồng 2 lượt + sọc ngang/dọc + tăng nét chữ)
  const isHeavy = strength === 'heavy';
  const cfg =
    strength === 'light'
      ? { chromaR: 3, scanFactor: 0.55, sigmaRange: 16, sharpAmt: 0.5, biRadius: 1, verticalScan: false, chromaPasses: 1 }
      : isHeavy
      ? { chromaR: 7, scanFactor: 0.94, sigmaRange: 25, sharpAmt: 0.85, biRadius: 2, verticalScan: true, chromaPasses: 2 }
      : strength === 'strong'
      ? { chromaR: 5, scanFactor: 0.92, sigmaRange: 24, sharpAmt: 0.72, biRadius: 1, verticalScan: true, chromaPasses: 1 }
      : { chromaR: 4, scanFactor: 0.78, sigmaRange: 20, sharpAmt: 0.6, biRadius: 1, verticalScan: false, chromaPasses: 1 };

  // 2. Xóa sọc cầu vồng RGB trên kênh sắc độ Cb, Cr (không làm mờ cạnh chữ trên kênh sáng Y)
  const cbClean =
    cfg.chromaPasses > 1
      ? separableBoxBlurFloat(separableBoxBlurFloat(Cb, w, h, cfg.chromaR), w, h, Math.max(3, cfg.chromaR - 2))
      : separableBoxBlurFloat(Cb, w, h, cfg.chromaR);
  const crClean =
    cfg.chromaPasses > 1
      ? separableBoxBlurFloat(separableBoxBlurFloat(Cr, w, h, cfg.chromaR), w, h, Math.max(3, cfg.chromaR - 2))
      : separableBoxBlurFloat(Cr, w, h, cfg.chromaR);

  // 3. Khử sọc ngang (+ sọc dọc nếu mức Mạnh/Siêu mạnh) + lọc Bilateral LUT bảo toàn cạnh chữ
  const rippleAvg = suppressPeriodicScanlines(Y, w, h, cfg.scanFactor, cfg.verticalScan);
  const ySmooth = fastBilateralLUT(Y, w, h, cfg.sigmaRange, cfg.biRadius);

  // 4. Cân bằng tương phản chống chói màn hình PC (2% - 98% histogram percentile)
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const v = ySmooth[i] < 0 ? 0 : ySmooth[i] > 255 ? 255 : ySmooth[i] | 0;
    hist[v]++;
  }
  const lowTarget = Math.floor(n * 0.015);
  const highTarget = Math.floor(n * 0.985);
  let acc = 0;
  let pLow = 0;
  let pHigh = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      pLow = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highTarget) {
      pHigh = v;
      break;
    }
  }
  const span = Math.max(40, pHigh - pLow);
  const yContrast = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const stretched = ((ySmooth[i] - pLow) * 255.0) / span;
    // Hòa trộn 65% bản cân bằng để tránh gắt quá mức
    yContrast[i] = ySmooth[i] * 0.35 + Math.min(255, Math.max(0, stretched)) * 0.65;
  }

  // 5. Tăng sắc nét viền chữ (Unsharp Mask)
  const yBlur = separableBoxBlurFloat(yContrast, w, h, 1);

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const yVal = Math.min(255, Math.max(0, yContrast[i] + cfg.sharpAmt * (yContrast[i] - yBlur[i])));
    const cb = cbClean[i] - 128;
    const cr = crClean[i] - 128;
    data[p] = Math.min(255, Math.max(0, yVal + 1.402 * cr));
    data[p + 1] = Math.min(255, Math.max(0, yVal - 0.344136 * cb - 0.714136 * cr));
    data[p + 2] = Math.min(255, Math.max(0, yVal + 1.772 * cb));
  }

  ctx.putImageData(imgData, 0, 0);
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const elapsedMs = Math.round(performance.now() - t0);

  return {
    cleanedDataUrl: dataUrl,
    cleanedBase64: dataUrl.split(',')[1],
    width: w,
    height: h,
    moireScore: Math.round(rippleAvg * 10) / 10,
    strength,
    elapsedMs,
  };
}
