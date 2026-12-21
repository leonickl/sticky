import type { Note } from "./types";

export interface LocalNoteRecord {
  id: string;
  userId: string;
  note: Note;
  dirty: boolean;
  lastSyncedModifiedAt: string | null;
  lastSyncedContent: string | null;
}

const DB_NAME = "sticky-notes-offline";
const DB_VERSION = 1;
const STORE = "notes";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("userId", "userId", { unique: false });
        store.createIndex("userId_dirty", ["userId", "dirty"], { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getAllLocalNotes(userId: string): Promise<LocalNoteRecord[]> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readonly");
  const idx = tx.objectStore(STORE).index("userId");
  const rows = await reqToPromise(idx.getAll(userId)) as LocalNoteRecord[];
  await txDone(tx);
  db.close();
  return rows;
}

export async function putLocalNote(record: LocalNoteRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).put(record);
  await txDone(tx);
  db.close();
}

export async function putLocalNotes(records: LocalNoteRecord[]): Promise<void> {
  if (!records.length) return;
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  for (const r of records) store.put(r);
  await txDone(tx);
  db.close();
}

export async function getLocalNote(id: string): Promise<LocalNoteRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readonly");
  const row = await reqToPromise(tx.objectStore(STORE).get(id)) as LocalNoteRecord | undefined;
  await txDone(tx);
  db.close();
  return row;
}

export async function deleteLocalNote(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).delete(id);
  await txDone(tx);
  db.close();
}

export function makeConflictContent(local: string, remote: string): string {
  return [
    "<<<<<<< local (web)",
    local,
    "=======",
    remote,
    ">>>>>>> remote (supabase)",
    "",
  ].join("\n");
}

export function hasConflictMarkers(content: string): boolean {
  return content.includes("<<<<<<< local") && content.includes(">>>>>>> remote");
}
