/**
 * Đọc file Excel (.xlsx, .xls - hỗ trợ đọc TẤT CẢ các sheet), CSV (.csv, .tsv), JSON trực tiếp trên iPhone bằng SheetJS.
 * Tự động nhận diện cột Câu hỏi, A/B/C/D, Đáp án đúng cho từng sheet và tạo file Excel mẫu.
 */

import { cleanOptionPrefix, normalizeText, stripAccents } from './matcher.js';

const QUESTION_HEADER_KEYS = new Set([
  'cau hoi', 'cauhoi', 'question', 'noi dung', 'noidung', 'de bai', 'debai', 'cau', 'q', 'prompt', 'content',
]);

const ANSWER_HEADER_KEYS = new Set([
  'dap an', 'dapan', 'dap an dung', 'dapandung', 'answer', 'correct', 'correct answer', 'key', 'ket qua', 'ketqua', 'tra loi', 'traloi', 'ans',
]);

const EXPLANATION_HEADER_KEYS = new Set([
  'giai thich', 'giaithich', 'explanation', 'ghi chu', 'ghichu', 'note',
]);

const OPTION_HEADER_MAP = {
  a: 'A', 'dap an a': 'A', 'phuong an a': 'A', 'option a': 'A', 'lua chon a': 'A',
  b: 'B', 'dap an b': 'B', 'phuong an b': 'B', 'option b': 'B', 'lua chon b': 'B',
  c: 'C', 'dap an c': 'C', 'phuong an c': 'C', 'option c': 'C', 'lua chon c': 'C',
  d: 'D', 'dap an d': 'D', 'phuong an d': 'D', 'option d': 'D', 'lua chon d': 'D',
  e: 'E', 'option e': 'E',
  f: 'F', 'option f': 'F',
};

const LETTER_ONLY_RE = /^(?:đáp\s*án\s*|dap\s*an\s*|chọn\s*|chon\s*)?([A-Fa-f])\s*[.):]?$/i;
const LEADING_LETTER_RE = /^\s*([A-Fa-f])\s*[.:)\-]\s*(.+)$/s;

function normHeader(val) {
  return stripAccents(String(val || ''))
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
    const rawRows = window.XLSX.utils.sheet_to_json(ws, {
      header: 1,
      defval: '',
      blankrows: false,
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

export function detectColumns(rows) {
  if (!rows || rows.length === 0) {
    return {
      has_header: false,
      headers: [],
      question_col: 0,
      answer_col: 1,
      option_cols: {},
      explanation_col: null,
      total_rows: 0,
    };
  }

  const first = rows[0];
  const normFirst = first.map(normHeader);

  let qCol = null;
  let aCol = null;
  let expCol = null;
  const optCols = {};

  normFirst.forEach((h, idx) => {
    if (QUESTION_HEADER_KEYS.has(h) && qCol === null) qCol = idx;
    else if (ANSWER_HEADER_KEYS.has(h) && aCol === null) aCol = idx;
    else if (EXPLANATION_HEADER_KEYS.has(h) && expCol === null) expCol = idx;
    else if (OPTION_HEADER_MAP[h]) optCols[OPTION_HEADER_MAP[h]] = idx;
  });

  if (qCol === null) {
    normFirst.forEach((h, idx) => {
      if (qCol === null && (h.includes('cau hoi') || h.includes('question') || h.includes('noi dung')) && idx !== aCol) {
        qCol = idx;
      }
    });
  }
  const optValues = new Set(Object.values(optCols));
  if (aCol === null) {
    normFirst.forEach((h, idx) => {
      if (aCol === null && (h.includes('dap an') || h.includes('answer') || h.includes('ket qua') || h.includes('correct')) && !optValues.has(idx)) {
        aCol = idx;
      }
    });
  }

  const hasHeader = qCol !== null || aCol !== null || Object.keys(optCols).length > 0;

  if (qCol === null) {
    if (first.length >= 3 && rows.length > 1 && /^\d+$/.test(rows[1][0])) qCol = 1;
    else qCol = 0;
  }
  if (aCol === null) {
    aCol = qCol + 1 < first.length ? qCol + 1 : 0;
  }

  const headers = hasHeader ? first : first.map((_, i) => `Cột ${i + 1}`);
  return {
    has_header: hasHeader,
    headers,
    question_col: qCol,
    answer_col: aCol,
    option_cols: optCols,
    explanation_col: expCol,
    total_rows: rows.length - (hasHeader ? 1 : 0),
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
  const detected = detectColumns(rows);
  const useHeader = overrides.hasHeader !== undefined ? overrides.hasHeader : detected.has_header;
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

  const dataRows = useHeader ? rows.slice(1) : rows;
  const items = [];

  for (const row of dataRows) {
    if (qIdx >= row.length || aIdx >= row.length) continue;
    const qText = String(row[qIdx] || '').trim();
    const rawAns = String(row[aIdx] || '').trim();
    if (!qText || !rawAns) continue;

    const options = {};
    for (const [letter, colIdx] of Object.entries(optCols)) {
      if (colIdx < row.length && String(row[colIdx] || '').trim()) {
        options[letter] = cleanOptionPrefix(String(row[colIdx]).trim());
      }
    }

    const { answerText, originalLabel } = resolveAnswerEntry(rawAns, options);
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

export async function previewSourceFile(file) {
  const sheets = await readAllSheetsRows(file);
  if (!sheets.length) {
    throw new Error('File Excel/CSV không có dữ liệu trong bất kỳ sheet nào.');
  }

  const sheetSummaries = sheets.map((s) => {
    const det = detectColumns(s.rows);
    return {
      name: s.name,
      total_rows: det.total_rows,
      headers: det.headers,
      question_col: det.question_col,
      answer_col: det.answer_col,
      option_cols: det.option_cols,
    };
  });

  const primary = sheetSummaries[0];
  const totalRowsAll = sheetSummaries.reduce((acc, s) => acc + s.total_rows, 0);

  return {
    sheet_count: sheetSummaries.length,
    sheets: sheetSummaries,
    headers: primary.headers,
    question_col: primary.question_col,
    answer_col: primary.answer_col,
    option_cols: primary.option_cols,
    total_rows: totalRowsAll,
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

  for (const s of targetSheets) {
    // Nếu đang đọc tất cả các sheet và người dùng để 'auto', tự động nhận diện cột chuẩn cho từng sheet riêng biệt
    const sheetItems = extractItemsFromSheet(s.name, s.rows, overrides);
    if (sheetItems.length > 0) {
      allItems.push(...sheetItems);
      sheetStats.push({ name: s.name, count: sheetItems.length });
    }
  }

  if (!allItems.length) {
    throw new Error('Không trích xuất được câu hỏi hợp lệ nào từ các sheet. Hãy kiểm tra lại cột Câu hỏi và Đáp án.');
  }

  return { items: allItems, sheet_stats: sheetStats };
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
