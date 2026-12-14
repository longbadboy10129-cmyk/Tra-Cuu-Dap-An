/**
 * Tra cứu hàng loạt file PDF trực tiếp trên iPhone bằng PDF.js (hỗ trợ cả PDF văn bản lẫn PDF ảnh scan).
 */

import { removePcScreenMoireClient } from './demoire.js';
import { matchQuestion } from './matcher.js';
import { extractFromImageVision } from './vision.js';

const QUESTION_SPLIT_RE = /(?=^\s*(?:Câu(?:\s*hỏi)?\s*\d+\s*[:.\-)]|Question\s*\d+\s*[:.\-)]|\d{1,3}\s*[.)]\s+|\d{1,3}\s+(?=\p{Lu})))/gmu;
const OPT_LINE_RE = /^\s*[☐□○◯●▪\-*]?\s*([A-Fa-f])\s*[.:)\-]\s*(.+)$/;

export function splitQuestionsFromText(fullText) {
  const cleaned = String(fullText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!cleaned) return [];

  const blocks = cleaned
    .split(QUESTION_SPLIT_RE)
    .map((b) => b.trim())
    .filter(Boolean);

  const items = [];
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;

    const qLines = [];
    const options = {};
    let currentOpt = '';

    for (const ln of lines) {
      const m = ln.match(OPT_LINE_RE);
      if (m) {
        currentOpt = m[1].toUpperCase();
        options[currentOpt] = m[2].trim();
      } else if (currentOpt) {
        options[currentOpt] = `${options[currentOpt]} ${ln}`.trim();
      } else {
        qLines.push(ln);
      }
    }

    const qText = qLines.join(' ').trim();
    if (qText.length >= 10) {
      items.push({ question: qText, options });
    }
  }

  if (!items.length) {
    for (const ln of cleaned.split('\n')) {
      const t = ln.trim();
      if (t.length >= 18) items.push({ question: t, options: {} });
    }
  }
  return items;
}

function linesFromPdfTextContent(textContent) {
  const rows = [];
  let currentY = null;
  let currentParts = [];

  for (const item of textContent.items || []) {
    const str = String(item.str || '');
    const y = item.transform ? Math.round(item.transform[5]) : currentY;
    if (currentY !== null && Math.abs(y - currentY) > 4) {
      rows.push(currentParts.join(' ').replace(/\s+/g, ' ').trim());
      currentParts = [];
    }
    currentY = y;
    if (str.trim()) currentParts.push(str);
  }
  if (currentParts.length) {
    rows.push(currentParts.join(' ').replace(/\s+/g, ' ').trim());
  }
  return rows.filter(Boolean).join('\n');
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function findPdfHeaderOffset(bytes) {
  const limit = Math.min(bytes.length - 5, 4096);
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return i;
    }
  }
  return -1;
}

function detectActualFileKind(bytes) {
  if (!bytes || bytes.length === 0) return 'empty';
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (findPdfHeaderOffset(bytes) >= 0) return 'pdf';

  const headText = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 512)).trim();
  if (/^(?:<!doctype\s+html|<html|<head|<body|<\?xml)/i.test(headText)) return 'html';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'zip_office';
  return 'unknown';
}

export async function scanPdfDocumentClient(file, dbQuestions, settings, onProgress = null) {
  const t0 = performance.now();
  const arrayBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(arrayBuffer);
  const kind = detectActualFileKind(rawBytes);

  if (kind === 'empty') {
    throw new Error(`File "${file.name}" bị rỗng (0 byte). Nếu file nằm trên iCloud/Zalo, hãy mở xem trước để tải về iPhone rồi chọn lại.`);
  }
  if (kind === 'html') {
    throw new Error(`File "${file.name}" thực chất là trang web HTML bị đổi đuôi .pdf (không phải PDF thật). Hãy dùng In → Lưu thành PDF hoặc chụp ảnh màn hình.`);
  }
  if (kind === 'zip_office') {
    throw new Error(`File "${file.name}" thực chất là file Word/Excel (.docx/.xlsx) bị đổi đuôi .pdf. Hãy lưu thành PDF thật hoặc nhập Excel ở mục 📚 Nguồn.`);
  }

  let modeUsed = 'PDF Văn bản trực tiếp (Offline · Miễn phí)';
  let extractedItems = [];
  let totalPages = 1;
  let maxPages = 1;

  // Nếu thực chất là file ảnh bị đặt đuôi .pdf -> xử lý như ảnh luôn!
  if (kind.startsWith('image/')) {
    modeUsed = 'Ảnh đổi đuôi .pdf → AI Vision';
    if (onProgress) onProgress('Phát hiện file là ảnh — đang lọc & gửi AI Vision...');
    const imgBlob = new Blob([rawBytes], { type: kind });
    const cleaned = await removePcScreenMoireClient(imgBlob, { strength: 'light', maxSide: 1200, quality: 0.84 });
    const visionRes = await extractFromImageVision(cleaned.cleanedBase64, settings, true);
    extractedItems = visionRes.items || [];
  } else {
    if (!window.pdfjsLib) {
      throw new Error('Thư viện đọc PDF (PDF.js) chưa sẵn sàng.');
    }
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';

    const pdfOffset = findPdfHeaderOffset(rawBytes);
    const pdfBytes = pdfOffset > 0 ? rawBytes.subarray(pdfOffset) : rawBytes;

    let pdf = null;
    let pdfLoadErr = null;
    try {
      // Truyền bản copy Uint8Array để PDF.js worker không làm mất buffer gốc nếu cần fallback
      pdf = await window.pdfjsLib.getDocument({
        data: pdfBytes.slice(),
        isEvalSupported: false,
      }).promise;
    } catch (err) {
      pdfLoadErr = err;
    }

    if (pdf) {
      totalPages = pdf.numPages;
      maxPages = Math.min(totalPages, 12);

      const pagesText = [];
      for (let p = 1; p <= maxPages; p++) {
        if (onProgress) onProgress(`Đang đọc văn bản trang ${p}/${maxPages}...`);
        const page = await pdf.getPage(p);
        const tc = await page.getTextContent();
        const pageStr = linesFromPdfTextContent(tc);
        if (pageStr.trim()) pagesText.push(pageStr);
      }

      const combinedText = pagesText.join('\n').trim();
      if (combinedText.length >= 40) {
        extractedItems = splitQuestionsFromText(combinedText);
      } else {
        modeUsed = 'PDF Ảnh Scan → AI Vision';
        for (let p = 1; p <= maxPages; p++) {
          if (onProgress) onProgress(`Trang ${p}/${maxPages} là ảnh scan — đang gửi AI Vision...`);
          const page = await pdf.getPage(p);
          const viewport = page.getViewport({ scale: 1.6 });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const ctx = canvas.getContext('2d');
          await page.render({ canvasContext: ctx, viewport }).promise;

          const cleaned = await removePcScreenMoireClient(canvas, { strength: 'light', maxSide: 1200, quality: 0.84 });
          const visionRes = await extractFromImageVision(cleaned.cleanedBase64, settings, true);
          extractedItems.push(...(visionRes.items || []));
        }
      }
    } else {
      // Fallback thông minh: PDF bị lỗi cấu trúc xref với PDF.js nhưng vẫn có header %PDF- -> gửi thẳng Gemini đọc PDF gốc!
      const canUseGeminiPdf =
        kind === 'pdf' &&
        (settings.provider || 'gemini') === 'gemini' &&
        Boolean((settings.apiKey || '').trim()) &&
        pdfBytes.length <= 12 * 1024 * 1024;

      if (canUseGeminiPdf) {
        modeUsed = 'PDF lỗi cấu trúc → Đọc trực tiếp bằng Gemini AI';
        if (onProgress) onProgress('PDF có cấu trúc không chuẩn — đang chuyển sang Gemini AI đọc trực tiếp...');
        const b64 = uint8ToBase64(pdfBytes);
        const visionRes = await extractFromImageVision(b64, settings, true, 'application/pdf');
        extractedItems = visionRes.items || [];
      } else {
        const sizeKb = Math.max(1, Math.round(rawBytes.length / 1024));
        const reason =
          kind !== 'pdf'
            ? `File "${file.name}" (${sizeKb} KB) không phải định dạng PDF hợp lệ (thiếu tiêu đề %PDF-).`
            : `File "${file.name}" (${sizeKb} KB) bị lỗi cấu trúc PDF (${pdfLoadErr?.message || 'Invalid PDF structure'}). Hãy mở lại bằng ứng dụng Tệp/Print → Lưu PDF chuẩn hoặc nhập Gemini API Key để đọc trực tiếp.`;
        throw new Error(reason);
      }
    }
  }

  const minScore = Number(settings.minScore || 90);
  let matchedCount = 0;
  const results = extractedItems.map((it, idx) => {
    const m = matchQuestion(it.question, dbQuestions, it.options || {}, minScore, 5);
    if (m.matched) matchedCount++;
    return { index: idx + 1, ...m };
  });

  return {
    filename: file.name,
    total_pages: totalPages,
    pages_processed: maxPages,
    mode_used: modeUsed,
    total_questions_found: results.length,
    matched_count: matchedCount,
    min_score: minScore,
    total_ms: Math.round(performance.now() - t0),
    results,
  };
}
