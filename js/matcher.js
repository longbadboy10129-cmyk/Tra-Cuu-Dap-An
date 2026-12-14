/**
 * Động cơ chuẩn hóa tiếng Việt, so khớp câu hỏi >= 90%, phân biệt các biến thể cùng đề bài
 * bằng bộ 4 phương án A/B/C/D, chống đảo đáp án và rút gọn phần đầu.
 */

const QUESTION_PREFIX_RE = /^\s*(?:câu(?:\s*hỏi)?|question|bài|q|cau)\s*#?\s*\d+\s*[:.\-)\]]*\s*/i;
const NUMERIC_PREFIX_RE = /^\s*(?:\[\s*\d+\s*]|\(\s*\d+\s*\)|\d+\s*[.:)\-])\s*/;
const BARE_NUMERIC_PREFIX_RE = /^\s*\d{1,3}\s+(?=\p{Lu})/u;
const OPTION_PREFIX_RE = /^\s*([A-Fa-f])\s*[.:)\-]\s*/;
const GENERIC_OPT_RE = /^(?:cả\s*[234]\s*(?:ý|đáp\s*án|phương\s*án)|tất\s*cả\s*(?:các)?\s*(?:ý|đáp\s*án|phương\s*án|hành\s*vi)|cả\s*a\s*(?:và|,)?\s*b|không\s*có\s*ý\s*nào)/i;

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
    s = s.replace(QUESTION_PREFIX_RE, '').replace(NUMERIC_PREFIX_RE, '').replace(BARE_NUMERIC_PREFIX_RE, '');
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

function optionTextSimilarity(normA, asciiA, normB, asciiB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 100;
  const rFull = seqRatio(normA, normB);
  const rTok = tokenSortRatio(normA, normB);
  const rAsc = seqRatio(asciiA, asciiB);
  let score = 0.55 * rFull + 0.25 * rTok + 0.2 * rAsc;
  if (Math.min(normA.length, normB.length) >= 12) {
    const pSc = partialRatio(normA, normB);
    if (pSc >= 92) score = Math.max(score, pSc * 0.94);
  }
  return score;
}

export function computeQuestionSimilarity(scannedNorm, dbNorm, pre = null) {
  if (!scannedNorm || !dbNorm) return 0;
  if (scannedNorm === dbNorm) return 100;

  const lenS = scannedNorm.length;
  const lenD = dbNorm.length;
  const lenRatio = Math.min(lenS, lenD) / Math.max(lenS, lenD);

  if (lenRatio < 0.35 && lenS < 22) return 0;

  const rExact = seqRatio(scannedNorm, dbNorm);
  const sSorted = pre?.sSorted ?? scannedNorm.split(' ').sort().join(' ');
  const dSorted = pre?.dSorted ?? dbNorm.split(' ').sort().join(' ');
  const rToken = seqRatio(sSorted, dSorted);
  const sAscii = pre?.sAscii ?? stripAccents(scannedNorm);
  const dAscii = pre?.dAscii ?? stripAccents(dbNorm);
  const rAscii = seqRatio(sAscii, dAscii);

  const baseScore = 0.6 * rExact + 0.25 * rToken + 0.15 * rAscii;

  const wordsS = pre?.sWordCount ?? scannedNorm.split(' ').length;
  if (lenS < lenD && lenS >= 22 && wordsS >= 5 && lenRatio >= 0.45 && baseScore >= 32) {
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

const itemIndexCache = new WeakMap();

function getQuestionSearchIndex(item) {
  let cached = itemIndexCache.get(item);
  if (cached) return cached;
  const norm = item.normalized_question || normalizeText(item.question_text || '');
  const ascii = stripAccents(norm);
  const tokens = ascii ? ascii.split(' ') : [];
  const tokenSet = new Set(tokens);
  const sorted = norm ? norm.split(' ').sort().join(' ') : '';
  cached = { norm, ascii, tokenSet, sorted };
  itemIndexCache.set(item, cached);
  return cached;
}

/**
 * Chấm độ khớp giữa toàn bộ tập phương án trên màn hình PC với bộ phương án gốc của 1 câu trong kho.
 * Giúp phân biệt chính xác 100% khi có nhiều câu cùng y hệt đề bài (như 12 câu "Đặt và tháo nối đất...").
 */
function computeOptionSetOverlap(scannedOptions, dbOptions, dbAnswerText) {
  const pcVals = Object.values(scannedOptions || {})
    .map((v) => cleanOptionPrefix(String(v || '')))
    .filter(Boolean);
  if (!pcVals.length) return 0;

  const dbValsRaw = Object.values(dbOptions || {})
    .map((v) => cleanOptionPrefix(String(v || '')))
    .filter(Boolean);
  const cleanAns = cleanOptionPrefix(String(dbAnswerText || ''));
  if (cleanAns && !dbValsRaw.includes(cleanAns)) {
    dbValsRaw.push(cleanAns);
  }
  if (!dbValsRaw.length) return 0;

  const dbNorms = dbValsRaw.map((t) => {
    const norm = normalizeText(t, false);
    return { norm, ascii: stripAccents(norm), generic: GENERIC_OPT_RE.test(t) };
  });

  let weightedSum = 0;
  let totalWeight = 0;

  for (const pcRaw of pcVals) {
    const pcNorm = normalizeText(pcRaw, false);
    if (!pcNorm) continue;
    const pcAscii = stripAccents(pcNorm);
    const isGeneric = GENERIC_OPT_RE.test(pcRaw);
    // Phương án có nội dung cụ thể có trọng số gấp 3 lần câu chung chung ("Cả 2 ý đúng", "Tất cả đều đúng")
    const weight = isGeneric ? 0.45 : 1.5;

    let best = 0;
    for (const d of dbNorms) {
      const sc = optionTextSimilarity(pcNorm, pcAscii, d.norm, d.ascii);
      if (sc > best) best = sc;
    }
    weightedSum += best * weight;
    totalWeight += weight;
  }

  return totalWeight > 0 ? Math.round((weightedSum / totalWeight) * 100) / 100 : 0;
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

    const score = optionTextSimilarity(normCorrect, asciiCorrect, optNorm, stripAccents(optNorm));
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

export function matchQuestion(scannedQuestion, dbQuestions, scannedOptions = {}, minScore = 90, topK = 5) {
  const scannedClean = cleanQuestionPrefix(scannedQuestion);
  const scannedNorm = normalizeText(scannedClean, false);
  const hasScannedOptions = Boolean(scannedOptions && Object.keys(scannedOptions).length > 0);

  if (!scannedNorm) {
    return {
      matched: false,
      min_score: Number(minScore),
      best_score: 0,
      scanned_question: scannedQuestion || '',
      scanned_question_short: '',
      scanned_options: scannedOptions || {},
      same_question_variants: 0,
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
      same_question_variants: 0,
      result: null,
      candidates: [],
      message: 'Kho dữ liệu nguồn trên máy đang trống. Hãy mở 📚 Nguồn để tải file Excel/CSV.',
    };
  }

  const sAscii = stripAccents(scannedNorm);
  const sWords = scannedNorm.split(' ');
  const sSorted = [...sWords].sort().join(' ');
  const sTokenSet = new Set(sAscii.split(' ').filter(Boolean));
  const sTokenSize = sTokenSet.size;

  // Tầng tiền lọc siêu tốc theo từ không dấu (xử lý 2.000+ câu trong < 3ms)
  let shortlist;
  if (dbQuestions.length <= 60) {
    shortlist = dbQuestions.map((item) => ({ item, idx: getQuestionSearchIndex(item), pre: 1 }));
  } else {
    const preScored = new Array(dbQuestions.length);
    let highCount = 0;
    for (let i = 0; i < dbQuestions.length; i++) {
      const item = dbQuestions[i];
      const idx = getQuestionSearchIndex(item);
      let pre = 0;
      if (idx.norm === scannedNorm || idx.ascii === sAscii) {
        pre = 2.0;
        highCount++;
      } else if (sTokenSize > 0 && idx.tokenSet.size > 0) {
        let common = 0;
        if (sTokenSize <= idx.tokenSet.size) {
          for (const t of sTokenSet) {
            if (idx.tokenSet.has(t)) common++;
          }
        } else {
          for (const t of idx.tokenSet) {
            if (sTokenSet.has(t)) common++;
          }
        }
        if (common > 0) {
          const minT = sTokenSize < idx.tokenSet.size ? sTokenSize : idx.tokenSet.size;
          const overlap = common / minT;
          const jaccard = common / (sTokenSize + idx.tokenSet.size - common);
          pre = 0.65 * overlap + 0.35 * jaccard;
          if (pre >= 0.45) highCount++;
        }
      }
      preScored[i] = { item, idx, pre };
    }
    preScored.sort((a, b) => b.pre - a.pre);
    const keepCount = Math.min(dbQuestions.length, Math.min(120, Math.max(45, topK * 6, highCount)));
    shortlist = preScored.slice(0, keepCount);
  }

  const scored = shortlist.map(({ item, idx }) => {
    const qScore = computeQuestionSimilarity(scannedNorm, idx.norm, {
      sAscii,
      dAscii: idx.ascii,
      sSorted,
      dSorted: idx.sorted,
      sWordCount: sWords.length,
    });
    return { qScore, item };
  });

  scored.sort((a, b) => b.qScore - a.qScore);
  const bestQScore = scored[0].qScore;
  const isMatched = bestQScore >= Number(minScore);

  // Lấy toàn bộ các biến thể cùng câu hỏi đạt >= minScore (tối đa 30 biến thể) để so khớp bộ 4 đáp án A/B/C/D!
  const matchedPool = isMatched
    ? scored.filter((x) => x.qScore >= Math.max(Number(minScore), bestQScore - 3.5)).slice(0, 30)
    : scored.slice(0, topK);

  const sameQuestionVariants = isMatched ? matchedPool.length : 0;

  const rankedPool = matchedPool.map(({ qScore, item }) => {
    const qFull = cleanQuestionPrefix(item.question_text);
    const aFull = cleanOptionPrefix(item.answer_text);
    const shuffleInfo = resolveShuffledAnswer(aFull, item.original_label || '', scannedOptions);
    const optOverlap = hasScannedOptions ? computeOptionSetOverlap(scannedOptions, item.options, aFull) : 0;

    // Điểm xếp hạng tổng hợp: ưu tiên khớp câu hỏi cao + khớp toàn bộ tập 4 phương án + đáp án đúng có mặt trên PC
    const compositeRank = hasScannedOptions
      ? qScore * 0.45 + optOverlap * 0.42 + shuffleInfo.option_match_score * 0.13
      : qScore;

    let mappingNote = shuffleInfo.mapping_note;
    if (sameQuestionVariants > 1) {
      if (hasScannedOptions) {
        mappingNote = `${shuffleInfo.mapping_note} · Khớp bộ đáp án ${Math.round(optOverlap)}% (1/${sameQuestionVariants} biến thể)`;
      } else {
        mappingNote = `⚠ Có ${sameQuestionVariants} câu cùng đề bài — đưa thêm A/B/C/D vào khung để chọn chuẩn 100%!`;
      }
    }

    return {
      compositeRank,
      optOverlap,
      formatted: {
        id: item.id,
        dataset_id: item.dataset_id,
        dataset_name: item.dataset_name || '',
        sheet_name: item.sheet_name || '',
        score: Math.round(qScore * 100) / 100,
        option_set_score: optOverlap,
        question_full: item.question_text,
        question_short: shortenHead(qFull, 66),
        answer_full: aFull,
        answer_short: shortenHead(aFull, 68),
        original_label: shuffleInfo.original_label,
        pc_option_letter: shuffleInfo.pc_option_letter,
        pc_option_text: shuffleInfo.pc_option_text,
        option_match_score: shuffleInfo.option_match_score,
        is_shuffled: shuffleInfo.is_shuffled,
        mapping_note: mappingNote,
        options: item.options || {},
        explanation: item.explanation || '',
      },
    };
  });

  rankedPool.sort((a, b) => b.compositeRank - a.compositeRank);
  const candidates = rankedPool.slice(0, topK).map((x) => x.formatted);

  return {
    matched: isMatched,
    min_score: Number(minScore),
    best_score: Math.round(bestQScore * 100) / 100,
    same_question_variants: sameQuestionVariants,
    scanned_question: scannedQuestion || '',
    scanned_question_short: shortenHead(scannedClean, 68),
    scanned_options: scannedOptions || {},
    result: isMatched ? candidates[0] : null,
    candidates,
    message: isMatched
      ? `Đã tìm thấy đáp án khớp ${Math.round(bestQScore * 10) / 10}%`
      : `Không có câu nào khớp ≥ ${Math.round(minScore)}% (cao nhất: ${Math.round(bestQScore * 10) / 10}%)`,
  };
}
