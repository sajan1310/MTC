'use strict';
// offline-cache.js -- a small generic IndexedDB read-through cache, plus
// (Phase 6 Round 3) an outbox store for queueing mutations made offline.
//
// Phase 6 Round 1 scope: cache the LAST SUCCESSFUL response of a chosen
// handful of read RPCs, keyed by method name, so a screen can fall back
// to "last known good" data when a network call fails outright. This is
// deliberately NOT a true delta-sync/changes-since system (see mobile.js's
// MApp.Api.callCached header comment for why) -- just a plain read-through
// cache. Framework-agnostic so a later round can reuse it for desktop too.
//
// Phase 6 Round 3 adds a second object store, `outbox`, for exactly the
// same reason: plain IndexedDB CRUD with no MApp/Api dependency, so the
// actual replay orchestration (which needs Api.mutateWithId and
// MApp.Toast) stays in mobile.js while the persistence primitives stay
// here, reusable by desktop later.
//
// Every method is best-effort: IndexedDB being unavailable (private
// browsing in some browsers, very old browsers with no indexedDB at all)
// must never break the app -- it just means no offline fallback, same as
// if nothing had ever been cached.

const OfflineCache = (() => {
  const DB_NAME = 'erp-offline-cache';
  const DB_VERSION = 2;
  const STORE_NAME = 'rpcResponses';
  const OUTBOX_STORE_NAME = 'outbox';

  let dbPromise = null;

  // ── Whose it is ──────────────────────────────────────────────────────
  // One phone serves several people, and what it keeps outlives a sign-out.
  // The lists were read under one person's rights: the next one, who may see
  // no prices, had them on the phone all the same. An entry waiting to sync
  // went out in the name of whoever signed in next.
  let user = null;   // { id, name } once the page has said who is signed in
  let ready = Promise.resolve();
  const OWNER_KEY = '#owner';

  // `person` is window.MOBILE_CURRENT_USER. The lists go when they were kept
  // for anyone else, or for the same person under other rights.
  function signedIn(person) {
    user = { id: String(person.id), name: person.name || person.email || '' };
    const owner = JSON.stringify({ ...person, appVersion: undefined });
    ready = Promise.all([
      change(STORE_NAME, store => {
        const req = store.get(OWNER_KEY);
        req.onsuccess = () => {
          if (req.result?.owner === owner) return;
          store.clear();
          store.put({ method: OWNER_KEY, owner });
        };
      }),
      // Entries from before they carried a name.
      change(OUTBOX_STORE_NAME, store => {
        const req = store.getAll();
        req.onsuccess = () => req.result.filter(row => !row.userId)
          .forEach(row => store.put({ ...row, userId: user.id, userName: user.name }));
      })
    ]);
    return ready;
  }

  // At sign-out. The entries still waiting stay: they are the only copy, and
  // go out when their owner is signed in again.
  function clearLists() {
    return change(STORE_NAME, store => store.clear());
  }

  // Runs `work(store)` in a transaction of its own, and says whether it was
  // stored. A lack of room shows only when the transaction ends, long after
  // put() or add() returned.
  async function change(storeName, work) {
    const db = await open();
    if (!db) return false;

    return new Promise(resolve => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve(true);
        tx.onabort = tx.onerror = () => resolve(false);
        work(tx.objectStore(storeName));
      } catch {
        resolve(false); // best effort, or the caller says it wasn't kept
      }
    });
  }

  function open() {
    if (dbPromise) return dbPromise;

    if (typeof indexedDB === 'undefined') {
      // No IndexedDB support at all -- resolve to null so every get/put
      // call below can silently no-op instead of throwing.
      dbPromise = Promise.resolve(null);
      return dbPromise;
    }

    dbPromise = new Promise(resolve => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        resolve(null);
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'method' });
        }
        if (!db.objectStoreNames.contains(OUTBOX_STORE_NAME)) {
          db.createObjectStore(OUTBOX_STORE_NAME, { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });

    return dbPromise;
  }

  // Keyed by method name only -- both of this round's cached calls
  // (getMobileDashboard, getStockData) take no arguments. A parameterized
  // call added to the cache list later would need a compound key (e.g.
  // `${method}|${JSON.stringify(args)}`) -- not needed yet.
  async function get(method) {
    await ready;
    const db = await open();
    if (!db) return null;

    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(method);
        req.onsuccess = () => {
          const row = req.result;
          if (!row) { resolve(null); return; }
          // `json` since 2026-11 (see put()); `response` in rows written before.
          let response = row.response;
          if (typeof row.json === 'string') {
            try { response = JSON.parse(row.json); } catch { resolve(null); return; }
          }
          resolve({ response, cachedAt: row.cachedAt });
        };
        req.onerror = () => resolve(null);
      } catch (err) {
        resolve(null);
      }
    });
  }

  // Stored as JSON text. IndexedDB's put() clones what it is given on the
  // main thread, and for an object graph the size of getProductionData
  // (7.5 MB by November 2026, every lot with its components) that clone took
  // 250-410 ms at a budget phone's speed; JSON.stringify plus storing one
  // string took ~150 ms (lab, 4x CPU throttling). Every response here
  // arrived as JSON, so the text is the same data.
  async function put(method, response) {
    await ready;
    await change(STORE_NAME, store => {
      store.put({ method, json: JSON.stringify(response), cachedAt: Date.now() });
    });
  }

  // Drops the copy kept of a list that nothing reads any more.
  async function remove(method) {
    await ready;
    await change(STORE_NAME, store => { store.delete(method); });
  }

  // ── Outbox (Phase 6 Round 3) ─────────────────────────────────────────
  // mutationId is settled once by the caller (see api.js's
  // Api.actionId) and stored here as-is -- it must be reused
  // unchanged on replay, never regenerated, or the idempotency guarantee
  // this whole design leans on breaks. `id` (the auto-increment primary
  // key) is what gives listPending() its FIFO ordering for free.
  //
  // Resolves false when the entry could not be kept, so the caller doesn't
  // report it as saved: no storage on this phone, or none left.
  async function outboxEnqueue(mutationId, method, args) {
    return change(OUTBOX_STORE_NAME, store => {
      store.add({
        mutationId, method, args, queuedAt: Date.now(), status: 'pending', lastError: null,
        userId: user?.id, userName: user?.name
      });
    });
  }

  async function outboxRows() {
    await ready;
    const db = await open();
    if (!db) return [];

    return new Promise(resolve => {
      try {
        const tx = db.transaction(OUTBOX_STORE_NAME, 'readonly');
        const req = tx.objectStore(OUTBOX_STORE_NAME).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  // Every read below is about one person's entries: those of whoever is
  // signed in, unless told whose. The service worker has nobody, and sees all
  // of them until it has asked the server (mobile-sw.js).
  function isOf(row, userId) {
    return !userId || !row.userId || row.userId === String(userId);
  }

  const isWaiting = row => row.status === 'pending' || row.status === 'failed';

  // Phase 6 (sync-issues tray): every entry regardless of status, for a
  // screen that lets a user actually see what's queued/stuck, not just a
  // count. In the order they were made, as every list here.
  async function outboxListAll(userId = user?.id) {
    return (await outboxRows()).filter(row => isOf(row, userId));
  }

  async function outboxListPending(userId) {
    return (await outboxListAll(userId)).filter(e => e.status === 'pending');
  }

  // [name, how many] for each of the others with entries on this phone.
  async function outboxListOthers() {
    const others = new Map();
    (await outboxRows()).filter(row => isWaiting(row) && !isOf(row, user?.id)).forEach(row => {
      others.set(row.userName, (others.get(row.userName) || 0) + 1);
    });
    return [...others];
  }

  async function outboxMarkDone(id) {
    await change(OUTBOX_STORE_NAME, store => { store.delete(id); });
  }

  // An entry the server saved leaves the queue. One it saved with a warning
  // ("450 over what was ordered") keeps its row, with that message, until
  // the operator has seen it (outboxTakeNotices): the replay may have run in
  // the background with no page open to show it on.
  async function outboxMarkSaved(id, message) {
    if (!/\b(Warning|Note): /.test(message)) return outboxMarkDone(id);
    return outboxChange(id, row => {
      row.status = 'saved';
      row.notice = message;
    });
  }

  // The messages kept above, once: their rows go as they are handed over.
  async function outboxTakeNotices() {
    const saved = (await outboxListAll()).filter(e => e.status === 'saved');
    await Promise.all(saved.map(e => outboxMarkDone(e.id)));
    return saved.map(e => e.notice);
  }

  // Phase 6 (sync-issues tray): a user-initiated "try this one again" --
  // resets a failed entry back to pending (clearing lastError) so the
  // next flush() picks it back up.
  //
  // Unlike the automatic replay path (flush(), which reuses the SAME
  // mutationId for a still-`pending` entry because it genuinely doesn't
  // know whether that request already reached the server), a `failed`
  // entry got a DEFINITIVE response -- rpc.py's call() caches whatever
  // spec.func produced under the mutation_id unconditionally, a business
  // rejection just as permanently as a success (see
  // tests/erp/test_offline_sync.py). Retrying under the same id would
  // therefore just replay the original failure forever, even after
  // whatever caused it (a missing reason, a deleted process) is fixed.
  // The caller (MApp.SyncIssues.retry()) mints a fresh one for exactly
  // this reason.
  //
  // An entry that failed without an answer from the app (`unanswered`: a
  // gateway error, a lapsed session) keeps its own id. The server may have
  // stored it before the gateway gave up, and under a new id it was stored
  // a second time.
  async function outboxRetry(id, newMutationId) {
    return outboxChange(id, row => {
      row.status = 'pending';
      row.lastError = null;
      if (newMutationId && !row.unanswered) row.mutationId = newMutationId;
    });
  }

  // Changes one row, and returns once it is stored: the caller reads the
  // queue again right after.
  async function outboxChange(id, alter) {
    await change(OUTBOX_STORE_NAME, store => {
      const req = store.get(id);
      req.onsuccess = () => {
        const row = req.result;
        if (!row) return;
        alter(row);
        store.put(row);
      };
    });
  }

  // Phase 6 (sync-issues tray): a user-initiated "give up on this one" --
  // permanently discards a queued/failed entry. Same underlying delete
  // as markDone; a distinct name at the call site so it's clear this is
  // a deliberate user choice, not a successful replay.
  async function outboxDiscard(id) {
    return outboxMarkDone(id);
  }

  async function outboxMarkFailed(id, message, unanswered = false) {
    return outboxChange(id, row => {
      row.status = 'failed';
      row.lastError = message || 'Unknown error';
      row.unanswered = unanswered;
    });
  }

  async function outboxCountPendingAndFailed(userId) {
    return (await outboxListAll(userId)).filter(isWaiting).length;
  }

  // Phase 6 (provisional-ID reconciliation): a lightweight "N still
  // waiting to sync" count scoped to one RPC method, so each screen can
  // show its own queued-item banner without needing to fabricate a fake
  // list card for every queued record. Pending only (not failed) --
  // a failed entry is a real, already-seen rejection, not something
  // still "waiting."
  async function outboxCountPendingForMethod(method) {
    return (await outboxListPending()).filter(e => e.method === method).length;
  }

  return {
    open, get, put, remove, signedIn, clearLists,
    outbox: {
      enqueue: outboxEnqueue,
      listPending: outboxListPending,
      listAll: outboxListAll,
      listOthers: outboxListOthers,
      markDone: outboxMarkDone,
      markSaved: outboxMarkSaved,
      takeNotices: outboxTakeNotices,
      markFailed: outboxMarkFailed,
      retry: outboxRetry,
      discard: outboxDiscard,
      countPendingAndFailed: outboxCountPendingAndFailed,
      countPendingForMethod: outboxCountPendingForMethod
    }
  };
})();
