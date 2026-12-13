/**
 * Động cơ chuẩn hóa tiếng Việt, so khớp câu hỏi >= 90%, chống đảo đáp án và rút gọn phần đầu.
 * Chạy 100% trên thiết bị iPhone/Android (< 10ms).
 */

const QUESTION_PREFIX_RE = /^\s*(?:câu(?:\s*hỏi)?|question|bài|q|cau)\s*#?\s*\d+\s*[:.\-)\]]*\s*/i;
const NUMERIC_PREFIX_RE = /^\s*(?:\[\s*\d+\s*]|\(\s*\d+\s*\)|\d+\s*[.:)\-])\s*/;
const OPTION_PREFIX_RE = /^\s*([A-Fa-f])\s*[.:)\-]\s*/;

export function stripAccents(text) {
  return String(text || '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function cleanQuestionPrefix(text) {
  let s = String(text || '').normalize('NFC').trim();
  for (let i = 0; i < 2; i++) {
    const prev = s;
    s = s.replace(QUESTION_PREFIX_RE, '').replace(NUMERIC_PREFIX_RE, '');
    if (s === prev) break;
  }
  return s.trim();
}

export function cleanOptionPrefix(text) {
  return String(text || '').normalize('NFC').trim().replace(OPTION_PREFIX_RE, '').trim();
}

export function normalizeText(text, stripPrefix = true) {
  let s = stripPrefix ? cleanQuestionPrefix(text) : String(text || '').normalize('NFC').trim();
  s = s.toLowerCase();
  s = s.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

export function shortenHead(text, maxChars = 64) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  let cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars * 0.55)) {
    cut = cut.slice(0, lastSpace);
  }
  return cut.replace(/[ ,;:\-]+$/, '') + '…';
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  let s1 = a;
  let s2 = b;
  if (s1.length > s2.length) {
    s1 = b;
    s2 = a;
  }
  const m = s1.length;
  const n = s2.length;
  if (m === 0) return n;

  let prev = new Uint16Array(m + 1);
  let curr = new Uint16Array(m + 1);
  for (let i = 0; i <= m; i++) prev[i] = i;

  for (let j = 1; j <= n; j++) {
    curr[0] = j;
    const ch2 = s2.charCodeAt(j - 1);
    for (let i = 1; i <= m; i++) {
      const cost = s1.charCodeAt(i - 1) === ch2 ? 0 : 1;
      const del = prev[i] + 1;
      const ins = curr[i - 1] + 1;
      const sub = prev[i - 1] + cost;
      curr[i] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[m];
}

function seqRatio(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 100;
  const maxLen = Math.max(a.length, b.length);
  const dist = levenshteinDistance(a, b);
  return Math.max(0, (1 - dist / maxLen) * 100);
}

function tokenSortRatio(a, b) {
  if (!a || !b) return 0;
  const ta = a.split(' ').sort().join(' ');
  const tb = b.split(' ').sort().join(' ');
  return seqRatio(ta, tb);
}

function partialRatio(a, b) {
  if (!a || !b) return 0;
  const shortStr = a.length <= b.length ? a : b;
  const longStr = a.length <= b.length ? b : a;
  const sLen = shortStr.length;
  const lLen = longStr.length;
  if (sLen === 0) return 0;
  if (longStr.includes(shortStr)) return 100;

  let best = 0;
  const step = Math.max(1, Math.floor(sLen / 10));
  for (let i = 0; i <= lLen - sLen; i += step) {
    const sc = seqRatio(shortStr, longStr.slice(i, i + sLen));
    if (sc > best) best = sc;
    if (best >= 99) break;
  }
  return best;
}

export function computeQuestionSimilarity(scannedNorm, dbNorm) {
  if (!scannedNorm || !dbNorm) return 0;
  if (scannedNorm === dbNorm) return 100;

  const lenS = scannedNorm.length;
  const lenD = dbNorm.length;
  const lenRatio = Math.min(lenS, lenD) / Math.max(lenS, lenD);

  // Lọc nhanh nếu độ dài quá chênh lệch
  if (lenRatio < 0.35 && lenS < 22) return 0;

  const rExact = seqRatio(scannedNorm, dbNorm);
  const rToken = tokenSortRatio(scannedNorm, dbNorm);
  const sAscii = stripAccents(scannedNorm);
  const dAscii = stripAccents(dbNorm);
  const rAscii = seqRatio(sAscii, dAscii);

  const baseScore = 0.6 * rExact + 0.25 * rToken + 0.15 * rAscii;

  const wordsS = scannedNorm.split(' ');
  if (lenS < lenD && lenS >= 22 && wordsS.length >= 5 && lenRatio >= 0.45) {
    const pRatio = partialRatio(scannedNorm, dbNorm);
    const pAscii = partialRatio(sAscii, dAscii);
    let partialScore = (0.8 * pRatio + 0.2 * pAscii) * (0.9 + 0.1 * lenRatio);
    if (dbNorm.startsWith(scannedNorm.slice(0, Math.max(12, Math.floor(lenS / 2))))) {
      partialScore = Math.min(100, partialScore + 1.5);
    }
    return Math.round(Math.max(baseScore, partialScore) * 100) / 100;
  }

  return Math.round(baseScore * 100) / 100;
}

export function resolveShuffledAnswer(correctAnswerText, originalLabel, scannedOptions) {
  const cleanCorrect = cleanOptionPrefix(correctAnswerText);
  const normCorrect = normalizeText(cleanCorrect, false);
  const asciiCorrect = stripAccents(normCorrect);
  const orig = String(originalLabel || '').trim().toUpperCase().slice(0, 1);

  if (!scannedOptions || Object.keys(scannedOptions).length === 0 || !normCorrect) {
    return {
      pc_option_letter: '',
      pc_option_text: '',
      option_match_score: 0,
      is_shuffled: false,
      original_label: orig,
      mapping_note: 'Chỉ quét câu hỏi (chưa thấy danh sách A/B/C/D trên ảnh)',
    };
  }

  let bestLetter = '';
  let bestText = '';
  let bestScore = 0;

  for (const [rawLetter, rawOptText] of Object.entries(scannedOptions)) {
    const letter = String(rawLetter).trim().toUpperCase().slice(0, 1);
    const optClean = cleanOptionPrefix(String(rawOptText || ''));
    const optNorm = normalizeText(optClean, false);
    if (!optNorm) continue;

    const rFull = seqRatio(normCorrect, optNorm);
    const rTok = tokenSortRatio(normCorrect, optNorm);
    const rAsc = seqRatio(asciiCorrect, stripAccents(optNorm));
    let score = 0.55 * rFull + 0.25 * rTok + 0.2 * rAsc;

    if (Math.min(normCorrect.length, optNorm.length) >= 8) {
      const pSc = partialRatio(normCorrect, optNorm);
      if (pSc >= 92) score = Math.max(score, pSc * 0.94);
    }

    if (score > bestScore) {
      bestScore = score;
      bestLetter = letter;
      bestText = optClean;
    }
  }

  if (bestScore >= 70 && bestLetter) {
    const isShuffled = Boolean(orig && orig !== bestLetter);
    const note = isShuffled
      ? `Trên PC chọn ${bestLetter} (đã đảo từ gốc ${orig})`
      : orig
      ? `Trên PC chọn ${bestLetter} (trùng vị trí gốc ${orig})`
      : `Trên PC chọn ${bestLetter} (khớp nội dung ${Math.round(bestScore)}%)`;
    return {
      pc_option_letter: bestLetter,
      pc_option_text: bestText,
      option_match_score: Math.round(bestScore * 100) / 100,
      is_shuffled: isShuffled,
      original_label: orig,
      mapping_note: note,
    };
  }

  return {
    pc_option_letter: '',
    pc_option_text: '',
    option_match_score: Math.round(bestScore * 100) / 100,
    is_shuffled: false,
    original_label: orig,
    mapping_note: 'Đối chiếu trực tiếp nội dung đáp án đúng bên dưới',
  };
}

export function matchQuestion(scannedQuestion, dbQuestions, scannedOptions = {}, minScore = 90, topK = 3) {
  const scannedClean = cleanQuestionPrefix(scannedQuestion);
  const scannedNorm = normalizeText(scannedClean, false);

  if (!scannedNorm) {
    return {
      matched: false,
      min_score: Number(minScore),
      best_score: 0,
      scanned_question: scannedQuestion || '',
      scanned_question_short: '',
      scanned_options: scannedOptions || {},
      result: null,
      candidates: [],
      message: 'Chưa đọc được nội dung câu hỏi từ ảnh.',
    };
  }

  if (!dbQuestions || dbQuestions.length === 0) {
    return {
      matched: false,
      min_score: Number(minScore),
      best_score: 0,
      scanned_question: scannedQuestion || '',
      scanned_question_short: shortenHead(scannedClean, 68),
      scanned_options: scannedOptions || {},
      result: null,
      candidates: [],
      message: 'Kho dữ liệu nguồn trên máy đang trống. Hãy mở 📚 Nguồn để tải file Excel/CSV.',
    };
  }

  const scored = dbQuestions.map((item) => {
    const dbNorm = item.normalized_question || normalizeText(item.question_text || '');
    return { score: computeQuestionSimilarity(scannedNorm, dbNorm), item };
  });

  scored.sort((a, b) => b.score - a.score);
  const topItems = scored.slice(0, topK);
  const bestScore = topItems[0].score;
  const isMatched = bestScore >= Number(minScore);

  const candidates = topItems.map(({ score, item }) => {
    const qFull = cleanQuestionPrefix(item.question_text);
    const aFull = cleanOptionPrefix(item.answer_text);
    const shuffleInfo = resolveShuffledAnswer(aFull, item.original_label || '', scannedOptions);
    return {
      id: item.id,
      dataset_id: item.dataset_id,
      dataset_name: item.dataset_name || '',
      score: Math.round(score * 100) / 100,
      question_full: item.question_text,
      question_short: shortenHead(qFull, 66),
      answer_full: aFull,
      answer_short: shortenHead(aFull, 68),
      original_label: shuffleInfo.original_label,
      pc_option_letter: shuffleInfo.pc_option_letter,
      pc_option_text: shuffleInfo.pc_option_text,
      option_match_score: shuffleInfo.option_match_score,
      is_shuffled: shuffleInfo.is_shuffled,
      mapping_note: shuffleInfo.mapping_note,
      options: item.options || {},
      explanation: item.explanation || '',
    };
  });

  return {
    matched: isMatched,
    min_score: Number(minScore),
    best_score: Math.round(bestScore * 100) / 100,
    scanned_question: scannedQuestion || '',
    scanned_question_short: shortenHead(scannedClean, 68),
    scanned_options: scannedOptions || {},
    result: isMatched ? candidates[0] : null,
    candidates,
    message: isMatched
      ? `Đã tìm thấy đáp án khớp ${Math.round(bestScore * 10) / 10}%`
      : `Không có câu nào khớp ≥ ${Math.round(minScore)}% (cao nhất: ${Math.round(bestScore * 10) / 10}%)`,
  };
}
