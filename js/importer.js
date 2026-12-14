/**
 * Đọc file Excel (.xlsx, .xls - hỗ trợ đọc TẤT CẢ các sheet), CSV (.csv, .tsv), JSON trực tiếp trên iPhone bằng SheetJS.
 * Tối ưu cho các bộ ngân hàng câu hỏi thực tế (EVN/EVNNPT nhiều sheet):
 * - Quét 15 dòng đầu của từng sheet để tìm ĐÚNG hàng tiêu đề cột (dòng 1 hoặc dòng 2 sau tiêu đề gộp).
 * - Tự bỏ qua các sheet không phải bảng câu hỏi (ví dụ: "Tỷ lệ câu hỏi", "Thống kê", "Mục lục").
 * - Tự suy luận cột Đáp án A và Đáp án D nếu tiêu đề bị dán nhầm (như sheet "Cong tac an toan").
 * - Đọc đúng chuỗi hiển thị (raw: false) để giữ nguyên "98%", "0,5m"...
 * - Tự nạp cột "Gợi ý" / "Căn cứ" / "Giải thích".
 */

import { cleanOptionPrefix, normalizeText, stripAccents } from './matcher.js';

const STT_HEADER_KEYS = new Set([
  'stt', 'tt', 'no', 'so tt', 'so thu tu', 'ma', 'ma cau', 'ma cau hoi', 'id', 'id moi', 'id cu',
]);

const QUESTION_HEADER_KEYS = new Set([
  'cau hoi', 'cauhoi', 'question', 'noi dung', 'noidung', 'noi dung cau hoi', 'de bai', 'debai', 'cau', 'q', 'prompt', 'content', 'ten cau hoi',
]);

const ANSWER_HEADER_KEYS = new Set([
  'dap an', 'dapan', 'dap an dung', 'dapandung', 'answer', 'correct', 'correct answer', 'key', 'ket qua', 'ketqua', 'tra loi', 'traloi', 'ans', 'phuong an dung', 'cau tra loi dung',
]);

const CHOICE_TEXT_HEADER_KEYS = new Set([
  'phuong an', 'phuong an tra loi', 'lua chon', 'cau tra loi', 'noi dung dap an', 'noi dung tra loi', 'option', 'choice',
]);

const IS_CORRECT_FLAG_KEYS = new Set([
  'dung sai', 'dung', 'la dap an dung', 'is correct', 'correct flag', 'chon', 'tich', 'danh dau', 'diem', 'trang thai',
]);

const EXPLANATION_HEADER_KEYS = new Set([
  'giai thich', 'giaithich', 'explanation', 'ghi chu', 'ghichu', 'note', 'can cu', 'tai lieu', 'goi y', 'goiy',
]);

const OPTION_HEADER_MAP = {
  a: 'A', 'dap an a': 'A', 'phuong an a': 'A', 'option a': 'A', 'lua chon a': 'A', 'pa a': 'A', 'cau a': 'A',
  b: 'B', 'dap an b': 'B', 'phuong an b': 'B', 'option b': 'B', 'lua chon b': 'B', 'pa b': 'B', 'cau b': 'B',
  c: 'C', 'dap an c': 'C', 'phuong an c': 'C', 'option c': 'C', 'lua chon c': 'C', 'pa c': 'C', 'cau c': 'C',
  d: 'D', 'dap an d': 'D', 'phuong an d': 'D', 'option d': 'D', 'lua chon d': 'D', 'pa d': 'D', 'cau d': 'D',
  e: 'E', 'dap an e': 'E', 'phuong an e': 'E', 'option e': 'E',
  f: 'F', 'dap an f': 'F', 'phuong an f': 'F', 'option f': 'F',
};

const SKIP_SHEET_NAME_RE = /(?:ty\s*le|thong\s*ke|muc\s*luc|bia|huong\s*dan|summary)/i;
const LETTER_ONLY_RE = /^(?:đáp\s*án\s*|dap\s*an\s*|phương\s*án\s*|phuong\s*an\s*|chọn\s*|chon\s*)?([A-Fa-f])\s*[.):]?$/i;
const LEADING_LETTER_RE = /^\s*([A-Fa-f])\s*[.:)\-]\s*(.+)$/s;
const TRUTHY_FLAG_RE = /^(?:x|✓|✔|1|true|yes|y|dung|đúng|correct|d|đ|100%?)$/i;

function normHeader(val) {
  return stripAccents(String(val || ''))
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMostlyNumericColumn(rows, startRow, colIdx) {
  let checked = 0;
  let numeric = 0;
  for (let i = startRow; i < Math.min(rows.length, startRow + 15); i++) {
    const v = String(rows[i]?.[colIdx] || '').trim();
    if (!v) continue;
    checked++;
    if (/^\d{1,6}(?:[.,]\d+)?%?$/.test(v) || v.length <= 2) numeric++;
  }
  return checked >= 3 && numeric / checked >= 0.75;
}

function avgTextLength(rows, startRow, colIdx) {
  let sum = 0;
  let cnt = 0;
  for (let i = startRow; i < Math.min(rows.length, startRow + 20); i++) {
    const v = String(rows[i]?.[colIdx] || '').trim();
    if (!v) continue;
    sum += v.length;
    cnt++;
  }
  return cnt > 0 ? sum / cnt : 0;
}

/**
 * Đọc toàn bộ các sheet trong file Excel/CSV -> trả về mảng [{ name, rows }]
 */
async function readAllSheetsRows(file) {
  const lower = (file.name || '').toLowerCase();
  if (!window.XLSX) {
    throw new Error('Thư viện đọc Excel (SheetJS) chưa sẵn sàng.');
  }

  let workbook;
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    const text = await file.text();
    workbook = window.XLSX.read(text, { type: 'string' });
  } else {
    const buf = await file.arrayBuffer();
    workbook = window.XLSX.read(buf, { type: 'array' });
  }

  const sheets = [];
  for (const sheetName of workbook.SheetNames || []) {
    const ws = workbook.Sheets[sheetName];
    if (!ws) continue;
    // raw: false giữ nguyên chuỗi hiển thị như "98%", "0,5m" thay vì số thô 0.98
    const rawRows = window.XLSX.utils.sheet_to_json(ws, {
      header: 1,
      defval: '',
      blankrows: false,
      raw: false,
    });
    const rows = rawRows
      .map((r) => r.map((c) => String(c ?? '').trim()))
      .filter((r) => r.some((c) => c.length > 0));
    if (rows.length > 0) {
      sheets.push({ name: sheetName, rows });
    }
  }
  return sheets;
}

function analyzeHeaderRow(row) {
  const normCells = row.map(normHeader);
  let qCol = null;
  let aCol = null;
  let expCol = null;
  let choiceCol = null;
  let flagCol = null;
  let sttCol = null;
  const optCols = {};
  let score = 0;

  normCells.forEach((h, idx) => {
    if (!h) return;
    if (STT_HEADER_KEYS.has(h) && sttCol === null) {
      sttCol = idx;
      score += 2;
    } else if (QUESTION_HEADER_KEYS.has(h) && qCol === null) {
      qCol = idx;
      score += 6;
    } else if (ANSWER_HEADER_KEYS.has(h) && aCol === null) {
      aCol = idx;
      score += 6;
    } else if (CHOICE_TEXT_HEADER_KEYS.has(h) && choiceCol === null) {
      choiceCol = idx;
      score += 4;
    } else if (IS_CORRECT_FLAG_KEYS.has(h) && flagCol === null) {
      flagCol = idx;
      score += 4;
    } else if (EXPLANATION_HEADER_KEYS.has(h) && expCol === null) {
      expCol = idx;
      score += 2;
    } else if (OPTION_HEADER_MAP[h]) {
      optCols[OPTION_HEADER_MAP[h]] = idx;
      score += 3;
    }
  });

  if (qCol === null) {
    normCells.forEach((h, idx) => {
      if (qCol === null && idx !== sttCol && idx !== aCol && (h.includes('cau hoi') || h.includes('question') || h === 'noi dung')) {
        qCol = idx;
        score += 4;
      }
    });
  }
  const optValues = new Set(Object.values(optCols));
  if (aCol === null) {
    normCells.forEach((h, idx) => {
      if (
        aCol === null &&
        idx !== qCol &&
        !optValues.has(idx) &&
        (h.includes('dap an') || h.includes('answer') || h.includes('ket qua') || h.includes('tra loi') || h.includes('phuong an dung'))
      ) {
        aCol = idx;
        score += 4;
      }
    });
  }
  if (Object.keys(optCols).length === 0) {
    normCells.forEach((h, idx) => {
      if (idx === qCol || idx === aCol || idx === sttCol) return;
      if (/^(?:phuong an|dap an|lua chon|pa|cau)?\s*([a-f])$/.test(h)) {
        const m = h.match(/([a-f])$/);
        if (m) {
          optCols[m[1].toUpperCase()] = idx;
          score += 2;
        }
      }
    });
  }

  // Tự suy luận cột A hoặc D bị dán nhầm tiêu đề (ví dụ sheet "Cong tac an toan": C2 và F2 bị ghi đè, nhưng có B ở cột 3, C ở cột 4, Câu hỏi ở 1, Đáp án ở 6)
  if (qCol !== null && aCol !== null && aCol - qCol === 5) {
    // Khung chuẩn 4 đáp án nằm liên tiếp giữa qCol và aCol: qCol+1=A, qCol+2=B, qCol+3=C, qCol+4=D
    if (optCols.A === undefined) optCols.A = qCol + 1;
    if (optCols.B === undefined) optCols.B = qCol + 2;
    if (optCols.C === undefined) optCols.C = qCol + 3;
    if (optCols.D === undefined) optCols.D = qCol + 4;
  } else {
    if (optCols.B !== undefined && optCols.A === undefined && optCols.B - 1 > (qCol ?? -1)) {
      optCols.A = optCols.B - 1;
    }
    if (optCols.C !== undefined && optCols.D === undefined && aCol !== null && optCols.C + 1 < aCol) {
      optCols.D = optCols.C + 1;
    }
  }

  return { score, qCol, aCol, expCol, choiceCol, flagCol, sttCol, optCols };
}

export function detectColumns(rows, sheetName = '') {
  if (!rows || rows.length === 0) {
    return {
      is_valid_qa_sheet: false,
      has_header: false,
      header_row_idx: -1,
      headers: [],
      question_col: 0,
      answer_col: 1,
      option_cols: {},
      choice_col: null,
      flag_col: null,
      explanation_col: null,
      total_rows: 0,
    };
  }

  let bestRowIdx = -1;
  let bestAnalysis = { score: 0, qCol: null, aCol: null, expCol: null, choiceCol: null, flagCol: null, sttCol: null, optCols: {} };

  const scanLimit = Math.min(rows.length, 15);
  for (let r = 0; r < scanLimit; r++) {
    const nonEmpty = rows[r].filter((c) => c.trim().length > 0).length;
    if (nonEmpty < 2) continue;
    const analysis = analyzeHeaderRow(rows[r]);
    if (analysis.score > bestAnalysis.score) {
      bestAnalysis = analysis;
      bestRowIdx = r;
    }
  }

  const hasHeader = bestAnalysis.score >= 6;
  const headerRowIdx = hasHeader ? bestRowIdx : -1;
  const dataStart = hasHeader ? headerRowIdx + 1 : 0;

  // Bỏ qua sheet bảng thống kê/tỷ lệ nếu tên sheet giống thống kê và không có hàng tiêu đề Câu hỏi + Đáp án rõ ràng
  const isLikelySummarySheet =
    SKIP_SHEET_NAME_RE.test(stripAccents(sheetName)) &&
    (bestAnalysis.qCol === null || bestAnalysis.aCol === null);

  let maxCols = 0;
  for (let i = Math.max(0, headerRowIdx); i < Math.min(rows.length, dataStart + 20); i++) {
    if (rows[i].length > maxCols) maxCols = rows[i].length;
  }

  let qCol = bestAnalysis.qCol;
  let aCol = bestAnalysis.aCol;
  const optCols = bestAnalysis.optCols || {};
  const choiceCol = bestAnalysis.choiceCol;
  const flagCol = bestAnalysis.flagCol;

  if (qCol === null || isMostlyNumericColumn(rows, dataStart, qCol)) {
    let bestTextCol = -1;
    let bestLen = -1;
    for (let c = 0; c < maxCols; c++) {
      if (c === bestAnalysis.sttCol || c === aCol || c === flagCol) continue;
      if (isMostlyNumericColumn(rows, dataStart, c)) continue;
      const avgL = avgTextLength(rows, dataStart, c);
      if (avgL > bestLen) {
        bestLen = avgL;
        bestTextCol = c;
      }
    }
    qCol = bestTextCol >= 0 ? bestTextCol : 0;
  }

  if (aCol === null) {
    if (choiceCol !== null) {
      aCol = choiceCol;
    } else {
      const optSet = new Set(Object.values(optCols));
      for (let c = 0; c < maxCols; c++) {
        if (c !== qCol && c !== bestAnalysis.sttCol && !optSet.has(c) && c !== bestAnalysis.expCol) {
          aCol = c;
          if (c > qCol) break;
        }
      }
      if (aCol === null) aCol = qCol + 1 < maxCols ? qCol + 1 : 0;
    }
  }

  const headerSource = hasHeader ? rows[headerRowIdx] : [];
  const headers = [];
  for (let c = 0; c < maxCols; c++) {
    const h = String(headerSource[c] || '').trim();
    headers.push(h || `Cột ${c + 1}`);
  }

  // Một sheet hợp lệ phải không phải sheet thống kê và có dữ liệu
  const dataCount = Math.max(0, rows.length - dataStart);
  const isValidQaSheet = !isLikelySummarySheet && dataCount > 0 && (hasHeader || dataCount >= 3);

  return {
    is_valid_qa_sheet: isValidQaSheet,
    has_header: hasHeader,
    header_row_idx: headerRowIdx,
    headers,
    question_col: qCol,
    answer_col: aCol,
    option_cols: optCols,
    choice_col: choiceCol,
    flag_col: flagCol,
    explanation_col: bestAnalysis.expCol,
    total_rows: dataCount,
  };
}

function resolveAnswerEntry(rawAnswer, options) {
  const ans = String(rawAnswer || '').trim();
  if (!ans) return { answerText: '', originalLabel: '' };

  const mLetter = ans.match(LETTER_ONLY_RE);
  if (mLetter) {
    const letter = mLetter[1].toUpperCase();
    if (options[letter]) {
      return { answerText: cleanOptionPrefix(options[letter]), originalLabel: letter };
    }
    return { answerText: letter, originalLabel: letter };
  }

  const mLead = ans.match(LEADING_LETTER_RE);
  if (mLead) {
    return { answerText: mLead[2].trim(), originalLabel: mLead[1].toUpperCase() };
  }

  const normAns = normalizeText(ans, false);
  for (const [letter, optVal] of Object.entries(options)) {
    if (normalizeText(cleanOptionPrefix(optVal), false) === normAns) {
      return { answerText: cleanOptionPrefix(optVal), originalLabel: letter };
    }
  }

  return { answerText: ans, originalLabel: '' };
}

function extractItemsFromSheet(sheetName, rows, overrides = {}) {
  const detected = detectColumns(rows, sheetName);
  if (!overrides.forceRead && !detected.is_valid_qa_sheet && overrides.sheetName === 'ALL') {
    return [];
  }

  const dataStart = detected.has_header ? detected.header_row_idx + 1 : 0;
  const qIdx =
    overrides.questionCol !== undefined && overrides.questionCol !== '' && overrides.questionCol !== 'auto'
      ? Number(overrides.questionCol)
      : detected.question_col;
  const aIdx =
    overrides.answerCol !== undefined && overrides.answerCol !== '' && overrides.answerCol !== 'auto'
      ? Number(overrides.answerCol)
      : detected.answer_col;
  const optCols = detected.option_cols;
  const expIdx = detected.explanation_col;
  const flagIdx = detected.flag_col;

  const dataRows = rows.slice(dataStart);

  const isVerticalFlagMode =
    flagIdx !== null &&
    flagIdx !== qIdx &&
    flagIdx !== aIdx &&
    (overrides.questionCol === 'auto' || overrides.questionCol === undefined);

  if (isVerticalFlagMode) {
    const grouped = new Map();
    let lastQText = '';
    const letters = ['A', 'B', 'C', 'D', 'E', 'F'];

    for (const row of dataRows) {
      const qRaw = String(row[qIdx] || '').trim();
      const choiceRaw = String(row[aIdx] || '').trim();
      const flagRaw = String(row[flagIdx] || '').trim();
      if (qRaw) lastQText = qRaw;
      const activeQ = qRaw || lastQText;
      if (!activeQ || !choiceRaw) continue;

      const normQ = normalizeText(activeQ);
      if (!grouped.has(normQ)) {
        grouped.set(normQ, {
          question_text: activeQ,
          normalized_question: normQ,
          answer_text: '',
          original_label: '',
          options: {},
          explanation: expIdx !== null ? String(row[expIdx] || '').trim() : '',
          sheet_name: sheetName,
        });
      }
      const rec = grouped.get(normQ);
      const optIdx = Object.keys(rec.options).length;
      const letter = letters[optIdx] || String(optIdx + 1);
      const cleanChoice = cleanOptionPrefix(choiceRaw);
      rec.options[letter] = cleanChoice;
      if (TRUTHY_FLAG_RE.test(flagRaw)) {
        rec.answer_text = cleanChoice;
        rec.original_label = letter;
      }
    }

    const verticalItems = Array.from(grouped.values()).filter((it) => it.question_text && it.answer_text);
    if (verticalItems.length > 0) return verticalItems;
  }

  const items = [];
  for (const row of dataRows) {
    if (qIdx >= row.length || aIdx >= row.length) continue;
    const qText = String(row[qIdx] || '').trim();
    const rawAns = String(row[aIdx] || '').trim();
    if (!qText || !rawAns) continue;
    if (QUESTION_HEADER_KEYS.has(normHeader(qText)) && ANSWER_HEADER_KEYS.has(normHeader(rawAns))) continue;

    const options = {};
    for (const [letter, colIdx] of Object.entries(optCols)) {
      if (colIdx < row.length && String(row[colIdx] || '').trim()) {
        options[letter] = cleanOptionPrefix(String(row[colIdx]).trim());
      }
    }

    const { answerText, originalLabel } = resolveAnswerEntry(rawAns, options);
    if (!answerText) continue;
    const explanation = expIdx !== null && expIdx < row.length ? String(row[expIdx] || '').trim() : '';

    items.push({
      question_text: qText,
      normalized_question: normalizeText(qText),
      answer_text: answerText,
      original_label: originalLabel,
      options,
      explanation,
      sheet_name: sheetName,
    });
  }
  return items;
}

export async function previewSourceFile(file, overrides = {}) {
  const sheets = await readAllSheetsRows(file);
  if (!sheets.length) {
    throw new Error('File Excel/CSV không có dữ liệu trong bất kỳ sheet nào.');
  }

  const sheetSummaries = [];
  const validSheets = [];
  const skippedSheetNames = [];
  for (const s of sheets) {
    const det = detectColumns(s.rows, s.name);
    if (det.is_valid_qa_sheet) {
      validSheets.push(s);
      sheetSummaries.push({
        name: s.name,
        total_rows: det.total_rows,
        header_row_idx: det.header_row_idx,
        headers: det.headers,
        question_col: det.question_col,
        answer_col: det.answer_col,
        option_cols: det.option_cols,
      });
    } else {
      skippedSheetNames.push(s.name);
    }
  }

  if (!sheetSummaries.length) {
    // Fallback nếu tất cả sheet đều không có header rõ ràng
    skippedSheetNames.length = 0;
    for (const s of sheets) {
      const det = detectColumns(s.rows, s.name);
      validSheets.push(s);
      sheetSummaries.push({
        name: s.name,
        total_rows: det.total_rows,
        header_row_idx: det.header_row_idx,
        headers: det.headers,
        question_col: det.question_col,
        answer_col: det.answer_col,
        option_cols: det.option_cols,
      });
    }
  }

  let primaryIdx = 0;
  if (overrides.sheetName && overrides.sheetName !== 'ALL') {
    const foundIdx = validSheets.findIndex((s) => s.name === overrides.sheetName);
    if (foundIdx >= 0) primaryIdx = foundIdx;
  }

  const primarySheet = validSheets[primaryIdx];
  const primary = sheetSummaries[primaryIdx];
  const totalRowsAll = sheetSummaries.reduce((acc, s) => acc + s.total_rows, 0);

  const samplePreview = extractItemsFromSheet(primarySheet.name, primarySheet.rows, {
    sheetName: primarySheet.name,
    forceRead: true,
    questionCol: overrides.questionCol ?? 'auto',
    answerCol: overrides.answerCol ?? 'auto',
  }).slice(0, 3);

  return {
    sheet_count: sheetSummaries.length,
    skipped_sheets: skippedSheetNames.length,
    skipped_sheet_names: skippedSheetNames,
    sheets: sheetSummaries,
    headers: primary.headers,
    header_row_idx: primary.header_row_idx,
    question_col: primary.question_col,
    answer_col: primary.answer_col,
    option_cols: primary.option_cols,
    total_rows: totalRowsAll,
    sample_preview: samplePreview,
  };
}

export async function parseSourceFile(file, overrides = {}) {
  const lower = (file.name || '').toLowerCase();

  if (lower.endsWith('.json')) {
    const text = await file.text();
    let data = JSON.parse(text);
    if (!Array.isArray(data)) {
      data = data.questions || data.items || [];
    }
    if (!Array.isArray(data)) throw new Error('File JSON phải chứa danh sách câu hỏi.');
    const items = [];
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const q = String(entry.question || entry.question_text || entry.cau_hoi || '').trim();
      const rawA = String(entry.answer || entry.answer_text || entry.dap_an || '').trim();
      const cleanOpts = {};
      if (entry.options && typeof entry.options === 'object') {
        for (const [k, v] of Object.entries(entry.options)) {
          if (String(v || '').trim()) cleanOpts[String(k).toUpperCase().slice(0, 1)] = cleanOptionPrefix(String(v));
        }
      }
      const { answerText, originalLabel } = resolveAnswerEntry(rawA, cleanOpts);
      if (q && answerText) {
        items.push({
          question_text: q,
          normalized_question: normalizeText(q),
          answer_text: answerText,
          original_label: originalLabel || String(entry.original_label || '').toUpperCase().slice(0, 1),
          options: cleanOpts,
          explanation: String(entry.explanation || '').trim(),
          sheet_name: 'JSON',
        });
      }
    }
    if (!items.length) throw new Error('Không tìm thấy câu hỏi hợp lệ trong file JSON.');
    return { items, sheet_stats: [{ name: 'JSON', count: items.length }] };
  }

  const sheets = await readAllSheetsRows(file);
  if (!sheets.length) throw new Error('File Excel/CSV không có dữ liệu.');

  const selectedSheet = overrides.sheetName || 'ALL';
  const targetSheets = selectedSheet === 'ALL' ? sheets : sheets.filter((s) => s.name === selectedSheet);

  const allItems = [];
  const sheetStats = [];
  let skippedSheets = 0;

  for (const s of targetSheets) {
    const det = detectColumns(s.rows, s.name);
    if (selectedSheet === 'ALL' && !det.is_valid_qa_sheet) {
      skippedSheets++;
      continue;
    }
    const sheetItems = extractItemsFromSheet(s.name, s.rows, {
      ...overrides,
      sheetName: selectedSheet,
    });
    if (sheetItems.length > 0) {
      allItems.push(...sheetItems);
      sheetStats.push({ name: s.name, count: sheetItems.length });
    }
  }

  // Fallback nếu tất cả sheet đều bị đánh dấu không có header chuẩn (đồng bộ với previewSourceFile)
  if (!allItems.length && selectedSheet === 'ALL' && skippedSheets === targetSheets.length) {
    skippedSheets = 0;
    for (const s of targetSheets) {
      const sheetItems = extractItemsFromSheet(s.name, s.rows, {
        ...overrides,
        sheetName: selectedSheet,
        forceRead: true,
      });
      if (sheetItems.length > 0) {
        allItems.push(...sheetItems);
        sheetStats.push({ name: s.name, count: sheetItems.length });
      }
    }
  }

  if (!allItems.length) {
    throw new Error('Không trích xuất được câu hỏi hợp lệ nào từ các sheet. Hãy kiểm tra lại cột Câu hỏi và Đáp án.');
  }

  return { items: allItems, sheet_stats: sheetStats, skipped_sheets: skippedSheets };
}

export const SAMPLE_DATASET_ROWS = [
  ['Câu hỏi', 'A', 'B', 'C', 'D', 'Đáp án đúng', 'Giải thích'],
  [
    'Giao thức nào hoạt động ở tầng Transport đảm bảo truyền dữ liệu tin cậy theo kết nối?',
    'TCP (Transmission Control Protocol)',
    'UDP (User Datagram Protocol)',
    'ICMP (Internet Control Message Protocol)',
    'ARP (Address Resolution Protocol)',
    'A',
    'TCP thiết lập bắt tay 3 bước và đảm bảo thứ tự, độ tin cậy gói tin.',
  ],
  [
    'Trong cơ sở dữ liệu quan hệ, khóa ngoại (Foreign Key) dùng để làm gì?',
    'Tăng tốc độ bộ nhớ đệm RAM',
    'Mã hóa dữ liệu bảng',
    'Liên kết hai bảng và đảm bảo toàn vẹn tham chiếu',
    'Xóa tự động các hàng trùng lặp',
    'C',
    'Khóa ngoại tham chiếu tới khóa chính của bảng khác.',
  ],
  [
    'Mô hình tham chiếu OSI gồm bao nhiêu tầng và tầng thấp nhất là tầng nào?',
    '5 tầng, thấp nhất là tầng mạng',
    '7 tầng, thấp nhất là tầng vật lý (Physical)',
    '4 tầng, thấp nhất là tầng liên kết',
    '7 tầng, thấp nhất là tầng ứng dụng',
    'B',
    'OSI gồm 7 tầng từ Physical (tầng 1) đến Application (tầng 7).',
  ],
  [
    'Địa chỉ IPv4 có độ dài bao nhiêu bit?',
    '16 bit',
    '64 bit',
    '128 bit',
    '32 bit (chia làm 4 octet)',
    'D',
    'IPv4 dài 32 bit, IPv6 dài 128 bit.',
  ],
  [
    'Chu kỳ sống của phần mềm theo mô hình thác nước (Waterfall) có đặc điểm nổi bật nào?',
    'Thực hiện tuần tự từng giai đoạn rõ ràng, xong bước trước mới sang bước sau',
    'Bỏ qua hoàn toàn giai đoạn kiểm thử',
    'Không cần thu thập yêu cầu ban đầu',
    'Chỉ áp dụng cho ứng dụng trò chơi',
    'A',
    'Waterfall đi theo luồng tuyến tính từ phân tích, thiết kế, cài đặt đến kiểm thử.',
  ],
  [
    'Trong cấu trúc dữ liệu, ngăn xếp (Stack) hoạt động theo nguyên tắc nào?',
    'FIFO (Vào trước ra trước)',
    'LIFO (Vào sau ra trước)',
    'Truy cập ngẫu nhiên theo chỉ số bất kỳ',
    'Sắp xếp tăng dần tự động',
    'B',
    'Stack tuân theo nguyên lý Last-In First-Out.',
  ],
  [
    'Lệnh SQL nào dùng để lọc kết quả sau khi đã gom nhóm bằng GROUP BY?',
    'WHERE',
    'ORDER BY',
    'HAVING',
    'DISTINCT',
    'C',
    'WHERE lọc dòng trước khi gom nhóm, HAVING lọc sau GROUP BY.',
  ],
  [
    'Giao thức HTTPS sử dụng cổng mặc định nào trên máy chủ web?',
    'Cổng 21',
    'Cổng 80',
    'Cổng 22',
    'Cổng 443',
    'D',
    'HTTP mặc định cổng 80, HTTPS mặc định cổng 443.',
  ],
];

export function getSampleQuestionObjects() {
  return SAMPLE_DATASET_ROWS.slice(1).map((r) => {
    const options = { A: r[1], B: r[2], C: r[3], D: r[4] };
    const { answerText, originalLabel } = resolveAnswerEntry(r[5], options);
    return {
      question_text: r[0],
      normalized_question: normalizeText(r[0]),
      answer_text: answerText,
      original_label: originalLabel,
      options,
      explanation: r[6],
      sheet_name: 'BoDeMau',
    };
  });
}

export function downloadSampleExcel() {
  if (!window.XLSX) {
    throw new Error('Không tìm thấy thư viện SheetJS.');
  }
  const wb = window.XLSX.utils.book_new();
  const ws1 = window.XLSX.utils.aoa_to_sheet(SAMPLE_DATASET_ROWS.slice(0, 5));
  const ws2 = window.XLSX.utils.aoa_to_sheet([SAMPLE_DATASET_ROWS[0], ...SAMPLE_DATASET_ROWS.slice(5)]);
  window.XLSX.utils.book_append_sheet(wb, ws1, 'Phan1_Mang_CSDL');
  window.XLSX.utils.book_append_sheet(wb, ws2, 'Phan2_KTPM_SQL');
  window.XLSX.writeFile(wb, 'mau_nguon_dap_an_nhieu_sheet.xlsx');
}
