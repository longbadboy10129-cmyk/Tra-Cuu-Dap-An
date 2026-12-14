/**
 * Lưu trữ cục bộ bền vững trên bộ nhớ iPhone/Android bằng IndexedDB.
 * Hỗ trợ đọc/lưu nhiều bộ đề và tự động lọc & gộp câu trùng nhau cả câu hỏi lẫn đáp án giữa các file.
 */

import { cleanOptionPrefix, normalizeText } from './matcher.js';

const DB_NAME = 'pc_answer_scanner_standalone_v1';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('datasets')) {
        db.createObjectStore('datasets', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('questions')) {
        const qs = db.createObjectStore('questions', { keyPath: 'id', autoIncrement: true });
        qs.createIndex('dataset_id', 'dataset_id', { unique: false });
      }
      if (!db.objectStoreNames.contains('history')) {
        db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Không thể mở IndexedDB trên thiết bị'));
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction bị hủy'));
  });
}

export function buildDedupKey(questionText, answerText, normalizedQuestion = '') {
  const qNorm = normalizedQuestion || normalizeText(questionText || '');
  const aNorm = normalizeText(cleanOptionPrefix(answerText || ''), false);
  return `${qNorm}|||${aNorm}`;
}

/**
 * Gộp thông tin bổ sung (options A/B/C/D, original_label, explanation) từ bản trùng vào bản chính.
 * Trả về true nếu bản chính có cập nhật thêm thông tin mới.
 */
function mergeQuestionMetadata(target, incoming) {
  let changed = false;
  const targetOpts = target.options || {};
  const incomingOpts = incoming.options || {};
  if (Object.keys(incomingOpts).length > Object.keys(targetOpts).length) {
    target.options = { ...targetOpts, ...incomingOpts };
    changed = true;
  }
  if (!target.original_label && incoming.original_label) {
    target.original_label = incoming.original_label;
    changed = true;
  }
  if ((!target.explanation || incoming.explanation.length > target.explanation.length) && incoming.explanation) {
    target.explanation = incoming.explanation;
    changed = true;
  }
  return changed;
}

/**
 * Lưu bộ dữ liệu mới và tự động lọc/gộp các câu trùng cả câu hỏi lẫn đáp án:
 * - Gộp trùng giữa các sheet trong cùng file.
 * - Gộp trùng với toàn bộ câu hỏi đã lưu từ các file trước đó trong kho.
 */
export async function createDatasetWithQuestions(name, sourceFilename, questions, options = {}) {
  const deduplicateWithExisting = options.deduplicate !== false;
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  const dsStore = tx.objectStore('datasets');
  const qStore = tx.objectStore('questions');
  const now = new Date().toISOString();

  // 1. Lập chỉ mục toàn bộ câu hỏi đang có trong kho để gộp trùng giữa các file
  const existingMap = new Map();
  if (deduplicateWithExisting) {
    const existingQs = await reqToPromise(qStore.getAll());
    for (const eq of existingQs) {
      const key = buildDedupKey(eq.question_text, eq.answer_text, eq.normalized_question);
      if (!existingMap.has(key)) {
        existingMap.set(key, eq);
      }
    }
  }

  // 2. Gộp trùng trong file mới và đối chiếu với kho hiện có
  const newUniqueMap = new Map();
  let mergedInFile = 0;
  let mergedWithExisting = 0;

  for (const item of questions) {
    const key = buildDedupKey(item.question_text, item.answer_text, item.normalized_question);
    if (!key || key === '|||') continue;

    if (deduplicateWithExisting && existingMap.has(key)) {
      const existingRec = existingMap.get(key);
      if (mergeQuestionMetadata(existingRec, item)) {
        qStore.put(existingRec);
      }
      mergedWithExisting++;
      continue;
    }

    if (newUniqueMap.has(key)) {
      mergeQuestionMetadata(newUniqueMap.get(key), item);
      mergedInFile++;
      continue;
    }

    newUniqueMap.set(key, { ...item });
  }

  const finalNewItems = Array.from(newUniqueMap.values());
  let dsId = null;

  if (finalNewItems.length > 0) {
    dsId = await reqToPromise(
      dsStore.add({
        name: (name || 'Bộ đề mới').trim(),
        source_filename: sourceFilename || '',
        is_active: true,
        question_count: finalNewItems.length,
        created_at: now,
      })
    );

    for (const item of finalNewItems) {
      qStore.add({
        dataset_id: dsId,
        question_text: item.question_text,
        normalized_question: item.normalized_question || normalizeText(item.question_text),
        answer_text: item.answer_text,
        original_label: item.original_label || '',
        options: item.options || {},
        explanation: item.explanation || '',
        sheet_name: item.sheet_name || '',
        created_at: now,
      });
    }
  }

  await txDone(tx);
  return {
    dataset_id: dsId,
    imported_count: finalNewItems.length,
    merged_in_file: mergedInFile,
    merged_with_existing: mergedWithExisting,
    total_merged: mergedInFile + mergedWithExisting,
  };
}

/**
 * Quét toàn bộ kho dữ liệu hiện có trên máy và gộp sạch mọi câu trùng cả câu hỏi lẫn đáp án.
 */
export async function deduplicateAllStoredQuestions() {
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  const dsStore = tx.objectStore('datasets');
  const qStore = tx.objectStore('questions');

  const allDatasets = await reqToPromise(dsStore.getAll());
  const allQuestions = await reqToPromise(qStore.getAll());

  const keptMap = new Map();
  let removedCount = 0;

  for (const q of allQuestions) {
    const key = buildDedupKey(q.question_text, q.answer_text, q.normalized_question);
    if (keptMap.has(key)) {
      const primary = keptMap.get(key);
      if (mergeQuestionMetadata(primary, q)) {
        qStore.put(primary);
      }
      qStore.delete(q.id);
      removedCount++;
    } else {
      keptMap.set(key, q);
    }
  }

  // Cập nhật lại số câu còn lại của từng bộ dữ liệu (xóa bộ dữ liệu rỗng nếu tất cả câu đã bị gộp)
  const countByDs = new Map();
  for (const q of keptMap.values()) {
    countByDs.set(q.dataset_id, (countByDs.get(q.dataset_id) || 0) + 1);
  }

  let removedEmptyDatasets = 0;
  for (const ds of allDatasets) {
    const cnt = countByDs.get(ds.id) || 0;
    if (cnt === 0) {
      dsStore.delete(ds.id);
      removedEmptyDatasets++;
    } else if (ds.question_count !== cnt) {
      ds.question_count = cnt;
      dsStore.put(ds);
    }
  }

  await txDone(tx);
  return {
    removed_duplicates: removedCount,
    remaining_questions: keptMap.size,
    removed_empty_datasets: removedEmptyDatasets,
  };
}

export async function listDatasets() {
  const db = await openDB();
  const tx = db.transaction(['datasets'], 'readonly');
  const all = await reqToPromise(tx.objectStore('datasets').getAll());
  return all.sort((a, b) => b.id - a.id);
}

export async function setDatasetActive(datasetId, isActive) {
  const db = await openDB();
  const tx = db.transaction(['datasets'], 'readwrite');
  const store = tx.objectStore('datasets');
  const ds = await reqToPromise(store.get(Number(datasetId)));
  if (!ds) return false;
  ds.is_active = Boolean(isActive);
  store.put(ds);
  await txDone(tx);
  return true;
}

export async function deleteDataset(datasetId) {
  const idNum = Number(datasetId);
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  tx.objectStore('datasets').delete(idNum);

  const qIdx = tx.objectStore('questions').index('dataset_id');
  const keys = await reqToPromise(qIdx.getAllKeys(IDBKeyRange.only(idNum)));
  const qStore = tx.objectStore('questions');
  for (const k of keys) {
    qStore.delete(k);
  }
  await txDone(tx);
  return true;
}

export async function getActiveQuestions() {
  const datasets = await listDatasets();
  const activeMap = new Map();
  for (const d of datasets) {
    if (d.is_active) activeMap.set(d.id, d.name);
  }
  if (activeMap.size === 0) return [];

  const db = await openDB();
  const tx = db.transaction(['questions'], 'readonly');
  const allQs = await reqToPromise(tx.objectStore('questions').getAll());
  const result = [];
  for (const q of allQs) {
    if (activeMap.has(q.dataset_id)) {
      result.push({ ...q, dataset_name: activeMap.get(q.dataset_id) });
    }
  }
  return result;
}

export async function searchQuestions(query, limit = 40) {
  const all = await getActiveQuestions();
  const q = (query || '').trim().toLowerCase();
  if (!q) return all.slice(0, limit);
  return all
    .filter(
      (it) =>
        (it.question_text || '').toLowerCase().includes(q) ||
        (it.answer_text || '').toLowerCase().includes(q)
    )
    .slice(0, limit);
}

export async function recordScanHistory(entry) {
  const db = await openDB();
  const tx = db.transaction(['history'], 'readwrite');
  const store = tx.objectStore('history');
  store.add({
    source_type: entry.source_type || 'camera',
    ocr_engine: entry.ocr_engine || 'AI Vision',
    scanned_question: entry.scanned_question || '',
    matched_question_short: entry.matched_question_short || '',
    matched_answer_short: entry.matched_answer_short || '',
    pc_option_letter: entry.pc_option_letter || '',
    is_shuffled: Boolean(entry.is_shuffled),
    score: Number(entry.score || 0),
    matched: Boolean(entry.matched),
    created_at: new Date().toISOString(),
  });
  await txDone(tx);
}

export async function listScanHistory(limit = 20) {
  const db = await openDB();
  const tx = db.transaction(['history'], 'readonly');
  const all = await reqToPromise(tx.objectStore('history').getAll());
  return all.sort((a, b) => b.id - a.id).slice(0, limit);
}

export async function clearScanHistory() {
  const db = await openDB();
  const tx = db.transaction(['history'], 'readwrite');
  tx.objectStore('history').clear();
  await txDone(tx);
}
