"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const core = require(path.join(ROOT, "extension/shared/tts-core.js"));
const cacheMod = require(path.join(ROOT, "extension/background/cache-store.js"));
const bgMod = require(path.join(ROOT, "extension/background/background.js"));
const domMod = require(path.join(ROOT, "extension/content/dom-reader.js"));
const playerMod = require(path.join(ROOT, "extension/content/player-controller.js"));
const contentMod = require(path.join(ROOT, "extension/content/content.js"));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeIdbFactory(options = {}) {
  const stores = new Map();
  const counters = {
    blobReadCount: 0,
    cursorSteps: 0,
    objectStoreDeleteCalls: 0,
    putCount: 0
  };
  let throwQuotaOnPut = Boolean(options.throwQuotaOnPut);

  function ensureStore(name) {
    if (!stores.has(name)) {
      stores.set(name, new Map());
    }
    return stores.get(name);
  }

  function makeRequest(executor) {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null
    };
    queueMicrotask(() => {
      try {
        req.result = executor(req);
        if (typeof req.onsuccess === "function") {
          req.onsuccess({ target: req });
        }
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === "function") {
          req.onerror({ target: req });
        }
      }
    });
    return req;
  }

  function createIndexView(recordsMap, tx) {
    return {
      openKeyCursor() {
        const entries = Array.from(recordsMap.values())
          .sort((a, b) => (a.expiresAt - b.expiresAt) || (a.byteSize - b.byteSize));
        let idx = 0;
        const req = { result: null, error: null, onsuccess: null, onerror: null };
        tx._pending += 1;

        function emitNext() {
          queueMicrotask(() => {
            if (idx >= entries.length) {
              req.result = null;
              tx._pending -= 1;
              if (typeof req.onsuccess === "function") {
                req.onsuccess({ target: req });
              }
              tx._scheduleDone();
              return;
            }
            const item = entries[idx++];
            counters.cursorSteps += 1;
            let continued = false;
            const cursor = {
              key: [item.expiresAt, item.byteSize],
              primaryKey: item.key,
              delete() {
                const err = new Error("cursor.delete() is invalid on a key-only cursor");
                err.name = "InvalidStateError";
                throw err;
              },
              continue() {
                continued = true;
                emitNext();
              }
            };
            req.result = cursor;
            if (typeof req.onsuccess === "function") {
              req.onsuccess({ target: req });
            }
            if (!continued) {
              tx._pending -= 1;
              tx._scheduleDone();
            }
          });
        }

        emitNext();
        return req;
      }
    };
  }

  function createTx(storeName, mode) {
    const recordsMap = ensureStore(storeName);
    const tx = {
      mode,
      error: null,
      oncomplete: null,
      onabort: null,
      onerror: null,
      _pending: 0,
      _aborted: false,
      _scheduleDone() {
        queueMicrotask(() => {
          if (!tx._aborted && tx._pending === 0 && typeof tx.oncomplete === "function") {
            tx.oncomplete({ target: tx });
          }
        });
      },
      objectStore(name) {
        assert.equal(name, storeName);
        return {
          get(key) {
            tx._pending += 1;
            return makeRequest(() => {
              tx._pending -= 1;
              const rec = recordsMap.get(key);
              if (rec) {
                counters.blobReadCount += 1;
              }
              tx._scheduleDone();
              return rec;
            });
          },
          put(record) {
            if (mode !== "readwrite") {
              throw new Error("ReadOnlyError");
            }
            tx._pending += 1;
            return makeRequest(() => {
              tx._pending -= 1;
              if (throwQuotaOnPut) {
                const err = new Error("Quota exceeded");
                err.name = "QuotaExceededError";
                tx._aborted = true;
                tx.error = err;
                throw err;
              }
              counters.putCount += 1;
              recordsMap.set(record.key, record);
              tx._scheduleDone();
              return record.key;
            });
          },
          delete(key) {
            if (mode !== "readwrite") {
              throw new Error("ReadOnlyError");
            }
            counters.objectStoreDeleteCalls += 1;
            recordsMap.delete(key);
            tx._pending += 1;
            return makeRequest(() => {
              tx._pending -= 1;
              tx._scheduleDone();
              return undefined;
            });
          },
          index() {
            return createIndexView(recordsMap, tx);
          }
        };
      }
    };
    return tx;
  }

  const fakeDb = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name) {
      ensureStore(name);
      return {
        indexNames: { contains: () => false },
        createIndex() {}
      };
    },
    transaction(storeName, mode) {
      return createTx(storeName, mode);
    },
    close() {}
  };

  const indexedDB = {
    open() {
      const req = {
        result: fakeDb,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        transaction: null
      };
      queueMicrotask(() => {
        if (!stores.has(cacheMod.CACHE_STORE_NAME) && typeof req.onupgradeneeded === "function") {
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === "function") {
          req.onsuccess({ target: req });
        }
      });
      return req;
    }
  };

  return {
    indexedDB,
    counters,
    stores,
    setThrowQuotaOnPut(val) {
      throwQuotaOnPut = val;
    }
  };
}

function makeFakeElement(tagName, attrs = {}, style = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: attrs.id || "",
    childNodes: [],
    parentElement: null,
    ownerDocument: null,
    isContentEditable: Boolean(attrs.isContentEditable),
    _attrs: Object.assign({}, attrs),
    _style: Object.assign({ display: "block", visibility: "visible" }, style),
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    },
    closest(selector) {
      const parts = selector.split(",").map((s) => s.trim().toLowerCase());
      let cur = this;
      while (cur) {
        const t = (cur.tagName || "").toLowerCase();
        const role = cur.getAttribute ? cur.getAttribute("role") : null;
        if (parts.includes(t) || (parts.includes("[role='main']") && role === "main")) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    append(...children) {
      for (const ch of children) {
        ch.parentElement = this;
        ch.ownerDocument = this.ownerDocument;
        this.childNodes.push(ch);
      }
      return this;
    }
  };
  return el;
}

function makeFakeText(data) {
  return {
    nodeType: 3,
    nodeValue: data,
    data,
    parentElement: null,
    ownerDocument: null
  };
}

test("all extension scripts parse cleanly as classic scripts without ES module syntax", () => {
  const scriptPaths = [
    "extension/shared/tts-core.js",
    "extension/background/cache-store.js",
    "extension/background/background.js",
    "extension/content/dom-reader.js",
    "extension/content/player-controller.js",
    "extension/content/content.js"
  ];
  for (const rel of scriptPaths) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotThrow(() => new vm.Script(code), `Failed to parse ${rel} as classic script`);
    assert.equal(/^\s*(import|export)\b/m.test(code), false, `${rel} must not contain ES module syntax`);
  }
});

test("manifest.json omits tabs permission and uses top-frame classic content scripts", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension/manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ["storage", "nativeMessaging"]);
  assert.equal(manifest.permissions.includes("tabs"), false);
  assert.equal(manifest.action, undefined);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.equal(manifest.content_scripts[0].all_frames, false);
});

test("tts-core keeps abbreviations intact, filters punctuation, and chunks <= 350 chars codepoint-safely", () => {
  const abbrText = "Dr. Smith visited the U.S. yesterday. It was great! E.g. he saw Mt. Rainier.";
  const segs = core.segmentBlockText(abbrText);
  assert.equal(segs.length, 3);
  assert.equal(segs[0], "Dr. Smith visited the U.S. yesterday.");
  assert.equal(segs[1], "It was great!");
  assert.equal(segs[2], "E.g. he saw Mt. Rainier.");

  assert.deepEqual(core.segmentBlockText("... --- !!!"), []);

  const longEnglish = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
  const longChunks = core.splitIntoChunks(longEnglish, 350);
  assert.ok(longChunks.length >= 2);
  for (const ch of longChunks) {
    assert.ok(ch.length <= 350);
  }

  // Spaceless CJK + surrogate-pair emoji near boundary
  const cjkEmoji = "あ".repeat(349) + "😀" + "い".repeat(100);
  const cjkChunks = core.splitIntoChunks(cjkEmoji, 350);
  assert.ok(cjkChunks.length >= 2);
  for (const ch of cjkChunks) {
    assert.ok(ch.length <= 350);
    // Verify no lone surrogates were created by splitting
    assert.equal(ch, ch.toWellFormed());
  }
});

test("dom-reader filters hidden/script/style subtrees, preserves block boundaries, and handles 0-segment docs", () => {
  const body = makeFakeElement("body");
  const article = makeFakeElement("article");
  const h2 = makeFakeElement("h2");
  const h2Text = makeFakeText("Chapter One");
  h2.append(h2Text);

  const scriptEl = makeFakeElement("script");
  scriptEl.append(makeFakeText("console.log('ignore me');"));

  const styleEl = makeFakeElement("style");
  styleEl.append(makeFakeText("body { color: red; }"));

  const hiddenAttrEl = makeFakeElement("p", { hidden: "" });
  hiddenAttrEl.append(makeFakeText("Hidden by attribute."));

  const ariaHiddenEl = makeFakeElement("span", { "aria-hidden": "true" }, { display: "inline" });
  ariaHiddenEl.append(makeFakeText("Aria hidden."));

  const displayNoneEl = makeFakeElement("div", {}, { display: "none" });
  displayNoneEl.append(makeFakeText("Hidden by CSS."));

  const p1 = makeFakeElement("p");
  const p1Text = makeFakeText("First line");
  const br = makeFakeElement("br");
  const p1Line2 = makeFakeText("Second line");
  p1.append(p1Text, br, p1Line2);

  const div1 = makeFakeElement("div");
  div1.append(makeFakeText("Div block one"));
  const div2 = makeFakeElement("div");
  div2.append(makeFakeText("Div block two"));

  article.append(h2, scriptEl, styleEl, hiddenAttrEl, ariaHiddenEl, displayNoneEl, p1, div1, div2);
  body.append(article);

  const fakeDoc = { body };
  const extracted = domMod.extractSegmentsFromRoot(article, { node: p1Text, offset: 2 }, {
    core,
    document: fakeDoc,
    getComputedStyle: (el) => el._style
  });

  assert.deepEqual(
    extracted.segments.map((s) => s.text),
    ["Chapter One", "First line", "Second line", "Div block one", "Div block two"]
  );
  assert.equal(extracted.startIndex, 1);

  const emptyRoot = makeFakeElement("article");
  emptyRoot.append(makeFakeElement("p"));
  const emptyExtracted = domMod.extractSegmentsFromRoot(emptyRoot, null, {
    core,
    document: fakeDoc,
    getComputedStyle: (el) => el._style
  });
  assert.deepEqual(emptyExtracted.segments, []);
  assert.equal(emptyExtracted.startIndex, -1);

  const zeroTiming = core.computeReadingTime({ segments: emptyExtracted.segments, currentIndex: 0 });
  assert.equal(Number.isNaN(zeroTiming.totalSec), false);
  assert.equal(zeroTiming.totalSec, 0);
});

test("cache-store uses objectStore.delete(cursor.primaryKey) in O(evicted) steps with 0 blob reads and falls back on QuotaExceededError", async () => {
  const idb = createFakeIdbFactory();
  const store = cacheMod.createCacheStore({
    indexedDB: idb.indexedDB,
    ttlMs: 86_400_000,
    maxEntries: 3,
    maxBytes: 1024
  });

  const now = 1_000_000;
  // Seed expired + valid entries
  await store.put("k-expired", new Uint8Array([1, 2, 3, 4]), "audio/wav", now - 90_000_000);
  await store.put("k1", new Uint8Array([1, 2, 3, 4]), "audio/wav", now);
  await store.put("k2", new Uint8Array([5, 6, 7, 8]), "audio/wav", now + 10);
  assert.equal(idb.counters.blobReadCount, 0);

  // Steady-state write with 0 evicted items: cursor steps should advance <= 1 on this write
  const stepsBefore = idb.counters.cursorSteps;
  await store.put("k3", new Uint8Array([9, 10, 11, 12]), "audio/wav", now + 20);
  assert.ok(idb.counters.cursorSteps - stepsBefore <= 1);
  assert.equal(idb.counters.blobReadCount, 0);

  // Trigger overflow eviction (maxEntries = 3 -> writing k4 evicts k1 via objectStore.delete(cursor.primaryKey))
  await store.put("k4", new Uint8Array([13, 14, 15, 16]), "audio/wav", now + 30);
  assert.ok(idb.counters.objectStoreDeleteCalls >= 2);
  assert.equal(idb.stores.get(cacheMod.CACHE_STORE_NAME).has("k1"), false);
  assert.equal(idb.stores.get(cacheMod.CACHE_STORE_NAME).has("k4"), true);

  // QuotaExceededError falls through returning false
  idb.setThrowQuotaOnPut(true);
  const ok = await store.put("k5", new Uint8Array([1, 2]), "audio/wav", now + 40);
  assert.equal(ok, false);
});

test("background controller enforces top-frame sender checks, 24h cache hits with 0 wakeups, QuotaExceeded fallback, and single /shutdown", async () => {
  const idb = createFakeIdbFactory();
  let ensureBackendCalls = 0;
  let httpTtsCalls = 0;
  let shutdownCalls = 0;
  let openTabs = [{ id: 10 }, { id: 11 }];
  const sessionStore = {};

  const runtime = {
    id: "ext-123",
    async sendNativeMessage(_id, msg) {
      if (msg.action === "ENSURE_BACKEND") {
        ensureBackendCalls += 1;
        return { ok: true };
      }
      return { ok: false };
    }
  };

  const fakeWav = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  const bg = bgMod.createBackgroundController({
    core,
    runtime,
    tabs: {
      async query() {
        return openTabs;
      }
    },
    storage: {
      session: {
        async get(k) { return { [k]: sessionStore[k] }; },
        async set(obj) { Object.assign(sessionStore, obj); }
      }
    },
    cacheStore: cacheMod.createCacheStore({ indexedDB: idb.indexedDB }),
    async fetch(url, init) {
      if (url.endsWith("/health")) {
        return { ok: false, status: 503 };
      }
      if (url.endsWith("/tts")) {
        httpTtsCalls += 1;
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return fakeWav.slice().buffer;
          }
        };
      }
      if (url.endsWith("/shutdown")) {
        shutdownCalls += 1;
        assert.equal(init.method, "POST");
        assert.equal(init.body, "{}");
        assert.equal(init.headers["X-Kokoro-Client"], "safari-extension");
        return { ok: true, status: 200 };
      }
      throw new Error(`Unexpected fetch ${url}`);
    }
  });

  // Security sender checks
  const badOriginRes = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Hi" }, { id: "foreign", tab: { id: 10 }, frameId: 0 });
  assert.equal(badOriginRes.ok, false);
  const noTabRes = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Hi" }, { id: "ext-123", frameId: 0 });
  assert.equal(noTabRes.ok, false);
  const iframeRes = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Hi" }, { id: "ext-123", tab: { id: 10 }, frameId: 2 });
  assert.equal(iframeRes.ok, false);

  // First synthesis -> miss -> wake + /tts + IDB put
  const r1 = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Hello world.", requestId: "1" }, { id: "ext-123", tab: { id: 10 }, frameId: 0 });
  assert.equal(r1.ok, true);
  assert.equal(r1.fromCache, false);
  assert.equal(ensureBackendCalls, 1);
  assert.equal(httpTtsCalls, 1);
  assert.equal(idb.counters.putCount, 1);

  // Second synthesis -> hit -> 0 wakeups, 0 /tts, 0 puts
  const putsBefore = idb.counters.putCount;
  const r2 = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Hello   world.", requestId: "2" }, { id: "ext-123", tab: { id: 10 }, frameId: 0 });
  assert.equal(r2.ok, true);
  assert.equal(r2.fromCache, true);
  assert.equal(ensureBackendCalls, 1);
  assert.equal(httpTtsCalls, 1);
  assert.equal(idb.counters.putCount, putsBefore);

  // QuotaExceededError on new text still returns uncached audio
  idb.setThrowQuotaOnPut(true);
  const r3 = await bg.handleMessage({ type: "TTS_SYNTHESIZE", text: "Uncached fallback sentence.", requestId: "3" }, { id: "ext-123", tab: { id: 10 }, frameId: 0 });
  assert.equal(r3.ok, true);
  assert.equal(r3.fromCache, false);

  // Unrelated tab close -> 0 shutdowns; active tab close -> 1 shutdown; duplicate close -> still 1
  await bg.closeTabSession(999);
  assert.equal(shutdownCalls, 0);
  await bg.handleMessage({ type: "SESSION_CLOSE" }, { id: "ext-123", tab: { id: 10 }, frameId: 0 });
  assert.equal(shutdownCalls, 1);
  await bg.closeTabSession(10);
  assert.equal(shutdownCalls, 1);
});

test("player-controller bounds prefetch to 2 calls, debounces rapid skips, aborts superseded /tts, and reuses buffer on pause->seek->resume", async () => {
  const sentMessages = [];
  let decodeCalls = 0;
  let lastSource = null;

  function createFakeAudioContext() {
    return {
      state: "running",
      currentTime: 10,
      destination: {},
      async resume() {},
      async decodeAudioData() {
        decodeCalls += 1;
        return { duration: 4.0 };
      },
      createBufferSource() {
        const src = {
          buffer: null,
          onended: null,
          startedAt: null,
          stopped: false,
          connect() {},
          start(_when, offset) {
            src.startedAt = offset;
          },
          stop() {
            src.stopped = true;
          },
          disconnect() {}
        };
        lastSource = src;
        return src;
      }
    };
  }

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  let synthDelayMs = 5;
  const player = playerMod.createPlayerController({
    core,
    createAudioContext: createFakeAudioContext,
    async sendMessage(msg) {
      sentMessages.push(msg);
      if (msg.type === "TTS_SYNTHESIZE") {
        await sleep(synthDelayMs);
        return { ok: true, audioBase64: fakeWavBase64, fromCache: false };
      }
      return { ok: true };
    }
  });

  // 40-sentence session dispatches at most 2 TTS_SYNTHESIZE calls (0 and prefetch 1)
  const fortySegments = Array.from({ length: 40 }, (_, i) => ({
    index: i,
    text: `Sentence number ${i}.`,
    normalizedText: `Sentence number ${i}.`,
    range: null
  }));
  player.startSession({ segments: fortySegments, startIndex: 0 });
  await sleep(30);

  const synthCountInitial = sentMessages.filter((m) => m.type === "TTS_SYNTHESIZE").length;
  assert.ok(synthCountInitial <= 2, `Expected <= 2 initial synth calls, got ${synthCountInitial}`);

  // Pause -> intra-sentence seek -> resume: index stays 0, 0 IPC/decode calls
  const msgCountBeforePause = sentMessages.length;
  const decodeCountBeforePause = decodeCalls;
  player.pause();
  assert.equal(lastSource.onended, null);
  await player.seekWithinSentence(0.5, true);
  await player.resume();
  assert.equal(player.getStateSnapshot().currentIndex, 0);
  assert.equal(sentMessages.length, msgCountBeforePause);
  assert.equal(decodeCalls, decodeCountBeforePause);

  // 5 rapid next() clicks within 180ms -> only 1 TTS_SYNTHESIZE call for final index (5)
  synthDelayMs = 40;
  const sentBeforeRapid = sentMessages.length;
  for (let i = 0; i < 5; i += 1) {
    player.next();
  }
  await sleep(195);
  const rapidSynths = sentMessages.slice(sentBeforeRapid).filter((m) => m.type === "TTS_SYNTHESIZE");
  assert.equal(rapidSynths.length, 1);
  assert.equal(rapidSynths[0].text, "Sentence number 5.");

  // Superseded in-flight synthesis emits TTS_CANCEL when replaced
  const cancelsBeforeReplace = sentMessages.filter((m) => m.type === "TTS_CANCEL").length;
  player.startSession({ segments: fortySegments, startIndex: 10 });
  await sleep(30);
  const cancelsAfterReplace = sentMessages.filter((m) => m.type === "TTS_CANCEL").length;
  assert.ok(cancelsAfterReplace > cancelsBeforeReplace);

  // Re-triggering startSession in-place dispatches 0 SESSION_CLOSE calls
  const closeCount = sentMessages.filter((m) => m.type === "SESSION_CLOSE").length;
  assert.equal(closeCount, 0);
});

test("content.js ignores untrusted clicks, interactive controls, and idle pagehide navigations", () => {
  const sent = [];
  const docListeners = {};
  const winListeners = {};
  const fakeDoc = {
    contentType: "text/html",
    body: makeFakeElement("body"),
    addEventListener(type, fn) { docListeners[type] = fn; },
    removeEventListener(type) { delete docListeners[type]; }
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener(type, fn) { winListeners[type] = fn; },
    removeEventListener(type) { delete winListeners[type]; }
  };

  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    sendMessage(msg) {
      sent.push(msg);
      return Promise.resolve({ ok: true });
    }
  });
  app.attach();

  // Untrusted Option+click is ignored
  assert.equal(app.handleCaptureClick({
    isTrusted: false,
    altKey: true,
    button: 0,
    clientX: 50,
    clientY: 50,
    target: makeFakeElement("p")
  }), false);

  // Interactive widgets & contentEditable are ignored
  assert.equal(contentMod.isInteractiveTarget(makeFakeElement("button")), true);
  assert.equal(contentMod.isInteractiveTarget(makeFakeElement("div", { isContentEditable: true })), true);
  assert.equal(contentMod.isInteractiveTarget(makeFakeElement("span", { role: "tab" })), true);

  // Idle pagehide dispatches 0 runtime.sendMessage calls
  app.handlePageHide();
  assert.equal(sent.length, 0);
});

test("content.js reuses a single Highlight and clears previous ranges on sentence change", async () => {
  const ranges = [];
  let ctorCalls = 0;
  let clearCalls = 0;
  let setCalls = 0;
  let deleteCalls = 0;
  const highlightsMap = new Map();
  const wrappedHighlights = {
    has: (k) => highlightsMap.has(k),
    set: (k, v) => { setCalls += 1; return highlightsMap.set(k, v); },
    delete: (k) => { deleteCalls += 1; return highlightsMap.delete(k); }
  };

  class FakeHighlight {
    constructor() {
      ctorCalls += 1;
    }
    clear() {
      clearCalls += 1;
      ranges.length = 0;
    }
    add(r) {
      ranges.push(r);
    }
  }

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.disabled = false;
    el.setAttribute = () => {};
    el.addEventListener = () => {};
    el.appendChild = (ch) => { el.childNodes.push(ch); return ch; };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, width: 100 });
    return el;
  }

  const fakeDoc = {
    contentType: "text/html",
    body: makeUiEl("body"),
    createElement: (tag) => makeUiEl(tag),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    CSS: { highlights: wrappedHighlights },
    Highlight: FakeHighlight,
    createAudioContext: () => ({
      state: "running",
      currentTime: 0,
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 1.0 }; },
      createBufferSource() {
        return { buffer: null, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }),
    sendMessage: async () => ({ ok: true, audioBase64: fakeWavBase64, fromCache: true })
  });

  const r1 = { startContainer: makeFakeText("Sentence 1") };
  const r2 = { startContainer: makeFakeText("Sentence 2") };
  app.player.startSession({
    segments: [
      { index: 0, text: "Sentence 1", normalizedText: "Sentence 1", range: r1 },
      { index: 1, text: "Sentence 2", normalizedText: "Sentence 2", range: r2 }
    ],
    startIndex: 0
  });
  assert.equal(ctorCalls, 1);
  assert.equal(setCalls, 1);
  assert.deepEqual(ranges, [r1]);

  app.player.next();
  assert.equal(ctorCalls, 1);
  assert.equal(setCalls, 1);
  assert.equal(clearCalls, 2);
  assert.deepEqual(ranges, [r2]);

  await sleep(20);
  app.player.closeSession();
  assert.equal(ranges.length, 0);
  assert.equal(deleteCalls, 1);
});

test("Slow and Fast speed controls adjust AudioBufferSourceNode.playbackRate and scale reading time", async () => {
  const sources = [];
  const createdButtons = [];
  let audioTime = 0;

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.disabled = false;
    el._listeners = {};
    el.setAttribute = () => {};
    el.addEventListener = (type, fn) => { el._listeners[type] = fn; };
    el.appendChild = (ch) => { el.childNodes.push(ch); return ch; };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, width: 100 });
    if (tag === "button") {
      createdButtons.push(el);
    }
    return el;
  }

  const fakeDoc = {
    contentType: "text/html",
    body: makeUiEl("body"),
    createElement: (tag) => makeUiEl(tag),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    createAudioContext: () => ({
      state: "running",
      get currentTime() { return audioTime; },
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 4.0 }; },
      createBufferSource() {
        const src = {
          buffer: null,
          playbackRate: { value: 1.0 },
          onended: null,
          connect() {},
          start() {},
          stop() {},
          disconnect() {}
        };
        sources.push(src);
        return src;
      }
    }),
    sendMessage: async () => ({ ok: true, audioBase64: fakeWavBase64, fromCache: true })
  });

  app.player.startSession({
    segments: [{ index: 0, text: "Speed test sentence.", normalizedText: "Speed test sentence.", range: null }],
    startIndex: 0
  });
  await sleep(20);

  const slowBtn = createdButtons.find((b) => b.textContent === "Slow");
  const fastBtn = createdButtons.find((b) => b.textContent === "Fast");
  const readoutBtn = createdButtons.find((b) => b.textContent === "1.0×");
  assert.ok(slowBtn && fastBtn && readoutBtn);

  // Untrusted click is ignored
  fastBtn._listeners.click({ isTrusted: false });
  assert.equal(app.player.getStateSnapshot().playbackRate, 1.0);

  // Trusted Fast clicks advance speed presets and scale remaining time
  const baseTotal = app.player.getStateSnapshot().totalSec;
  fastBtn._listeners.click({ isTrusted: true });
  assert.equal(app.player.getStateSnapshot().playbackRate, 1.15);
  assert.equal(sources[0].playbackRate.value, 1.15);
  assert.equal(readoutBtn.textContent, "1.15×");

  app.player.setPlaybackRate(2.0);
  assert.equal(sources[0].playbackRate.value, 2.0);
  assert.ok(Math.abs(app.player.getStateSnapshot().totalSec - baseTotal / 2.0) < 0.01);

  // Trusted Slow click steps down from 2.0 -> 1.75
  slowBtn._listeners.click({ isTrusted: true });
  assert.equal(app.player.getStateSnapshot().playbackRate, 1.75);
  assert.equal(sources[0].playbackRate.value, 1.75);

  // Clicking readout resets to 1.0x
  readoutBtn._listeners.click({ isTrusted: true });
  assert.equal(app.player.getStateSnapshot().playbackRate, 1.0);

  // Slow down to minimum 0.75x disables Slow button
  slowBtn._listeners.click({ isTrusted: true }); // 0.9
  slowBtn._listeners.click({ isTrusted: true }); // 0.75
  assert.equal(app.player.getStateSnapshot().playbackRate, 0.75);
  assert.equal(slowBtn.disabled, true);

  app.player.closeSession();
});

test("player auto-minimizes to compact pill after playback starts and expands only on button click", async () => {
  const createdElements = [];

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.disabled = false;
    el._listeners = {};
    el.firstChild = null;
    el.setAttribute = (k, v) => { el._attrs[k] = v; };
    el.addEventListener = (type, fn) => { el._listeners[type] = fn; };
    el.appendChild = (ch) => {
      el.childNodes.push(ch);
      el.firstChild = el.childNodes[0] || null;
      return ch;
    };
    el.removeChild = (ch) => {
      const idx = el.childNodes.indexOf(ch);
      if (idx !== -1) el.childNodes.splice(idx, 1);
      el.firstChild = el.childNodes[0] || null;
    };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, width: 100 });
    createdElements.push(el);
    return el;
  }

  const fakeDoc = {
    contentType: "text/html",
    body: makeUiEl("body"),
    createElement: (tag) => makeUiEl(tag),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    autoMinimizeMs: 30,
    createAudioContext: () => ({
      state: "running",
      currentTime: 0,
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 4.0 }; },
      createBufferSource() {
        return { buffer: null, playbackRate: { value: 1.0 }, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }),
    sendMessage: async () => ({ ok: true, audioBase64: fakeWavBase64, fromCache: true })
  });

  app.player.startSession({
    segments: [
      { index: 0, text: "First sentence.", normalizedText: "First sentence.", range: null },
      { index: 1, text: "Second sentence.", normalizedText: "Second sentence.", range: null }
    ],
    startIndex: 0
  });

  await sleep(15);
  const fullPlayer = createdElements.find((e) => e.className === "player");
  const miniPlayer = createdElements.find((e) => e.className === "mini-player");
  assert.equal(fullPlayer.style.display, "flex");
  assert.equal(miniPlayer.style.display, "none");
  assert.equal(createdElements.some((e) => e.textContent === "First sentence."), false);

  // Wait past 30ms auto-minimize delay -> shrinks to rounded pill
  await sleep(40);
  assert.equal(fullPlayer.style.display, "none");
  assert.equal(miniPlayer.style.display, "inline-flex");

  // Mini Next button advances without expanding
  const miniNextBtn = createdElements.find((e) => e.getAttribute("aria-label") === "Next sentence");
  miniNextBtn._listeners.click({ isTrusted: true });
  await sleep(200);
  assert.equal(app.player.getStateSnapshot().currentIndex, 1);
  assert.equal(fullPlayer.style.display, "none");
  assert.equal(miniPlayer.style.display, "inline-flex");

  // Untrusted expand is ignored; trusted Expand button expands and stays expanded
  const expandBtn = createdElements.find((e) => e.getAttribute("aria-label") === "Expand Kokoro reader");
  expandBtn._listeners.click({ isTrusted: false });
  assert.equal(fullPlayer.style.display, "none");

  expandBtn._listeners.click({ isTrusted: true });
  assert.equal(fullPlayer.style.display, "flex");
  assert.equal(miniPlayer.style.display, "none");

  // Stays expanded even after waiting past autoMinimizeMs again
  await sleep(50);
  assert.equal(fullPlayer.style.display, "flex");

  app.player.closeSession();
  assert.equal(fullPlayer.style.display, "none");
  assert.equal(miniPlayer.style.display, "none");
});

test("voice selector switches voices, isolates cache keys, and rejects invalid voice IDs", async () => {
  const createdElements = [];
  const synthVoices = [];
  const persistedVoices = [];

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.value = "";
    el.disabled = false;
    el._listeners = {};
    el.firstChild = null;
    el.setAttribute = (k, v) => { el._attrs[k] = v; };
    el.addEventListener = (type, fn) => { el._listeners[type] = fn; };
    el.appendChild = (ch) => {
      el.childNodes.push(ch);
      el.firstChild = el.childNodes[0] || null;
      return ch;
    };
    el.removeChild = (ch) => {
      const idx = el.childNodes.indexOf(ch);
      if (idx !== -1) el.childNodes.splice(idx, 1);
      el.firstChild = el.childNodes[0] || null;
    };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, width: 100 });
    createdElements.push(el);
    return el;
  }

  const fakeDoc = {
    contentType: "text/html",
    body: makeUiEl("body"),
    createElement: (tag) => makeUiEl(tag),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    onVoiceChange: (v) => persistedVoices.push(v),
    createAudioContext: () => ({
      state: "running",
      currentTime: 0,
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 2.0 }; },
      createBufferSource() {
        return { buffer: null, playbackRate: { value: 1.0 }, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }),
    sendMessage: async (msg) => {
      if (msg.type === "TTS_SYNTHESIZE") {
        synthVoices.push(msg.voice);
        return { ok: true, audioBase64: fakeWavBase64, fromCache: false };
      }
      return { ok: true };
    }
  });

  app.player.startSession({
    segments: [{ index: 0, text: "Hello voice test.", normalizedText: "Hello voice test.", range: null }],
    startIndex: 0
  });
  await sleep(20);

  const selectEl = createdElements.find((e) => e.tagName === "SELECT");
  assert.ok(selectEl);
  assert.ok(selectEl.childNodes.length >= 28);
  assert.equal(synthVoices[0], "af_heart");

  // Untrusted change is ignored
  selectEl.value = "bf_emma";
  selectEl._listeners.change({ isTrusted: false });
  assert.equal(app.player.getStateSnapshot().voice, "af_heart");

  // Trusted change switches voice, persists selection, and re-synthesizes active sentence
  selectEl.value = "bf_emma";
  selectEl._listeners.change({ isTrusted: true });
  await sleep(20);
  assert.equal(app.player.getStateSnapshot().voice, "bf_emma");
  assert.deepEqual(persistedVoices, ["bf_emma"]);
  assert.deepEqual(synthVoices, ["af_heart", "bf_emma"]);

  // Invalid voice is rejected
  assert.equal(core.isValidVoiceId("../bad.pt"), false);
  app.player.setVoice("../bad.pt");
  assert.equal(app.player.getStateSnapshot().voice, "bf_emma");

  // Cache keys for the same text differ by voice
  const k1 = await core.deriveCacheKey("Hello voice test.", "af_heart");
  const k2 = await core.deriveCacheKey("Hello voice test.", "bf_emma");
  assert.notEqual(k1, k2);

  app.player.closeSession();
});

test("Option+click shows pill before player appears, then jumps directly once session is active", async () => {
  const createdElements = [];
  const synthTexts = [];

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.value = "";
    el.disabled = false;
    el._listeners = {};
    el.firstChild = null;
    el.setAttribute = (k, v) => { el._attrs[k] = v; };
    el.addEventListener = (type, fn) => { el._listeners[type] = fn; };
    el.appendChild = (ch) => {
      el.childNodes.push(ch);
      el.firstChild = el.childNodes[0] || null;
      return ch;
    };
    el.removeChild = (ch) => {
      const idx = el.childNodes.indexOf(ch);
      if (idx !== -1) el.childNodes.splice(idx, 1);
      el.firstChild = el.childNodes[0] || null;
    };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 40, width: 200 });
    createdElements.push(el);
    return el;
  }

  const body = makeUiEl("body");
  const article = makeUiEl("article");
  const p1 = makeUiEl("p");
  const t1 = makeFakeText("First sentence here.");
  const p2 = makeUiEl("p");
  const t2 = makeFakeText("Second sentence here.");
  p1.append(t1);
  p2.append(t2);
  article.append(p1, p2);
  body.append(article);

  let hitTarget = { node: t1, offset: 2 };
  const fakeDoc = {
    contentType: "text/html",
    body,
    createElement: (tag) => makeUiEl(tag),
    caretPositionFromPoint: () => ({ offsetNode: hitTarget.node, offset: hitTarget.offset }),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    createAudioContext: () => ({
      state: "running",
      currentTime: 0,
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 2.0 }; },
      createBufferSource() {
        return { buffer: null, playbackRate: { value: 1.0 }, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }),
    sendMessage: async (msg) => {
      if (msg.type === "TTS_SYNTHESIZE") {
        synthTexts.push(msg.text);
        return { ok: true, audioBase64: fakeWavBase64, fromCache: true };
      }
      return { ok: true };
    }
  });

  // First Option+click shows "Read from here" pill without starting playback
  hitTarget = { node: t1, offset: 2 };
  const handled1 = app.handleCaptureClick({
    isTrusted: true,
    altKey: true,
    button: 0,
    clientX: 40,
    clientY: 20,
    target: p1,
    preventDefault() {},
    stopPropagation() {}
  });
  assert.equal(handled1, true);
  const pill = createdElements.find((e) => e.className === "pill");
  assert.equal(pill.style.display, "inline-flex");
  assert.equal(app.player.hasActiveSession(), false);

  // Clicking pill starts the session
  pill._listeners.click({ isTrusted: true, preventDefault() {}, stopPropagation() {} });
  await sleep(20);
  assert.equal(app.player.hasActiveSession(), true);
  assert.equal(pill.style.display, "none");
  assert.equal(synthTexts[0], "First sentence here.");

  // Next Option+click while player is active jumps straight to second sentence with no pill
  hitTarget = { node: t2, offset: 2 };
  const handled2 = app.handleCaptureClick({
    isTrusted: true,
    altKey: true,
    button: 0,
    clientX: 40,
    clientY: 60,
    target: p2,
    preventDefault() {},
    stopPropagation() {}
  });
  assert.equal(handled2, true);
  await sleep(20);
  assert.equal(pill.style.display, "none");
  assert.equal(app.player.getStateSnapshot().currentText, "Second sentence here.");
  assert.ok(synthTexts.includes("Second sentence here."));

  app.player.closeSession();
});

test("voices with > 20 produced sentences move to Favorites group at top of list", async () => {
  const groupsAt20 = core.buildVoiceGroups({ bf_emma: 20, am_adam: 5 });
  assert.equal(groupsAt20.favorites.length, 0);
  assert.equal(groupsAt20.others.length, core.VOICES.length);

  const groupsOver20 = core.buildVoiceGroups({ bf_emma: 21, am_adam: 35, af_heart: 20 });
  assert.deepEqual(groupsOver20.favorites.map((v) => v.id), ["am_adam", "bf_emma"]);
  assert.equal(groupsOver20.others.some((v) => v.id === "af_heart"), true);

  const createdElements = [];
  let latestCounts = null;

  function makeUiEl(tag) {
    const el = makeFakeElement(tag);
    el.style = {};
    el.className = "";
    el.textContent = "";
    el.value = "";
    el.label = "";
    el.disabled = false;
    el._listeners = {};
    el.firstChild = null;
    el.setAttribute = (k, v) => { el._attrs[k] = v; };
    el.addEventListener = (type, fn) => { el._listeners[type] = fn; };
    el.appendChild = (ch) => {
      el.childNodes.push(ch);
      el.firstChild = el.childNodes[0] || null;
      return ch;
    };
    el.removeChild = (ch) => {
      const idx = el.childNodes.indexOf(ch);
      if (idx !== -1) el.childNodes.splice(idx, 1);
      el.firstChild = el.childNodes[0] || null;
    };
    el.attachShadow = () => makeUiEl("shadow");
    el.getBoundingClientRect = () => ({ left: 0, width: 100 });
    createdElements.push(el);
    return el;
  }

  const fakeDoc = {
    contentType: "text/html",
    body: makeUiEl("body"),
    createElement: (tag) => makeUiEl(tag),
    addEventListener() {},
    removeEventListener() {}
  };
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWavBase64 = core.uint8ArrayToBase64(new Uint8Array([1, 2, 3, 4]));
  const app = contentMod.createContentApp({
    core,
    document: fakeDoc,
    window: fakeWin,
    initialVoice: "bf_emma",
    voiceUsageCounts: { bf_emma: 20 },
    onVoiceUsageChange: (counts) => { latestCounts = counts; },
    createAudioContext: () => ({
      state: "running",
      currentTime: 0,
      destination: {},
      async resume() {},
      async decodeAudioData() { return { duration: 2.0 }; },
      createBufferSource() {
        return { buffer: null, playbackRate: { value: 1.0 }, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }),
    sendMessage: async () => ({ ok: true, audioBase64: fakeWavBase64, fromCache: false })
  });

  app.player.startSession({
    segments: [{ index: 0, text: "Sentence twenty-one.", normalizedText: "Sentence twenty-one.", range: null }],
    startIndex: 0
  });
  await sleep(25);

  // Pause & resume on the same sentence should not double-count
  app.player.pause();
  await app.player.resume();
  await sleep(10);

  assert.equal(latestCounts.bf_emma, 21);
  const selectEl = createdElements.find((e) => e.tagName === "SELECT");
  assert.equal(selectEl.childNodes.length, 2);
  assert.equal(selectEl.childNodes[0].tagName, "OPTGROUP");
  assert.equal(selectEl.childNodes[0].label, "Favorites");
  assert.equal(selectEl.childNodes[0].childNodes[0].value, "bf_emma");
  assert.equal(selectEl.childNodes[1].tagName, "OPTGROUP");
  assert.equal(selectEl.childNodes[1].label, "All Voices");
  assert.equal(selectEl.value, "bf_emma");

  app.player.closeSession();
});
