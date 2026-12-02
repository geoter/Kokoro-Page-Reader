(function (root) {
  "use strict";

  var BASE_URL = "http://127.0.0.1:41587";
  var NATIVE_APP_ID = "com.kokoro.Kokoro-Page-Reader";
  var ACTIVE_TABS_KEY = "kokoro_active_tab_ids";
  var CLIENT_HEADER_VALUE = "safari-extension";
  var HEALTH_TIMEOUT_MS = 1500;

  function createBackgroundController(deps) {
    var options = deps || {};
    var core = options.core || root.KokoroTTS;
    var runtime = options.runtime;
    var tabs = options.tabs;
    var storage = options.storage;
    var fetchFn = options.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    var cacheStore = options.cacheStore || core.createCacheStore({ indexedDB: options.indexedDB });

    var ensureBackendPromise = null;
    var inFlightByKey = new Map();
    var activeRequestsByTab = new Map();
    var tabMutationChain = Promise.resolve();
    var memoryActiveTabIds = new Set();

    function getSessionStorage() {
      if (storage && storage.session) {
        return storage.session;
      }
      return null;
    }

    async function loadActiveTabIds() {
      var sessionArea = getSessionStorage();
      if (sessionArea && typeof sessionArea.get === "function") {
        try {
          var stored = await sessionArea.get(ACTIVE_TABS_KEY);
          var list = stored && Array.isArray(stored[ACTIVE_TABS_KEY]) ? stored[ACTIVE_TABS_KEY] : [];
          return new Set(list.filter(function (id) { return typeof id === "number"; }));
        } catch (_err) {
          return new Set(memoryActiveTabIds);
        }
      }
      return new Set(memoryActiveTabIds);
    }

    async function saveActiveTabIds(set) {
      memoryActiveTabIds = new Set(set);
      var sessionArea = getSessionStorage();
      if (sessionArea && typeof sessionArea.set === "function") {
        try {
          var payload = {};
          payload[ACTIVE_TABS_KEY] = Array.from(set);
          await sessionArea.set(payload);
        } catch (_err) {
          // Keep in-memory fallback if storage.session is unavailable.
        }
      }
    }

    async function reconcileActiveTabs(set) {
      if (!tabs || typeof tabs.query !== "function") {
        return set;
      }
      try {
        var openTabs = await tabs.query({});
        if (!Array.isArray(openTabs)) {
          return set;
        }
        var openIds = new Set();
        for (var i = 0; i < openTabs.length; i += 1) {
          if (openTabs[i] && typeof openTabs[i].id === "number") {
            openIds.add(openTabs[i].id);
          }
        }
        var filtered = new Set();
        set.forEach(function (id) {
          if (openIds.has(id)) {
            filtered.add(id);
          }
        });
        return filtered;
      } catch (_err) {
        return set;
      }
    }

    function enqueueTabMutation(fn) {
      var next = tabMutationChain.then(fn, fn);
      tabMutationChain = next.catch(function () {});
      return next;
    }

    function registerActiveTab(tabId) {
      return enqueueTabMutation(async function () {
        var set = await loadActiveTabIds();
        set.add(tabId);
        await saveActiveTabIds(set);
      });
    }

    async function postShutdown() {
      if (!fetchFn) {
        return;
      }
      try {
        await fetchFn(BASE_URL + "/shutdown", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Kokoro-Client": CLIENT_HEADER_VALUE
          },
          body: "{}"
        });
      } catch (_err) {
        // Server may already be offline.
      }
    }

    function cancelTabRequests(tabId, requestIds) {
      var tabMap = activeRequestsByTab.get(tabId);
      if (!tabMap) {
        return 0;
      }
      var cancelled = 0;
      var targetIds = Array.isArray(requestIds) ? requestIds : Array.from(tabMap.keys());
      for (var i = 0; i < targetIds.length; i += 1) {
        var reqId = targetIds[i];
        var controller = tabMap.get(reqId);
        if (controller) {
          tabMap.delete(reqId);
          controller.abort();
          cancelled += 1;
        }
      }
      if (tabMap.size === 0) {
        activeRequestsByTab.delete(tabId);
      }
      return cancelled;
    }

    function closeTabSession(tabId) {
      cancelTabRequests(tabId, null);
      return enqueueTabMutation(async function () {
        var set = await loadActiveTabIds();
        var wasActive = set.has(tabId);
        if (!wasActive) {
          return { closed: false, shutdownDispatched: false };
        }
        set.delete(tabId);
        set = await reconcileActiveTabs(set);
        await saveActiveTabIds(set);
        var shouldShutdown = set.size === 0;
        if (shouldShutdown) {
          await postShutdown();
        }
        return { closed: true, shutdownDispatched: shouldShutdown };
      });
    }

    async function checkHealth() {
      if (!fetchFn) {
        return false;
      }
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      var timer = controller
        ? setTimeout(function () { controller.abort(); }, HEALTH_TIMEOUT_MS)
        : null;
      try {
        var res = await fetchFn(BASE_URL + "/health", {
          method: "GET",
          signal: controller ? controller.signal : undefined
        });
        return Boolean(res && res.ok && res.status === 200);
      } catch (_err) {
        return false;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }

    async function ensureBackend() {
      if (ensureBackendPromise) {
        return ensureBackendPromise;
      }
      ensureBackendPromise = (async function () {
        var healthy = await checkHealth();
        if (healthy) {
          return { ok: true };
        }
        if (!runtime || typeof runtime.sendNativeMessage !== "function") {
          throw new Error("Native messaging host is unavailable");
        }
        var reply = await runtime.sendNativeMessage(NATIVE_APP_ID, { action: "ENSURE_BACKEND" });
        if (!reply || !reply.ok) {
          var reason = reply && reply.error ? reply.error : "Failed to start local Kokoro server. Open Kokoro Page Reader.app once.";
          throw new Error(reason);
        }
        return { ok: true };
      })();

      try {
        return await ensureBackendPromise;
      } finally {
        ensureBackendPromise = null;
      }
    }

    function subscribeSingleflight(cacheKey, text, voice, callerController) {
      var entry = inFlightByKey.get(cacheKey);
      if (!entry) {
        var upstreamController = typeof AbortController === "function" ? new AbortController() : null;
        var subscribers = new Set();

        var promise = (async function () {
          try {
            await ensureBackend();
            if (upstreamController && upstreamController.signal.aborted) {
              throw new Error("Aborted");
            }
            var response = await fetchFn(BASE_URL + "/tts", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Kokoro-Client": CLIENT_HEADER_VALUE
              },
              body: JSON.stringify({
                text: text,
                voice: voice
              }),
              signal: upstreamController ? upstreamController.signal : undefined
            });
            if (!response || !response.ok) {
              var msg = "Kokoro synthesis failed (" + (response ? response.status : "network") + ")";
              throw new Error(msg);
            }
            var audioBuffer = await response.arrayBuffer();
            await cacheStore.put(cacheKey, audioBuffer, "audio/wav").catch(function () {
              return false;
            });
            return {
              audioBytes: audioBuffer,
              mimeType: "audio/wav"
            };
          } finally {
            inFlightByKey.delete(cacheKey);
          }
        })();

        entry = {
          promise: promise,
          subscribers: subscribers,
          upstreamController: upstreamController
        };
        inFlightByKey.set(cacheKey, entry);
      }

      if (callerController) {
        entry.subscribers.add(callerController);
        callerController.signal.addEventListener("abort", function () {
          entry.subscribers.delete(callerController);
          if (entry.subscribers.size === 0 && entry.upstreamController) {
            entry.upstreamController.abort();
            inFlightByKey.delete(cacheKey);
          }
        }, { once: true });
      }

      return entry.promise;
    }

    async function handleSynthesize(message, tabId) {
      var rawText = message && typeof message.text === "string" ? message.text : "";
      var normalizedText = core.normalizeText(rawText);
      if (!normalizedText || core.isPunctuationOrWhitespaceOnly(normalizedText)) {
        return { ok: false, error: "Nothing readable to synthesize" };
      }
      if (normalizedText.length > 500) {
        return { ok: false, error: "Sentence exceeds maximum length" };
      }

      var voice = message && typeof message.voice === "string" && message.voice
        ? message.voice
        : core.DEFAULT_VOICE;
      if (!core.isValidVoiceId(voice)) {
        return { ok: false, error: "Unsupported voice" };
      }

      await registerActiveTab(tabId);

      var cacheKey = await core.deriveCacheKey(normalizedText, voice);
      var cached = await cacheStore.get(cacheKey);
      if (cached && cached.audioBytes) {
        return {
          ok: true,
          fromCache: true,
          mimeType: cached.mimeType || "audio/wav",
          audioBase64: core.uint8ArrayToBase64(new Uint8Array(cached.audioBytes))
        };
      }

      var requestId = message && message.requestId ? String(message.requestId) : String(Date.now() + "-" + Math.random());
      var callerController = typeof AbortController === "function" ? new AbortController() : null;
      if (callerController) {
        var tabMap = activeRequestsByTab.get(tabId);
        if (!tabMap) {
          tabMap = new Map();
          activeRequestsByTab.set(tabId, tabMap);
        }
        tabMap.set(requestId, callerController);
      }

      try {
        var result = await subscribeSingleflight(cacheKey, normalizedText, voice, callerController);
        if (callerController && callerController.signal.aborted) {
          return { ok: false, aborted: true, error: "Cancelled" };
        }
        return {
          ok: true,
          fromCache: false,
          mimeType: result.mimeType || "audio/wav",
          audioBase64: core.uint8ArrayToBase64(new Uint8Array(result.audioBytes))
        };
      } catch (err) {
        if ((callerController && callerController.signal.aborted) || (err && err.name === "AbortError")) {
          return { ok: false, aborted: true, error: "Cancelled" };
        }
        return {
          ok: false,
          error: err && err.message ? err.message : "Synthesis failed"
        };
      } finally {
        var map = activeRequestsByTab.get(tabId);
        if (map) {
          map.delete(requestId);
          if (map.size === 0) {
            activeRequestsByTab.delete(tabId);
          }
        }
      }
    }

    function isAuthorizedSender(sender) {
      if (!sender || !runtime) {
        return false;
      }
      if (sender.id !== runtime.id) {
        return false;
      }
      if (!sender.tab || typeof sender.tab.id !== "number") {
        return false;
      }
      if (sender.frameId !== 0) {
        return false;
      }
      return true;
    }

    async function handleMessage(message, sender) {
      if (!isAuthorizedSender(sender)) {
        return { ok: false, error: "Unauthorized sender" };
      }

      var tabId = sender.tab.id;
      var msgType = message && message.type;

      if (msgType === "TTS_SYNTHESIZE") {
        return handleSynthesize(message, tabId);
      }

      if (msgType === "TTS_CANCEL") {
        var ids = Array.isArray(message.requestIds)
          ? message.requestIds.map(String)
          : (message.requestId ? [String(message.requestId)] : null);
        var count = cancelTabRequests(tabId, message.all ? null : ids);
        return { ok: true, cancelled: count };
      }

      if (msgType === "SESSION_CLOSE") {
        var closedResult = await closeTabSession(tabId);
        return Object.assign({ ok: true }, closedResult);
      }

      return { ok: false, error: "Unknown message type" };
    }

    function attachListeners() {
      if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === "function") {
        runtime.onMessage.addListener(function (message, sender) {
          return handleMessage(message, sender);
        });
      }
      if (tabs && tabs.onRemoved && typeof tabs.onRemoved.addListener === "function") {
        tabs.onRemoved.addListener(function (tabId) {
          closeTabSession(tabId);
        });
      }
    }

    return {
      isAuthorizedSender: isAuthorizedSender,
      handleMessage: handleMessage,
      closeTabSession: closeTabSession,
      ensureBackend: ensureBackend,
      attachListeners: attachListeners
    };
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    createBackgroundController: createBackgroundController
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }

  var extApi = typeof browser !== "undefined" ? browser : (typeof chrome !== "undefined" ? chrome : null);
  if (extApi && extApi.runtime && extApi.runtime.onMessage) {
    var controller = createBackgroundController({
      core: root.KokoroTTS,
      runtime: extApi.runtime,
      tabs: extApi.tabs,
      storage: extApi.storage
    });
    controller.attachListeners();
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
