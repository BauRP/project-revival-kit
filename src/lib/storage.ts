// IndexedDB wrapper for Trivo Chat local-only storage

const DB_NAME = "trivo-chat";
const DB_VERSION = 2;

/**
 * v1 stored contacts with an inline keyPath; v2 needs an out-of-line key.
 * Previously the upgrader deleted the whole v1 contacts store, destroying
 * every contact during the first APK update. Preserve keys and values within
 * the SAME versionchange transaction. Any failed cursor/write aborts upgrade.
 */
export function upgradeLegacyContactsStore(
  db: IDBDatabase, transaction: IDBTransaction, oldVersion: number,
): void {
  if (oldVersion >= 2) return;
  if (!db.objectStoreNames.contains("contacts")) {
    db.createObjectStore("contacts");
    return;
  }
  const original = transaction.objectStore("contacts");
  if (original.keyPath === null) return; // Already compatible. Never delete.
  const existing: { key: IDBValidKey; value: unknown }[] = [];
  const cursorRequest = original.openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor) {
      existing.push({ key: cursor.primaryKey, value: cursor.value });
      cursor.continue();
      return;
    }
    // The cursor is exhausted; all original records were read successfully.
    // The upgrade transaction is still active in this request callback.
    db.deleteObjectStore("contacts");
    const upgraded = db.createObjectStore("contacts");
    for (const row of existing) upgraded.add(row.value, row.key);
  };
  // An IDBRequest error aborts the upgrade transaction by default. Do not
  // swallow it or try to recreate an empty contacts store on corruption.
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const oldVersion = event.oldVersion;

      if (oldVersion < 1) {
        if (!db.objectStoreNames.contains("identity")) db.createObjectStore("identity");
        if (!db.objectStoreNames.contains("messages"))
          db.createObjectStore("messages", { keyPath: "id" });
        if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings");
      }

      // v2: switch contacts to explicit keys WITHOUT erasing old contacts.
      upgradeLegacyContactsStore(db, req.transaction!, oldVersion);
    };
    req.onsuccess = () => {
      // After an onblocked rejection, IndexedDB can still open the DB when
      // another tab finally closes. That now-orphaned connection MUST be
      // closed rather than leaking a permanent blocker of future upgrades.
      if (blocked) {
        req.result.close();
        return;
      }
      const database = req.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    req.onerror = () => reject(req.error || new Error("Cannot open local database"));
    req.onblocked = () => {
      blocked = true;
      reject(new Error("Local database is blocked by another open tab"));
    };
  });
}

/** Critical identity operations must never convert a storage failure to a missing key. */
export async function dbGetStrict<T>(store: string, key: string): Promise<T | undefined> {
  const db = await openDB();
  return new Promise<T | undefined>((resolve, reject) => {
    let result: T | undefined;
    try {
      const transaction = db.transaction(store, "readonly");
      const request = transaction.objectStore(store).get(key);
      request.onsuccess = () => { result = request.result as T | undefined; };
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onerror = () => { db.close(); reject(transaction.error || new Error("Identity read failed")); };
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Identity read aborted")); };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

export async function dbPutStrict(store: string, key: string, value: unknown): Promise<void> {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    try {
      const transaction = db.transaction(store, "readwrite");
      const target = transaction.objectStore(store);
      if (target.keyPath) target.put(value);
      else target.put(value, key);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(transaction.error || new Error("Identity write failed")); };
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Identity write aborted")); };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/**
 * Non-critical UI callers historically treated quota/abort errors as a
 * successful save or a missing key. This is unsafe for identity migration,
 * private notes and contacts: all callers now observe transaction failure.
 * The strict operations close each IDB connection on commit or abort.
 */
export async function dbGet<T>(store: string, key: string): Promise<T | undefined> {
  return dbGetStrict<T>(store, key);
}

export async function dbPut(store: string, key: string, value: unknown): Promise<void> {
  return dbPutStrict(store, key, value);
}

/**
 * Reserve a protected setting exactly once. Never allow concurrent startup
 * instances to replace a previous Keystore-wrapped data encryption key.
 * ConstraintError is propagated; the caller must re-read the winning key.
 */
export async function dbAddStrict(store: string, key: string, value: unknown): Promise<void> {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    try {
      const transaction = db.transaction(store, "readwrite");
      const target = transaction.objectStore(store);
      if (target.keyPath) target.add(value);
      else target.add(value, key);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error || new Error("Atomic storage insert failed"));
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("Atomic storage insert aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Count without copying sensitive records into JS memory on identity recovery. */
export async function dbCountStrict(store: string): Promise<number> {
  const db = await openDB();
  return new Promise<number>((resolve, reject) => {
    let result = 0;
    try {
      const transaction = db.transaction(store, "readonly");
      const request = transaction.objectStore(store).count();
      request.onsuccess = () => { result = request.result; };
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onerror = () => { db.close(); reject(transaction.error || new Error("Count failed")); };
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Count aborted")); };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Scan legacy records in a cursor, not a giant getAll() array. This
 * preserves lost-key protection for large contact lists without freezing
 * the WebView by cloning the whole database on startup.
 */
export async function dbSomeStrict<T>(
  store: string, predicate: (value: T) => boolean,
): Promise<boolean> {
  const db = await openDB();
  return new Promise<boolean>((resolve, reject) => {
    let found = false;
    let failure: unknown;
    try {
      const tx = db.transaction(store, "readonly");
      const req = tx.objectStore(store).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        try {
          if (predicate(cursor.value as T)) found = true;
          else cursor.continue();
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      req.onerror = () => { failure = req.error; };
      tx.oncomplete = () => { db.close(); resolve(found); };
      tx.onerror = () => {
        db.close();
        reject(failure ?? tx.error ?? new Error("Protected storage scan failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(failure ?? tx.error ?? new Error("Protected storage scan aborted"));
      };
    } catch (error) { db.close(); reject(error); }
  });
}

/** Key-only, bounded legacy settings migration scan.
 * Pages are read in separate short IDB transactions so a large install does
 * not monopolize Android WebView memory or block user edits.
 */
export async function dbListKeysByPrefixStrict(
  store: string, prefix: string, after?: string, limit = 32,
): Promise<string[]> {
  if (typeof prefix !== "string" || !prefix ||
      prefix.length > 128 || /[\u0000-\u001f\u007f]/.test(prefix) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 128 ||
      (after !== undefined && (typeof after !== "string" || !after.startsWith(prefix))))
    throw new Error("Invalid protected settings migration scan");
  const db = await openDB();
  return new Promise<string[]>((resolve, reject) => {
    const keys: string[] = [];
    try {
      const tx = db.transaction(store, "readonly");
      const lower = after === undefined ? prefix : after;
      const range = IDBKeyRange.bound(lower, prefix + "\uffff", after !== undefined);
      const req = tx.objectStore(store).openKeyCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (typeof cursor.primaryKey !== "string" || !cursor.primaryKey.startsWith(prefix)) {
          tx.abort();
          return;
        }
        keys.push(cursor.primaryKey);
        if (keys.length < limit) cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(keys); };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error("Protected settings key scan failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? new Error("Protected settings key scan aborted"));
      };
    } catch (error) { db.close(); reject(error); }
  });
}

/** Detect protected settings by key without cloning their values into memory.
 * A lost Keystore wrapper must never bootstrap a replacement while even one
 * previously encrypted chat setting survives in the legacy settings DB.
 */
export async function dbHasKeyPrefixStrict(store: string, prefix: string): Promise<boolean> {
  if (!prefix || prefix.length > 128 || /[\u0000-\u001f\u007f]/.test(prefix))
    throw new Error("Invalid protected settings prefix");
  const db = await openDB();
  return new Promise<boolean>((resolve, reject) => {
    let found = false;
    try {
      const tx = db.transaction(store, "readonly");
      const req = tx.objectStore(store).getKey(
        IDBKeyRange.bound(prefix, prefix + "\uffff"),
      );
      req.onsuccess = () => { found = req.result !== undefined; };
      tx.oncomplete = () => { db.close(); resolve(found); };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error("Protected settings inventory failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? new Error("Protected settings inventory aborted"));
      };
    } catch (error) { db.close(); reject(error); }
  });
}

/** Remove legacy plaintext after verifying its Dexie migration committed.
 * A failed transaction must never be treated as successful erasure. */
export async function dbClearStrict(store: string): Promise<void> {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    try {
      const transaction = db.transaction(store, "readwrite");
      transaction.objectStore(store).clear();
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(transaction.error || new Error("Legacy erasure failed")); };
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Legacy erasure aborted")); };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Use for migrations: storage failures must never turn into an empty result. */
export async function dbGetAllStrict<T>(store: string): Promise<T[]> {
  const db = await openDB();
  return new Promise<T[]>((resolve, reject) => {
    let result: T[] = [];
    try {
      const transaction = db.transaction(store, "readonly");
      const request = transaction.objectStore(store).getAll();
      request.onsuccess = () => { result = request.result as T[]; };
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onerror = () => { db.close(); reject(transaction.error || new Error("Migration read failed")); };
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Migration read aborted")); };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Read legacy IndexedDB in bounded keyset pages. Each readonly transaction
 * commits before the caller awaits another database; unlike getAll(), this
 * never clones an entire old private chat into the WebView's JS heap.
 */
export async function dbReadBatchStrict<T>(
  store: string, afterKey?: IDBValidKey, limit = 128,
): Promise<Array<{ key: IDBValidKey; value: T }>> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new Error("Invalid migration batch size");
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const rows: Array<{ key: IDBValidKey; value: T }> = [];
    try {
      const txn = db.transaction(store, "readonly");
      const target = txn.objectStore(store);
      const range = afterKey === undefined
        ? undefined : IDBKeyRange.lowerBound(afterKey, true);
      const req = target.openCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        rows.push({ key: cursor.primaryKey, value: cursor.value as T });
        if (rows.length < limit) cursor.continue();
      };
      txn.oncomplete = () => { db.close(); resolve(rows); };
      txn.onerror = () => {
        db.close();
        reject(txn.error ?? new Error("Migration batch read failed"));
      };
      txn.onabort = () => {
        db.close();
        reject(txn.error ?? new Error("Migration batch read aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

export async function dbGetAll<T>(store: string): Promise<T[]> {
  return dbGetAllStrict<T>(store);
}

/** A deleted key is gone only after IDBTransaction.oncomplete, not at request success. */
export async function dbDelete(store: string, key: string): Promise<void> {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB deletion failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB deletion aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}


/**
 * Atomic read/modify/write for independent settings fields. Two rapid UI
 * patches must not both read the same old state and overwrite each other.
 * The updater is intentionally synchronous so no external async work can
 * let IndexedDB auto-commit between the read and the write.
 */
/** Read-only authority checked inside the same settings write transaction.
 * The synchronous check must throw on a revoked or malformed snapshot. */
export interface SettingsWriteGuard {
  key:string;
  check:(actual:unknown)=>void;
}
function assertSettingsGuard(store:string,keys:readonly string[],guard:SettingsWriteGuard):void{
  if(store!=="settings"||typeof guard.key!=="string"||!guard.key||
      keys.includes(guard.key)||typeof guard.check!=="function")
    throw new Error("Invalid settings write guard");
}

export async function dbUpdateStrict<T>(
  store: string, key: string, update: (current: T | undefined) => T,
  guard?: SettingsWriteGuard,
): Promise<T> {
  if(guard)assertSettingsGuard(store,[key],guard);
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    let result: T | undefined;
    let updateFailure: unknown;
    try {
      const tx = db.transaction(store, "readwrite");
      const target = tx.objectStore(store);
      const request = target.get(key);
      let authority:unknown;
      let reads=0;
      const apply=()=>{
        if(++reads!==(guard?2:1))return;
        try {
          guard?.check(authority);
          result = update(request.result as T | undefined);
          if (result === undefined) throw new Error("Atomic setting update returned no value");
          if (target.keyPath) target.put(result);
          else target.put(result, key);
        } catch (error) {
          updateFailure = error;
          tx.abort();
        }
      };
      request.onsuccess=apply;
      if(guard){
        const evidence=target.get(guard.key);
        evidence.onsuccess=()=>{authority=evidence.result;apply();};
      }
      tx.oncomplete = () => { db.close(); resolve(result as T); };
      tx.onerror = () => {
        db.close();
        reject(updateFailure ?? tx.error ?? new Error("Atomic setting update failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(updateFailure ?? tx.error ?? new Error("Atomic setting update aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/**
 * Atomically compare and update a settings record. Without this guard two
 * WebViews/tabs can both read the same ciphertext, encrypt different edits
 * and silently overwrite the first committed profile.
 *
 * The comparison and write run in a single IndexedDB readwrite transaction.
 * A mismatch is a conflict; it never becomes a successful save.
 */
export class ConcurrentProtectedWriteError extends Error {
  constructor() {
    super("Protected profile changed in another session");
    this.name = "ConcurrentProtectedWriteError";
  }
}

export async function dbPutIfUnchangedStrict(
  store: string, key: string, expected: unknown, value: unknown,
  guard?:SettingsWriteGuard,
): Promise<void> {
  const expectedJson = JSON.stringify(expected);
  if (expected !== undefined && expectedJson === undefined)
    throw new Error("Invalid expected protected record");
  if(guard)assertSettingsGuard(store,[key],guard);
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    let conflict = false;
    let cause:unknown;
    try {
      const tx = db.transaction(store, "readwrite");
      const target = tx.objectStore(store);
      const req = target.get(key);
      let reads=0,authority:unknown;
      const apply=()=>{
        if(++reads!==(guard?2:1))return;
        try {
        guard?.check(authority);
        if (JSON.stringify(req.result) !== expectedJson) {
          conflict = true;
          return;
        }
        if (target.keyPath) target.put(value);
        else target.put(value, key);
        }catch(error){cause=error;tx.abort();}
      };
      req.onsuccess=apply;
      if(guard){const evidence=target.get(guard.key);evidence.onsuccess=()=>{authority=evidence.result;apply();};}
      tx.oncomplete = () => {
        db.close();
        if (conflict) reject(new ConcurrentProtectedWriteError());
        else resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(cause ?? tx.error ?? new Error("Conditional protected write failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(cause ?? tx.error ?? new Error("Conditional protected write aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Small coherent settings group. Authenticate/prepare outside IDB, then
 * compare every source row before issuing ANY writes in a single transaction. */
async function settingsGroupTransaction(keys: readonly string[],
  change?: {expected:readonly unknown[];next:readonly unknown[];guard?:SettingsWriteGuard}):Promise<unknown[]> {
  if(!keys.length || keys.length>8 || new Set(keys).size!==keys.length ||
      keys.some(key=>typeof key!=="string" || !key || key.length>256))
    throw new Error("Invalid settings group keys");
  const ids=[...keys];
  const guard=change?.guard;
  if(guard)assertSettingsGuard("settings",ids,guard);
  if(change && (change.expected.length!==ids.length || change.next.length!==ids.length ||
      change.next.some(value=>value===undefined)))throw new Error("Invalid settings group update");
  const expected=change?.expected.map(value=>JSON.stringify(value));
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const result:unknown[]=new Array(ids.length);
    let reads=0,conflict=false,cause:unknown;
    try {
      const tx=db.transaction("settings",change?"readwrite":"readonly");
      const store=tx.objectStore("settings");
      tx.oncomplete=()=>{db.close();if(conflict)reject(new ConcurrentProtectedWriteError());else resolve(result);};
      tx.onerror=()=>{db.close();reject(cause??tx.error??new Error("Settings group transaction failed"));};
      tx.onabort=()=>{db.close();reject(cause??tx.error??new Error("Settings group transaction aborted"));};
      let authority:unknown;
      const apply=()=>{
        if(++reads!==ids.length+(guard?1:0)||!change)return;
        try {
          guard?.check(authority);
          if(result.some((value,n)=>JSON.stringify(value)!==expected![n])){conflict=true;return;}
          ids.forEach((key,n)=>store.put(change.next[n],key));
        }catch(error){cause=error;tx.abort();}
      };
      ids.forEach((id,index)=>{
        const request=store.get(id);
        request.onsuccess=()=>{result[index]=request.result;apply();};
      });
      if(guard){const evidence=store.get(guard.key);evidence.onsuccess=()=>{authority=evidence.result;apply();};}
    }catch(error){db.close();reject(error);}
  });
}
export function dbReadSettingsGroup(keys:readonly string[]):Promise<unknown[]> {
  return settingsGroupTransaction(keys);
}
export async function dbCommitSettingsGroup(keys:readonly string[],expected:readonly unknown[],next:readonly unknown[],guard?:SettingsWriteGuard):Promise<void> {
  await settingsGroupTransaction(keys,{expected,next,guard});
}

/** Two records sharing one settings-store transaction. Never read a
 * legacy value from one commit and its encrypted companion from another. */
export interface ProtectedSettingsPair {
  plain: unknown;
  secure: unknown;
}
export function sameProtectedSettingsPair(a: ProtectedSettingsPair, b: ProtectedSettingsPair): boolean {
  return JSON.stringify(a.plain) === JSON.stringify(b.plain) &&
    JSON.stringify(a.secure) === JSON.stringify(b.secure);
}

async function protectedSettingsPairTransaction(
  plainId: string, secureId: string,
  change?: { expected: ProtectedSettingsPair; sealed: unknown; guard?:SettingsWriteGuard },
): Promise<ProtectedSettingsPair> {
  if (!plainId || !secureId || plainId === secureId) throw new Error("Invalid protected settings keys");
  if (change && change.sealed === undefined) throw new Error("Missing protected settings ciphertext");
  const guard=change?.guard;
  if(guard)assertSettingsGuard("settings",[plainId,secureId],guard);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    let result: ProtectedSettingsPair = { plain: undefined, secure: undefined };
    let reads = 0;
    let cause: unknown;
    let conflict = false;
    try {
      const tx = db.transaction("settings", change ? "readwrite" : "readonly");
      const store = tx.objectStore("settings");
      let authority:unknown;
      const readComplete = () => {
        if (++reads !== (guard?3:2) || !change) return;
        try {
          guard?.check(authority);
          if (!sameProtectedSettingsPair(result, change.expected)) { conflict = true; return; }
          // Both writes belong to one transaction: a quota error, deletion
          // error or crash cannot commit only one side of the migration.
          store.put(change.sealed, secureId);
          if (result.plain !== undefined) store.delete(plainId);
          result = { plain: undefined, secure: change.sealed };
        } catch (error) { cause = error; tx.abort(); }
      };
      const plain = store.get(plainId);
      const secure = store.get(secureId);
      plain.onsuccess = () => { result.plain = plain.result; readComplete(); };
      secure.onsuccess = () => { result.secure = secure.result; readComplete(); };
      if(guard){
        const evidence=store.get(guard.key);
        evidence.onsuccess=()=>{authority=evidence.result;readComplete();};
      }
      tx.oncomplete = () => {
        db.close();
        if (conflict) reject(new ConcurrentProtectedWriteError());
        else resolve(result);
      };
      tx.onerror = () => { db.close(); reject(cause ?? tx.error ?? new Error("Protected settings transaction failed")); };
      tx.onabort = () => { db.close(); reject(cause ?? tx.error ?? new Error("Protected settings transaction aborted")); };
    } catch (error) { db.close(); reject(error); }
  });
}
export function dbReadProtectedSettingsPair(plainId: string, secureId: string): Promise<ProtectedSettingsPair> {
  return protectedSettingsPairTransaction(plainId, secureId);
}
export async function dbCommitProtectedSettingsPair(
  plainId: string, secureId: string, expected: ProtectedSettingsPair, sealed: unknown,
  guard?:SettingsWriteGuard,
): Promise<void> {
  await protectedSettingsPairTransaction(plainId, secureId, { expected, sealed, guard });
}

/**
 * Delete a legacy profile only if it still contains the exact value verified
 * by the encrypted-profile migration. Compare and delete inside ONE IDB
 * readwrite transaction so another tab cannot replace it between operations.
 * A changed/missing value is a conflict, never a successful migration.
 */
export async function dbDeleteIfUnchangedStrict(
  store: string, key: string, expected: unknown,
  guard?:SettingsWriteGuard,
): Promise<void> {
  const expectedJson = JSON.stringify(expected);
  if (expectedJson === undefined) throw new Error("Invalid legacy record to erase");
  if(guard)assertSettingsGuard(store,[key],guard);
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    let conflict = false;
    let cause:unknown;
    try {
      const tx = db.transaction(store, "readwrite");
      const target = tx.objectStore(store);
      const request = target.get(key);
      let reads=0,authority:unknown;
      const apply=()=>{
        if(++reads!==(guard?2:1))return;
        try {
        guard?.check(authority);
        if (JSON.stringify(request.result) !== expectedJson) {
          conflict = true;
          return;
        }
        target.delete(key);
        }catch(error){cause=error;tx.abort();}
      };
      request.onsuccess=apply;
      if(guard){const evidence=target.get(guard.key);evidence.onsuccess=()=>{authority=evidence.result;apply();};}
      tx.oncomplete = () => {
        db.close();
        if (conflict) reject(new Error("Legacy profile changed during encrypted migration"));
        else resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(cause ?? tx.error ?? new Error("Conditional legacy deletion failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(cause ?? tx.error ?? new Error("Conditional legacy deletion aborted"));
      };
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}

/** Delete each database after closing active Dexie connections. */
function deleteIndexedDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error(`Cannot delete ${name}`));
    req.onblocked = () => reject(new Error(`Database ${name} is still open`));
  });
}

export async function nukeAllData(): Promise<void> {
  // Never claim success when the database is locked or deletion failed.
  const [{ dxdb, stopLocalMaintenanceForWipe }, { closeScheduledOutbox }] =
    await Promise.all([import("./dexie-db"), import("./outbox")]);
  const { stopOrganizationForWipe } = await import("./protected-organization");
  const { cancelOfflineSpeechForWipe } = await import("./offline-speech");
  cancelOfflineSpeechForWipe();
  await stopOrganizationForWipe();
  const { stopLegacyReactionMigrationForWipe } = await import("./legacy-reaction-migration");
  await stopLegacyReactionMigrationForWipe();
  await stopLocalMaintenanceForWipe();
  await closeScheduledOutbox();
  const { stopLocalDataKeyForWipe } = await import("./protected-record-inventory");
  await stopLocalDataKeyForWipe();
  dxdb.close();
  await dxdb.delete();
  await deleteIndexedDb(DB_NAME);
  await deleteIndexedDb("trivo-outbox");
  localStorage.clear();
  sessionStorage.clear();
}
