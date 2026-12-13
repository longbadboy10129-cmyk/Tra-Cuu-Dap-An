/**
 * Tra cứu hàng loạt file PDF trực tiếp trên iPhone bằng PDF.js (hỗ trợ cả PDF văn bản lẫn PDF ảnh scan).
 */

import { removePcScreenMoireClient } from './demoire.js';
import { matchQuestion } from './matcher.js';
import { extractFromImageVision } from './vision.js';

const QUESTION_SPLIT_RE = /(?=^\s*(?:Câu(?:\s*hỏi)?\s*\d+\s*[:.\-)]|Question\s*\d+\s*[:.\-)]|\d{1,3}\s*[.)]\s+))/gm;
const OPT_LINE_RE = /^\s*([A-Fa-f])\s*[.:)\-]\s*(.+)$/;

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

export async function scanPdfDocumentClient(file, dbQuestions, settings, onProgress = null) {
  const t0 = performance.now();
  if (!window.pdfjsLib) {
    throw new Error('Thư viện đọc PDF (PDF.js) chưa sẵn sàng.');
  }
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const totalPages = pdf.numPages;
  const maxPages = Math.min(totalPages, 12);

  const pagesText = [];
  for (let p = 1; p <= maxPages; p++) {
    if (onProgress) onProgress(`Đang đọc văn bản trang ${p}/${maxPages}...`);
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const pageStr = linesFromPdfTextContent(tc);
    if (pageStr.trim()) pagesText.push(pageStr);
  }

  const combinedText = pagesText.join('\n').trim();
  let modeUsed = 'PDF Văn bản trực tiếp (Offline · Miễn phí)';
  let extractedItems = [];

  if (combinedText.length >= 40) {
    extractedItems = splitQuestionsFromText(combinedText);
  } else {
    modeUsed = 'PDF Ảnh Scan → AI Vision';
    for (let p = 1; p <= maxPages; p++) {
      if (onProgress) onProgress(`Trang ${p}/${maxPages} là ảnh scan — đang gửi AI Vision...`);
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1.8 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;

      const cleaned = await removePcScreenMoireClient(canvas, { strength: 'light' });
      const visionRes = await extractFromImageVision(cleaned.cleanedBase64, settings, true);
      extractedItems.push(...(visionRes.items || []));
    }
  }

  const minScore = Number(settings.minScore || 90);
  let matchedCount = 0;
  const results = extractedItems.map((it, idx) => {
    const m = matchQuestion(it.question, dbQuestions, it.options || {}, minScore, 2);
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
