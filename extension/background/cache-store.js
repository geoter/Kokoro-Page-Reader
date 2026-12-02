(function (root) {
  "use strict";

  var DB_NAME = "kokoro_tts_cache_v1";
  var DB_VERSION = 1;
  var STORE_NAME = "audio_cache";
  var INDEX_NAME = "expiresAt_byteSize";
  var TTL_MS = 24 * 60 * 60 * 1000;
  var MAX_ENTRIES = 500;
  var MAX_BYTES = 100 * 1024 * 1024;

  function toArrayBuffer(bytes) {
    if (bytes instanceof ArrayBuffer) {
      return bytes.slice(0);
    }
    if (ArrayBuffer.isView(bytes)) {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    return new ArrayBuffer(0);
  }

  function requestToPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () {
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error || new Error("IndexedDB request failed"));
      };
    });
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () {
        resolve();
      };
      tx.onabort = function () {
        reject(tx.error || new Error("IndexedDB transaction aborted"));
      };
      tx.onerror = function () {
        reject(tx.error || new Error("IndexedDB transaction error"));
      };
    });
  }

  function isQuotaError(err) {
    if (!err) {
      return false;
    }
    return err.name === "QuotaExceededError" || err.code === 22 || err.code === 1014;
  }

  function createCacheStore(options) {
    var opts = options || {};
    var idbFactory = opts.indexedDB || (typeof indexedDB !== "undefined" ? indexedDB : null);
    var ttlMs = typeof opts.ttlMs === "number" ? opts.ttlMs : TTL_MS;
    var maxEntries = typeof opts.maxEntries === "number" ? opts.maxEntries : MAX_ENTRIES;
    var maxBytes = typeof opts.maxBytes === "number" ? opts.maxBytes : MAX_BYTES;

    var dbPromise = null;
    var totalsInitialized = false;
    var entryCount = 0;
    var totalBytes = 0;
    var knownSizesByKey = new Map();
    var writeChain = Promise.resolve();

    function openDb() {
      if (!idbFactory) {
        return Promise.resolve(null);
      }
      if (dbPromise) {
        return dbPromise;
      }
      dbPromise = new Promise(function (resolve, reject) {
        var req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function () {
          var db = req.result;
          var store;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          } else {
            store = req.transaction.objectStore(STORE_NAME);
          }
          if (!store.indexNames.contains(INDEX_NAME)) {
            store.createIndex(INDEX_NAME, ["expiresAt", "byteSize"], { unique: false });
          }
        };
        req.onsuccess = function () {
          var db = req.result;
          db.onversionchange = function () {
            db.close();
            dbPromise = null;
            totalsInitialized = false;
            entryCount = 0;
            totalBytes = 0;
            knownSizesByKey.clear();
          };
          resolve(db);
        };
        req.onerror = function () {
          dbPromise = null;
          reject(req.error || new Error("Failed to open IndexedDB"));
        };
      });
      return dbPromise;
    }

    async function seedTotalsIfNeeded(db) {
      if (totalsInitialized) {
        return;
      }
      var tx = db.transaction(STORE_NAME, "readonly");
      var donePromise = txDone(tx);
      var store = tx.objectStore(STORE_NAME);
      var index = store.index(INDEX_NAME);
      var count = 0;
      var bytes = 0;
      var seen = new Map();

      await new Promise(function (resolve, reject) {
        var cursorReq = index.openKeyCursor();
        cursorReq.onsuccess = function () {
          var cursor = cursorReq.result;
          if (!cursor) {
            resolve();
            return;
          }
          var size = Array.isArray(cursor.key) ? Number(cursor.key[1]) || 0 : 0;
          count += 1;
          bytes += size;
          seen.set(cursor.primaryKey, size);
          cursor.continue();
        };
        cursorReq.onerror = function () {
          reject(cursorReq.error || new Error("Key cursor seed failed"));
        };
      });

      await donePromise;
      entryCount = count;
      totalBytes = bytes;
      knownSizesByKey = seen;
      totalsInitialized = true;
    }

    async function deleteKeyInWriteTx(db, key, expectedByteSize) {
      var tx = db.transaction(STORE_NAME, "readwrite");
      var donePromise = txDone(tx);
      var store = tx.objectStore(STORE_NAME);
      await requestToPromise(store.delete(key));
      await donePromise;
      if (totalsInitialized && knownSizesByKey.has(key)) {
        var oldSize = knownSizesByKey.get(key) || expectedByteSize || 0;
        knownSizesByKey.delete(key);
        entryCount = Math.max(0, entryCount - 1);
        totalBytes = Math.max(0, totalBytes - oldSize);
      }
    }

    async function get(key, now) {
      var ts = typeof now === "number" ? now : Date.now();
      var db;
      try {
        db = await openDb();
      } catch (_err) {
        return null;
      }
      if (!db) {
        return null;
      }

      var tx = db.transaction(STORE_NAME, "readonly");
      var donePromise = txDone(tx);
      var store = tx.objectStore(STORE_NAME);
      var record = await requestToPromise(store.get(key));
      await donePromise;

      if (!record) {
        return null;
      }
      if (typeof record.expiresAt !== "number" || record.expiresAt <= ts) {
        writeChain = writeChain.then(function () {
          return deleteKeyInWriteTx(db, key, record.byteSize).catch(function () {});
        });
        await writeChain;
        return null;
      }

      return {
        audioBytes: record.audioBytes,
        mimeType: record.mimeType || "audio/wav",
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        byteSize: record.byteSize
      };
    }

    function startPruneInTransaction(store, now, onComplete, onError) {
      var index = store.index(INDEX_NAME);
      var cursorReq = index.openKeyCursor();
      cursorReq.onsuccess = function () {
        var cursor = cursorReq.result;
        if (!cursor) {
          onComplete();
          return;
        }
        var tuple = cursor.key;
        var exp = Array.isArray(tuple) ? Number(tuple[0]) : 0;
        var size = Array.isArray(tuple) ? Number(tuple[1]) || 0 : 0;
        var shouldEvict = exp <= now || entryCount > maxEntries || totalBytes > maxBytes;
        if (!shouldEvict) {
          onComplete();
          return;
        }

        var primaryKey = cursor.primaryKey;
        store.delete(primaryKey);
        if (knownSizesByKey.has(primaryKey)) {
          knownSizesByKey.delete(primaryKey);
        }
        entryCount = Math.max(0, entryCount - 1);
        totalBytes = Math.max(0, totalBytes - size);
        cursor.continue();
      };
      cursorReq.onerror = function () {
        onError(cursorReq.error || new Error("Key cursor prune failed"));
      };
    }

    function put(key, audioBytes, mimeType, now) {
      var task = writeChain.then(async function () {
        var ts = typeof now === "number" ? now : Date.now();
        var db;
        try {
          db = await openDb();
        } catch (_err) {
          return false;
        }
        if (!db) {
          return false;
        }

        var buffer = toArrayBuffer(audioBytes);
        var byteSize = buffer.byteLength;
        if (byteSize <= 0) {
          return false;
        }

        await seedTotalsIfNeeded(db);

        var prevSize = knownSizesByKey.has(key) ? knownSizesByKey.get(key) : null;
        var snapshotCount = entryCount;
        var snapshotBytes = totalBytes;
        var snapshotMap = new Map(knownSizesByKey);

        try {
          await new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE_NAME, "readwrite");
            tx.oncomplete = function () {
              resolve();
            };
            tx.onabort = function () {
              reject(tx.error || new Error("IndexedDB transaction aborted"));
            };
            tx.onerror = function () {
              reject(tx.error || new Error("IndexedDB transaction error"));
            };

            var store = tx.objectStore(STORE_NAME);
            var record = {
              key: key,
              audioBytes: buffer,
              mimeType: mimeType || "audio/wav",
              createdAt: ts,
              expiresAt: ts + ttlMs,
              byteSize: byteSize
            };

            var putReq = store.put(record);
            putReq.onsuccess = function () {
              if (prevSize !== null) {
                totalBytes = Math.max(0, totalBytes - prevSize) + byteSize;
              } else {
                entryCount += 1;
                totalBytes += byteSize;
              }
              knownSizesByKey.set(key, byteSize);
              startPruneInTransaction(store, ts, function () {}, reject);
            };
            putReq.onerror = function () {
              reject(putReq.error || new Error("IndexedDB put failed"));
            };
          });
          return true;
        } catch (err) {
          entryCount = snapshotCount;
          totalBytes = snapshotBytes;
          knownSizesByKey = snapshotMap;
          if (isQuotaError(err)) {
            return false;
          }
          return false;
        }
      });

      writeChain = task.catch(function () {
        return false;
      });
      return task;
    }

    function getStats() {
      return {
        initialized: totalsInitialized,
        entryCount: entryCount,
        totalBytes: totalBytes
      };
    }

    return {
      get: get,
      put: put,
      getStats: getStats
    };
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    CACHE_DB_NAME: DB_NAME,
    CACHE_STORE_NAME: STORE_NAME,
    CACHE_INDEX_NAME: INDEX_NAME,
    CACHE_MAX_ENTRIES: MAX_ENTRIES,
    CACHE_MAX_BYTES: MAX_BYTES,
    createCacheStore: createCacheStore
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
