(function (root) {
  "use strict";

  var SKIP_DEBOUNCE_MS = 180;

  function createPlayerController(deps) {
    var options = deps || {};
    var core = options.core || root.KokoroTTS;
    var sendMessage = options.sendMessage;
    var createAudioContext = options.createAudioContext || function () {
      var Ctx = typeof AudioContext !== "undefined" ? AudioContext : (typeof webkitAudioContext !== "undefined" ? webkitAudioContext : null);
      return Ctx ? new Ctx() : null;
    };
    var onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : function () {};
    var onHighlightChange = typeof options.onHighlightChange === "function" ? options.onHighlightChange : function () {};
    var onVoiceChange = typeof options.onVoiceChange === "function" ? options.onVoiceChange : function () {};
    var onVoiceSentence = typeof options.onVoiceSentence === "function" ? options.onVoiceSentence : function () {};
    var setTimer = options.setTimeout || setTimeout;
    var clearTimer = options.clearTimeout || clearTimeout;

    var audioCtx = null;
    var activeSource = null;
    var activePlayToken = 0;
    var sessionGeneration = 0;
    var hasActiveSession = false;

    var segments = [];
    var currentIndex = 0;
    var status = "idle";
    var badgeText = "";
    var errorMessage = "";
    var fromCache = false;

    var decodedBuffers = new Map();
    var inflightRequests = new Map();
    var countedIndicesForVoice = new Set();
    var pendingDebounceTimer = null;
    var durationsByIndex = {};
    var totalDecodedDurationSec = 0;
    var totalDecodedChars = 0;

    var currentBuffer = null;
    var playbackStartAudioTime = 0;
    var playbackStartOffsetSec = 0;
    var pausedOffsetSec = 0;
    var playbackRate = typeof core.DEFAULT_PLAYBACK_RATE === "number" ? core.DEFAULT_PLAYBACK_RATE : 1.0;
    var voice = typeof core.isValidVoiceId === "function" && core.isValidVoiceId(options.initialVoice)
      ? options.initialVoice
      : core.DEFAULT_VOICE;
    var requestSeq = 0;

    function unlockAudio() {
      if (!audioCtx) {
        audioCtx = createAudioContext();
      }
      if (audioCtx && audioCtx.state !== "running" && typeof audioCtx.resume === "function") {
        try {
          var p = audioCtx.resume();
          if (p && typeof p.catch === "function") {
            p.catch(function () {});
          }
        } catch (_err) {
          // Ignore synchronous resume errors; playback awaits resume().
        }
      }
      return audioCtx;
    }

    async function ensureAudioRunning() {
      var ctx = unlockAudio();
      if (!ctx) {
        throw new Error("Web Audio API is unavailable on this page");
      }
      if (ctx.state !== "running" && typeof ctx.resume === "function") {
        await ctx.resume();
      }
      return ctx;
    }

    function stopCurrentSource() {
      activePlayToken += 1;
      if (activeSource) {
        try {
          activeSource.onended = null;
          activeSource.stop(0);
        } catch (_err) {
          // Ignore if source already stopped.
        }
        try {
          if (typeof activeSource.disconnect === "function") {
            activeSource.disconnect();
          }
        } catch (_err2) {
          // Ignore disconnect errors.
        }
        activeSource = null;
      }
    }

    function clearPendingDebounce() {
      if (pendingDebounceTimer !== null) {
        clearTimer(pendingDebounceTimer);
        pendingDebounceTimer = null;
      }
    }

    function cancelAllInflightRequests() {
      if (inflightRequests.size === 0) {
        return;
      }
      var ids = Array.from(inflightRequests.values());
      inflightRequests.clear();
      if (typeof sendMessage === "function") {
        try {
          var res = sendMessage({
            type: "TTS_CANCEL",
            requestIds: ids,
            all: true
          });
          if (res && typeof res.catch === "function") {
            res.catch(function () {});
          }
        } catch (_err) {
          // Ignore IPC cancel failures.
        }
      }
    }

    function cancelRequestsExcept(keepIndices) {
      var toCancel = [];
      inflightRequests.forEach(function (reqId, idx) {
        if (!keepIndices.has(idx)) {
          toCancel.push(reqId);
          inflightRequests.delete(idx);
        }
      });
      if (toCancel.length > 0 && typeof sendMessage === "function") {
        try {
          var res = sendMessage({
            type: "TTS_CANCEL",
            requestIds: toCancel
          });
          if (res && typeof res.catch === "function") {
            res.catch(function () {});
          }
        } catch (_err) {
          // Ignore IPC cancel failures.
        }
      }
    }

    function currentPlaybackOffsetSec() {
      if (status === "playing" && currentBuffer && audioCtx) {
        var elapsed = Math.max(0, audioCtx.currentTime - playbackStartAudioTime) * playbackRate;
        return Math.min(currentBuffer.duration, playbackStartOffsetSec + elapsed);
      }
      if (currentBuffer) {
        return Math.min(currentBuffer.duration, pausedOffsetSec);
      }
      return 0;
    }

    function getStateSnapshot() {
      var offset = currentPlaybackOffsetSec();
      var timing = core.computeReadingTime({
        segments: segments,
        durationsByIndex: durationsByIndex,
        currentIndex: currentIndex,
        currentOffsetSec: offset,
        totalDecodedDurationSec: totalDecodedDurationSec,
        totalDecodedChars: totalDecodedChars,
        playbackRate: playbackRate
      });
      var currentSegDuration = currentBuffer
        ? currentBuffer.duration
        : (durationsByIndex[currentIndex] || 0);

      return {
        hasActiveSession: hasActiveSession,
        status: status,
        currentIndex: currentIndex,
        totalCount: segments.length,
        currentText: segments[currentIndex] ? segments[currentIndex].text : "",
        currentOffsetSec: offset,
        currentDurationSec: currentSegDuration,
        playbackRate: playbackRate,
        voice: voice,
        elapsedSec: timing.elapsedSec,
        remainingSec: timing.remainingSec,
        totalSec: timing.totalSec,
        fromCache: fromCache,
        badgeText: badgeText,
        errorMessage: errorMessage
      };
    }

    function emitState() {
      onStateChange(getStateSnapshot());
    }

    function emitHighlight() {
      var seg = segments[currentIndex];
      onHighlightChange(seg ? seg.range : null, currentIndex, segments.length);
    }

    function recordDecodedDuration(index, buffer) {
      if (!buffer || typeof buffer.duration !== "number" || buffer.duration <= 0) {
        return;
      }
      if (typeof durationsByIndex[index] === "number") {
        return;
      }
      durationsByIndex[index] = buffer.duration;
      totalDecodedDurationSec += buffer.duration;
      var seg = segments[index];
      totalDecodedChars += seg && seg.normalizedText ? seg.normalizedText.length : 0;
    }

    async function fetchAndDecodeSentence(index, gen) {
      if (decodedBuffers.has(index)) {
        return decodedBuffers.get(index);
      }
      var seg = segments[index];
      if (!seg) {
        throw new Error("Invalid sentence index");
      }

      requestSeq += 1;
      var reqId = "req-" + gen + "-" + index + "-" + requestSeq;
      inflightRequests.set(index, reqId);

      try {
        var response = await sendMessage({
          type: "TTS_SYNTHESIZE",
          text: seg.text,
          voice: voice,
          requestId: reqId
        });

        if (gen !== sessionGeneration || !hasActiveSession) {
          return null;
        }
        if (!response || !response.ok) {
          if (response && response.aborted) {
            return null;
          }
          throw new Error((response && response.error) || "Kokoro synthesis failed");
        }

        var ctx = await ensureAudioRunning();
        var bytes = core.base64ToUint8Array(response.audioBase64);
        var clonedBuffer = bytes.slice().buffer;
        var audioBuffer = await ctx.decodeAudioData(clonedBuffer);

        if (gen !== sessionGeneration || !hasActiveSession) {
          return null;
        }

        var entry = {
          buffer: audioBuffer,
          fromCache: Boolean(response.fromCache)
        };
        decodedBuffers.set(index, entry);
        recordDecodedDuration(index, audioBuffer);
        return entry;
      } finally {
        if (inflightRequests.get(index) === reqId) {
          inflightRequests.delete(index);
        }
      }
    }

    function prefetchNext(index, gen) {
      var nextIndex = index + 1;
      if (nextIndex >= segments.length) {
        return;
      }
      if (decodedBuffers.has(nextIndex) || inflightRequests.has(nextIndex)) {
        return;
      }
      fetchAndDecodeSentence(nextIndex, gen).catch(function () {
        // Prefetch errors are non-fatal until playback reaches nextIndex.
      });
    }

    function startBufferPlayback(index, entry, offsetSec, gen) {
      if (!audioCtx || !entry || !entry.buffer || gen !== sessionGeneration || !hasActiveSession) {
        return;
      }
      stopCurrentSource();
      var token = activePlayToken;
      var source = audioCtx.createBufferSource();
      source.buffer = entry.buffer;
      if (source.playbackRate && typeof source.playbackRate.value === "number") {
        source.playbackRate.value = playbackRate;
      }
      source.connect(audioCtx.destination);

      var clampedOffset = Math.max(0, Math.min(entry.buffer.duration, offsetSec || 0));
      currentBuffer = entry.buffer;
      fromCache = Boolean(entry.fromCache);
      badgeText = entry.fromCache ? "Cached" : "Local Kokoro";
      errorMessage = "";
      status = "playing";
      playbackStartOffsetSec = clampedOffset;
      pausedOffsetSec = clampedOffset;
      playbackStartAudioTime = audioCtx.currentTime;
      activeSource = source;

      source.onended = function () {
        if (token !== activePlayToken || gen !== sessionGeneration || !hasActiveSession || status !== "playing") {
          return;
        }
        activeSource = null;
        if (currentIndex + 1 < segments.length) {
          currentIndex += 1;
          currentBuffer = null;
          pausedOffsetSec = 0;
          playIndex(currentIndex, { debounce: false });
        } else {
          status = "ended";
          pausedOffsetSec = entry.buffer.duration;
          emitState();
        }
      };

      source.start(0, clampedOffset);
      if (!countedIndicesForVoice.has(index)) {
        countedIndicesForVoice.add(index);
        onVoiceSentence(voice);
      }
      emitHighlight();
      emitState();
      prefetchNext(index, gen);
    }

    async function playIndex(index, playOptions) {
      var opts = playOptions || {};
      var gen = sessionGeneration;
      if (!hasActiveSession || index < 0 || index >= segments.length) {
        return;
      }

      clearPendingDebounce();
      stopCurrentSource();
      currentIndex = index;
      currentBuffer = null;
      pausedOffsetSec = 0;
      errorMessage = "";

      var keep = new Set([index]);
      cancelRequestsExcept(keep);

      emitHighlight();

      var cachedEntry = decodedBuffers.get(index);
      if (cachedEntry) {
        try {
          await ensureAudioRunning();
          if (gen !== sessionGeneration || !hasActiveSession || currentIndex !== index) {
            return;
          }
          startBufferPlayback(index, cachedEntry, 0, gen);
        } catch (err) {
          status = "error";
          badgeText = "Audio blocked";
          errorMessage = err && err.message ? err.message : "Failed to play audio";
          emitState();
        }
        return;
      }

      status = "loading";
      badgeText = "Synthesizing\u2026";
      emitState();

      var warmupTimer = setTimer(function () {
        if (gen === sessionGeneration && hasActiveSession && currentIndex === index && status === "loading") {
          badgeText = "Starting Kokoro\u2026";
          emitState();
        }
      }, 800);

      var runLoad = async function () {
        try {
          var entry = await fetchAndDecodeSentence(index, gen);
          clearTimer(warmupTimer);
          if (!entry || gen !== sessionGeneration || !hasActiveSession || currentIndex !== index) {
            return;
          }
          await ensureAudioRunning();
          if (gen !== sessionGeneration || !hasActiveSession || currentIndex !== index) {
            return;
          }
          startBufferPlayback(index, entry, 0, gen);
        } catch (err) {
          clearTimer(warmupTimer);
          if (gen !== sessionGeneration || !hasActiveSession) {
            return;
          }
          status = "error";
          badgeText = "Error";
          errorMessage = err && err.message ? err.message : "Kokoro synthesis failed";
          emitState();
        }
      };

      if (opts.debounce) {
        pendingDebounceTimer = setTimer(function () {
          pendingDebounceTimer = null;
          if (gen === sessionGeneration && hasActiveSession && currentIndex === index) {
            runLoad();
          }
        }, SKIP_DEBOUNCE_MS);
      } else {
        await runLoad();
      }
    }

    function startSession(extractionResult) {
      var list = extractionResult && Array.isArray(extractionResult.segments) ? extractionResult.segments : [];
      if (list.length === 0) {
        return { started: false, reason: "empty" };
      }

      unlockAudio();
      clearPendingDebounce();
      cancelAllInflightRequests();
      stopCurrentSource();

      sessionGeneration += 1;
      hasActiveSession = true;
      segments = list;
      var rawStart = typeof extractionResult.startIndex === "number" ? extractionResult.startIndex : 0;
      currentIndex = Math.max(0, Math.min(segments.length - 1, rawStart));
      decodedBuffers.clear();
      countedIndicesForVoice.clear();
      durationsByIndex = {};
      totalDecodedDurationSec = 0;
      totalDecodedChars = 0;
      currentBuffer = null;
      pausedOffsetSec = 0;
      errorMessage = "";

      playIndex(currentIndex, { debounce: false });
      return { started: true, count: segments.length, startIndex: currentIndex };
    }

    function pause() {
      if (!hasActiveSession || status !== "playing") {
        return;
      }
      pausedOffsetSec = currentPlaybackOffsetSec();
      stopCurrentSource();
      status = "paused";
      emitState();
    }

    async function resume() {
      if (!hasActiveSession) {
        return;
      }
      if (status === "ended" && currentBuffer) {
        await ensureAudioRunning();
        startBufferPlayback(currentIndex, { buffer: currentBuffer, fromCache: fromCache }, 0, sessionGeneration);
        return;
      }
      if (status !== "paused") {
        return;
      }
      var entry = decodedBuffers.get(currentIndex) || (currentBuffer ? { buffer: currentBuffer, fromCache: fromCache } : null);
      if (!entry) {
        await playIndex(currentIndex, { debounce: false });
        return;
      }
      await ensureAudioRunning();
      if (!hasActiveSession) {
        return;
      }
      startBufferPlayback(currentIndex, entry, pausedOffsetSec, sessionGeneration);
    }

    function togglePlayPause() {
      if (status === "playing") {
        pause();
      } else if (status === "paused" || status === "ended") {
        resume();
      } else if (status === "error") {
        playIndex(currentIndex, { debounce: false });
      }
    }

    function next() {
      if (!hasActiveSession || currentIndex + 1 >= segments.length) {
        return;
      }
      playIndex(currentIndex + 1, { debounce: true });
    }

    function prev() {
      if (!hasActiveSession) {
        return;
      }
      if (currentIndex > 0) {
        playIndex(currentIndex - 1, { debounce: true });
      } else {
        seekWithinSentence(0);
      }
    }

    function seekToSentence(index) {
      if (!hasActiveSession || segments.length === 0) {
        return;
      }
      var clamped = Math.max(0, Math.min(segments.length - 1, index));
      playIndex(clamped, { debounce: true });
    }

    async function seekWithinSentence(fractionOrSeconds, isFraction) {
      if (!hasActiveSession || !currentBuffer) {
        return;
      }
      var duration = currentBuffer.duration || 0;
      var targetSec = isFraction
        ? Math.max(0, Math.min(1, fractionOrSeconds)) * duration
        : fractionOrSeconds;
      var clamped = Math.max(0, Math.min(Math.max(0, duration - 0.05), targetSec));
      var wasPlaying = status === "playing";

      stopCurrentSource();
      pausedOffsetSec = clamped;
      playbackStartOffsetSec = clamped;

      if (wasPlaying) {
        await ensureAudioRunning();
        if (!hasActiveSession) {
          return;
        }
        startBufferPlayback(currentIndex, { buffer: currentBuffer, fromCache: fromCache }, clamped, sessionGeneration);
      } else {
        status = "paused";
        emitState();
      }
    }

    function closeSession() {
      if (!hasActiveSession) {
        return false;
      }
      hasActiveSession = false;
      sessionGeneration += 1;
      clearPendingDebounce();
      cancelAllInflightRequests();
      stopCurrentSource();
      decodedBuffers.clear();
      segments = [];
      currentIndex = 0;
      currentBuffer = null;
      pausedOffsetSec = 0;
      status = "idle";
      badgeText = "";
      errorMessage = "";
      onHighlightChange(null, -1, 0);
      emitState();

      if (typeof sendMessage === "function") {
        try {
          var p = sendMessage({ type: "SESSION_CLOSE" });
          if (p && typeof p.catch === "function") {
            p.catch(function () {});
          }
        } catch (_err) {
          // Ignore close send failures on page unload.
        }
      }
      return true;
    }

    function setPlaybackRate(nextRate) {
      var minRate = typeof core.MIN_PLAYBACK_RATE === "number" ? core.MIN_PLAYBACK_RATE : 0.75;
      var maxRate = typeof core.MAX_PLAYBACK_RATE === "number" ? core.MAX_PLAYBACK_RATE : 2.0;
      if (typeof nextRate !== "number" || !isFinite(nextRate)) {
        return playbackRate;
      }
      var clamped = Math.round(Math.max(minRate, Math.min(maxRate, nextRate)) * 100) / 100;
      if (status === "playing" && currentBuffer && audioCtx) {
        var offsetNow = currentPlaybackOffsetSec();
        playbackStartOffsetSec = offsetNow;
        pausedOffsetSec = offsetNow;
        playbackStartAudioTime = audioCtx.currentTime;
      }
      playbackRate = clamped;
      if (activeSource && activeSource.playbackRate && typeof activeSource.playbackRate.value === "number") {
        activeSource.playbackRate.value = playbackRate;
      }
      if (hasActiveSession) {
        emitState();
      }
      return playbackRate;
    }

    function slower() {
      var presets = Array.isArray(core.SPEED_PRESETS) ? core.SPEED_PRESETS : [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];
      for (var i = presets.length - 1; i >= 0; i -= 1) {
        if (presets[i] < playbackRate - 0.001) {
          return setPlaybackRate(presets[i]);
        }
      }
      return setPlaybackRate(presets[0]);
    }

    function faster() {
      var presets = Array.isArray(core.SPEED_PRESETS) ? core.SPEED_PRESETS : [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];
      for (var i = 0; i < presets.length; i += 1) {
        if (presets[i] > playbackRate + 0.001) {
          return setPlaybackRate(presets[i]);
        }
      }
      return setPlaybackRate(presets[presets.length - 1]);
    }

    function setVoice(nextVoice) {
      var valid = typeof core.isValidVoiceId === "function"
        ? core.isValidVoiceId(nextVoice)
        : nextVoice === core.DEFAULT_VOICE;
      if (!valid || nextVoice === voice) {
        return voice;
      }
      var wasPlayingOrLoading = status === "playing" || status === "loading";
      voice = nextVoice;
      clearPendingDebounce();
      cancelAllInflightRequests();
      stopCurrentSource();
      decodedBuffers.clear();
      countedIndicesForVoice.clear();
      durationsByIndex = {};
      totalDecodedDurationSec = 0;
      totalDecodedChars = 0;
      currentBuffer = null;
      pausedOffsetSec = 0;
      onVoiceChange(voice);

      if (hasActiveSession) {
        if (wasPlayingOrLoading) {
          playIndex(currentIndex, { debounce: false });
        } else {
          emitState();
        }
      }
      return voice;
    }

    return {
      unlockAudio: unlockAudio,
      startSession: startSession,
      pause: pause,
      resume: resume,
      togglePlayPause: togglePlayPause,
      next: next,
      prev: prev,
      seekToSentence: seekToSentence,
      seekWithinSentence: seekWithinSentence,
      setPlaybackRate: setPlaybackRate,
      slower: slower,
      faster: faster,
      setVoice: setVoice,
      closeSession: closeSession,
      getStateSnapshot: getStateSnapshot,
      hasActiveSession: function () { return hasActiveSession; }
    };
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    SKIP_DEBOUNCE_MS: SKIP_DEBOUNCE_MS,
    createPlayerController: createPlayerController
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
