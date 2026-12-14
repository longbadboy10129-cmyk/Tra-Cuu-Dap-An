/**
 * Lưu trữ cục bộ bền vững trên bộ nhớ iPhone/Android bằng IndexedDB.
 * Hỗ trợ gộp trùng thông minh:
 * - Gộp các câu trùng cả câu hỏi lẫn đáp án (đồng thời gộp bản thiếu phương án nhiễu vào bản đầy đủ 4 phương án A/B/C/D).
 * - KHÔNG gộp nhầm các câu có cùng câu hỏi và cùng đáp án dạng "Cả 2 ý đúng" / "Tất cả các ý đều đúng"
 *   nhưng nội dung các phương án A/B/C khác nhau!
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

function getNormalizedOptionSet(options) {
  const set = new Set();
  if (!options || typeof options !== 'object') return set;
  for (const val of Object.values(options)) {
    const norm = normalizeText(cleanOptionPrefix(String(val || '')), false);
    if (norm) set.add(norm);
  }
  return set;
}

function isOptionSetCompatibleForMerge(optsA, optsB) {
  const setA = getNormalizedOptionSet(optsA);
  const setB = getNormalizedOptionSet(optsB);
  // Nếu 1 trong 2 bên thiếu phương án nhiễu (<= 1 phương án, ví dụ sheet thành phần chỉ ghi đáp án đúng)
  // thì cho phép gộp vào bản đầy đủ 4 phương án A/B/C/D.
  if (setA.size <= 1 || setB.size <= 1) {
    return true;
  }

  // Cả 2 bên đều có >= 2 phương án: kiểm tra mức trùng lặp của tập phương án
  // (ngăn gộp nhầm 2 biến thể cùng câu hỏi & cùng đáp án "Cả 2 ý đúng" nhưng khác nội dung A/B/C)
  let overlap = 0;
  for (const v of setA) {
    if (setB.has(v)) overlap++;
  }
  const minSize = Math.min(setA.size, setB.size);
  return overlap / minSize >= 0.75;
}

export function buildBaseDedupKey(questionText, answerText, normalizedQuestion = '') {
  const qNorm = normalizedQuestion || normalizeText(questionText || '');
  const aNorm = normalizeText(cleanOptionPrefix(answerText || ''), false);
  return `${qNorm}|||${aNorm}`;
}

function mergeQuestionMetadata(target, incoming) {
  let changed = false;
  const targetOpts = target.options || {};
  const incomingOpts = incoming.options || {};
  const targetOptCount = Object.keys(targetOpts).length;
  const incomingOptCount = Object.keys(incomingOpts).length;

  if (incomingOptCount > targetOptCount) {
    // Nếu bản cũ chỉ có <= 1 phương án (thiếu đáp án nhiễu), thay bằng bộ phương án đầy đủ và đồng bộ lại nhãn gốc
    if (targetOptCount <= 1) {
      target.options = { ...incomingOpts };
      if (incoming.original_label && target.original_label !== incoming.original_label) {
        target.original_label = incoming.original_label;
      }
    } else {
      target.options = { ...targetOpts, ...incomingOpts };
    }
    changed = true;
  }
  if (!target.original_label && incoming.original_label) {
    target.original_label = incoming.original_label;
    changed = true;
  }
  if (incoming.explanation && (!target.explanation || incoming.explanation.length > target.explanation.length)) {
    target.explanation = incoming.explanation;
    changed = true;
  }
  if (!target.sheet_name && incoming.sheet_name) {
    target.sheet_name = incoming.sheet_name;
    changed = true;
  }
  return changed;
}

function findMatchingBucketRecord(bucketsMap, item) {
  const baseKey = buildBaseDedupKey(item.question_text, item.answer_text, item.normalized_question);
  const bucket = bucketsMap.get(baseKey);
  if (!bucket) return null;
  for (const rec of bucket) {
    if (isOptionSetCompatibleForMerge(rec.options, item.options)) {
      return rec;
    }
  }
  return null;
}

function addToBucket(bucketsMap, rec) {
  const baseKey = buildBaseDedupKey(rec.question_text, rec.answer_text, rec.normalized_question);
  if (!bucketsMap.has(baseKey)) bucketsMap.set(baseKey, []);
  bucketsMap.get(baseKey).push(rec);
}

/**
 * Lưu bộ dữ liệu mới và tự động lọc/gộp các câu trùng cả câu hỏi lẫn đáp án (và tương thích bộ phương án).
 */
export async function createDatasetWithQuestions(name, sourceFilename, questions, options = {}) {
  const deduplicateWithExisting = options.deduplicate !== false;
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  const dsStore = tx.objectStore('datasets');
  const qStore = tx.objectStore('questions');
  const now = new Date().toISOString();

  const existingBuckets = new Map();
  if (deduplicateWithExisting) {
    const existingQs = await reqToPromise(qStore.getAll());
    for (const eq of existingQs) {
      addToBucket(existingBuckets, eq);
    }
  }

  const newBuckets = new Map();
  const finalNewItems = [];
  let mergedInFile = 0;
  let mergedWithExisting = 0;

  for (const item of questions) {
    const baseKey = buildBaseDedupKey(item.question_text, item.answer_text, item.normalized_question);
    if (!baseKey || baseKey === '|||') continue;

    if (deduplicateWithExisting) {
      const existingRec = findMatchingBucketRecord(existingBuckets, item);
      if (existingRec) {
        if (mergeQuestionMetadata(existingRec, item)) {
          qStore.put(existingRec);
        }
        mergedWithExisting++;
        continue;
      }
    }

    const dupInFile = findMatchingBucketRecord(newBuckets, item);
    if (dupInFile) {
      mergeQuestionMetadata(dupInFile, item);
      mergedInFile++;
      continue;
    }

    const clone = { ...item };
    addToBucket(newBuckets, clone);
    finalNewItems.push(clone);
  }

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

export async function deduplicateAllStoredQuestions() {
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  const dsStore = tx.objectStore('datasets');
  const qStore = tx.objectStore('questions');

  const allDatasets = await reqToPromise(dsStore.getAll());
  const allQuestions = await reqToPromise(qStore.getAll());

  const keptBuckets = new Map();
  const keptList = [];
  let removedCount = 0;

  for (const q of allQuestions) {
    const existing = findMatchingBucketRecord(keptBuckets, q);
    if (existing) {
      if (mergeQuestionMetadata(existing, q)) {
        qStore.put(existing);
      }
      qStore.delete(q.id);
      removedCount++;
    } else {
      addToBucket(keptBuckets, q);
      keptList.push(q);
    }
  }

  const countByDs = new Map();
  for (const q of keptList) {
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
    remaining_questions: keptList.length,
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
