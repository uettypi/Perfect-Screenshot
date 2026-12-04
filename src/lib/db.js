/**
 * 结果存储（IndexedDB）。offscreen 文档负责写，预览页负责读。
 */
const DB_NAME = 'perfect-screenshot';
const DB_VER = 1;
const STORE = 'shots';
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id' });
        os.createIndex('ts', 'ts', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  }).catch(err => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

// 写请求成功后事务仍可能因配额或磁盘错误回滚。只在事务提交后报告成功。
async function transaction(mode, operation) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    tx.onabort = () => reject(tx.error || new Error('截图库事务已中止'));
    try {
      const req = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
    } catch (err) {
      tx.abort();
      reject(err);
    }
  });
}

export async function putShot(rec) {
  await transaction('readwrite', store => store.put(rec));
  return rec;
}

export function getShot(id) {
  return transaction('readonly', store => store.get(id));
}

export async function listShots() {
  const all = await transaction('readonly', store => store.getAll());
  return all.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

export async function listShotSummaries() {
  const shots = [];
  await transaction('readonly', store => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const { blob, ...summary } = cursor.value;
      shots.push(summary);
      cursor.continue();
    };
  });
  return shots.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

export function deleteShot(id) {
  return transaction('readwrite', store => store.delete(id));
}

export function deleteShots(ids) {
  return transaction('readwrite', store => {
    for (const id of ids) store.delete(id);
  });
}

export async function latestShot() {
  const cursor = await transaction('readonly', store => store.index('ts').openCursor(null, 'prev'));
  return cursor?.value ?? null;
}
