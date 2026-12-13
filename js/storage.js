/**
 * Lưu trữ cục bộ bền vững trên bộ nhớ iPhone/Android bằng IndexedDB.
 * Hoạt động độc lập 100% không cần máy chủ backend.
 */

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

export async function createDatasetWithQuestions(name, sourceFilename, questions) {
  const db = await openDB();
  const tx = db.transaction(['datasets', 'questions'], 'readwrite');
  const dsStore = tx.objectStore('datasets');
  const qStore = tx.objectStore('questions');
  const now = new Date().toISOString();

  const dsId = await reqToPromise(
    dsStore.add({
      name: (name || 'Bộ đề mới').trim(),
      source_filename: sourceFilename || '',
      is_active: true,
      question_count: questions.length,
      created_at: now,
    })
  );

  for (const item of questions) {
    qStore.add({
      dataset_id: dsId,
      question_text: item.question_text,
      normalized_question: item.normalized_question,
      answer_text: item.answer_text,
      original_label: item.original_label || '',
      options: item.options || {},
      explanation: item.explanation || '',
      created_at: now,
    });
  }

  await txDone(tx);
  return { dataset_id: dsId, imported_count: questions.length };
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
