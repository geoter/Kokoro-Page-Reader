(function (root) {
  "use strict";

  var DEFAULT_VOICE = "af_heart";
  var VOICE_ID_PATTERN = /^[ab][fm]_[a-z]+$/;
  var VOICES = [
    { id: "af_heart", label: "Heart (US \u00b7 F)" },
    { id: "af_bella", label: "Bella (US \u00b7 F)" },
    { id: "af_nicole", label: "Nicole (US \u00b7 F)" },
    { id: "af_sarah", label: "Sarah (US \u00b7 F)" },
    { id: "af_sky", label: "Sky (US \u00b7 F)" },
    { id: "af_alloy", label: "Alloy (US \u00b7 F)" },
    { id: "af_aoede", label: "Aoede (US \u00b7 F)" },
    { id: "af_jessica", label: "Jessica (US \u00b7 F)" },
    { id: "af_kore", label: "Kore (US \u00b7 F)" },
    { id: "af_nova", label: "Nova (US \u00b7 F)" },
    { id: "af_river", label: "River (US \u00b7 F)" },
    { id: "am_adam", label: "Adam (US \u00b7 M)" },
    { id: "am_michael", label: "Michael (US \u00b7 M)" },
    { id: "am_echo", label: "Echo (US \u00b7 M)" },
    { id: "am_eric", label: "Eric (US \u00b7 M)" },
    { id: "am_fenrir", label: "Fenrir (US \u00b7 M)" },
    { id: "am_liam", label: "Liam (US \u00b7 M)" },
    { id: "am_onyx", label: "Onyx (US \u00b7 M)" },
    { id: "am_puck", label: "Puck (US \u00b7 M)" },
    { id: "am_santa", label: "Santa (US \u00b7 M)" },
    { id: "bf_emma", label: "Emma (UK \u00b7 F)" },
    { id: "bf_alice", label: "Alice (UK \u00b7 F)" },
    { id: "bf_isabella", label: "Isabella (UK \u00b7 F)" },
    { id: "bf_lily", label: "Lily (UK \u00b7 F)" },
    { id: "bm_george", label: "George (UK \u00b7 M)" },
    { id: "bm_lewis", label: "Lewis (UK \u00b7 M)" },
    { id: "bm_daniel", label: "Daniel (UK \u00b7 M)" },
    { id: "bm_fable", label: "Fable (UK \u00b7 M)" }
  ];

  function isValidVoiceId(voice) {
    return typeof voice === "string" && VOICE_ID_PATTERN.test(voice);
  }
  var FAVORITE_VOICE_THRESHOLD = 20;

  function buildVoiceGroups(usageCounts, catalog, threshold) {
    var counts = usageCounts && typeof usageCounts === "object" ? usageCounts : {};
    var list = Array.isArray(catalog) ? catalog : VOICES;
    var limit = typeof threshold === "number" ? threshold : FAVORITE_VOICE_THRESHOLD;

    var favorites = [];
    var others = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      var count = Number(counts[item.id]) || 0;
      if (count > limit) {
        favorites.push({ item: item, count: count, order: i });
      } else {
        others.push(item);
      }
    }
    favorites.sort(function (a, b) {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.order - b.order;
    });
    return {
      favorites: favorites.map(function (entry) { return entry.item; }),
      others: others
    };
  }
  var MAX_CHUNK_CHARS = 350;
  var CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  var PRIOR_CHARS_PER_SEC = 15;
  var PRIOR_WEIGHT_CHARS = 60;
  var DEFAULT_PLAYBACK_RATE = 1.0;
  var MIN_PLAYBACK_RATE = 0.75;
  var MAX_PLAYBACK_RATE = 2.0;
  var SPEED_PRESETS = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

  var ALWAYS_MERGE_ABBR_RE = /(?:^|[\s("'\u201C\u2018])(?:Dr|Mr|Mrs|Ms|Prof|Rev|Hon|Pres|Gov|Sen|Rep|Gen|Col|Lt|Sgt|Capt|Maj|Sr|Jr|St|Mt|Ft|Fig|No|Vol|Ch|Sec|pp|vs|approx|ca|al|e\.g|i\.e|Jan|Feb|Mar|Apr|Aug|Sep|Sept|Oct|Nov|Dec|[A-Z])\.$/i;
  var LOWERCASE_MERGE_ABBR_RE = /(?:^|[\s("'\u201C\u2018])(?:U\.S|U\.K|U\.N|Ph\.D|M\.D|B\.A|M\.A|etc|Inc|Ltd|Corp|Co|a\.m|p\.m)\.$/i;
  var STARTS_LOWERCASE_RE = /^\s*[a-z]/;
  var HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

  function normalizeText(text) {
    if (typeof text !== "string") {
      return "";
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function isPunctuationOrWhitespaceOnly(text) {
    if (typeof text !== "string") {
      return true;
    }
    return !HAS_LETTER_OR_DIGIT_RE.test(text);
  }

  function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
  }

  function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  function clampCodepointEnd(text, start, targetEnd) {
    var end = Math.min(text.length, targetEnd);
    if (end > start && end < text.length) {
      if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
        end -= 1;
      }
    }
    if (end <= start && start < text.length) {
      end = isHighSurrogate(text.charCodeAt(start)) && start + 1 < text.length && isLowSurrogate(text.charCodeAt(start + 1))
        ? start + 2
        : start + 1;
    }
    return end;
  }

  function findSplitIndex(text, start, maxEnd) {
    var minSplit = start + Math.floor((maxEnd - start) * 0.4);
    var clauseChars = ";:,\u2014\u2013-\u3001\uff0c";
    for (var i = maxEnd - 1; i >= minSplit; i -= 1) {
      var ch = text.charAt(i);
      if (clauseChars.indexOf(ch) !== -1) {
        var after = i + 1;
        if (after < text.length && /\s/.test(text.charAt(after))) {
          return clampCodepointEnd(text, start, after);
        }
        return clampCodepointEnd(text, start, after);
      }
    }
    for (var j = maxEnd; j > start; j -= 1) {
      if (j < text.length && /\s/.test(text.charAt(j))) {
        return clampCodepointEnd(text, start, j);
      }
    }
    return clampCodepointEnd(text, start, maxEnd);
  }

  function splitSpanIntoChunks(rawText, spanStart, spanEnd, maxChars) {
    var limit = typeof maxChars === "number" && maxChars > 0 ? maxChars : MAX_CHUNK_CHARS;
    var chunks = [];
    var cursor = spanStart;

    while (cursor < spanEnd) {
      while (cursor < spanEnd && /\s/.test(rawText.charAt(cursor))) {
        cursor += 1;
      }
      if (cursor >= spanEnd) {
        break;
      }

      var remainingEnd = spanEnd;
      while (remainingEnd > cursor && /\s/.test(rawText.charAt(remainingEnd - 1))) {
        remainingEnd -= 1;
      }
      if (cursor >= remainingEnd) {
        break;
      }

      var sliceText = rawText.slice(cursor, remainingEnd);
      var normalizedRemaining = normalizeText(sliceText);
      if (!normalizedRemaining || isPunctuationOrWhitespaceOnly(normalizedRemaining)) {
        break;
      }

      if (normalizedRemaining.length <= limit) {
        chunks.push({
          text: normalizedRemaining,
          start: cursor,
          end: remainingEnd
        });
        break;
      }

      var maxRawEnd = clampCodepointEnd(rawText, cursor, cursor + limit);
      var splitAt = findSplitIndex(rawText, cursor, maxRawEnd);
      var chunkEnd = splitAt;
      while (chunkEnd > cursor && /\s/.test(rawText.charAt(chunkEnd - 1))) {
        chunkEnd -= 1;
      }
      if (chunkEnd <= cursor) {
        chunkEnd = maxRawEnd;
      }

      var pieceNormalized = normalizeText(rawText.slice(cursor, chunkEnd));
      while (pieceNormalized.length > limit && chunkEnd > cursor + 1) {
        chunkEnd = clampCodepointEnd(rawText, cursor, chunkEnd - 1);
        pieceNormalized = normalizeText(rawText.slice(cursor, chunkEnd));
      }

      if (pieceNormalized && !isPunctuationOrWhitespaceOnly(pieceNormalized)) {
        chunks.push({
          text: pieceNormalized,
          start: cursor,
          end: chunkEnd
        });
      }
      cursor = Math.max(chunkEnd, cursor + 1);
    }

    return chunks;
  }

  function splitIntoChunks(text, maxChars) {
    var normalized = normalizeText(text);
    if (!normalized || isPunctuationOrWhitespaceOnly(normalized)) {
      return [];
    }
    return splitSpanIntoChunks(normalized, 0, normalized.length, maxChars).map(function (c) {
      return c.text;
    });
  }

  function rawSentenceSegments(text) {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      var segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
      var result = [];
      var iter = segmenter.segment(text);
      for (var item of iter) {
        result.push({
          segment: item.segment,
          index: item.index
        });
      }
      return result;
    }

    var fallback = [];
    var regex = /[^.!?。！？]+(?:[.!?。！？]+|$)/g;
    var match;
    while ((match = regex.exec(text)) !== null) {
      fallback.push({
        segment: match[0],
        index: match.index
      });
    }
    return fallback;
  }

  function shouldMergeAbbreviation(currentTrimmed, nextRaw) {
    if (!currentTrimmed || !nextRaw) {
      return false;
    }
    if (ALWAYS_MERGE_ABBR_RE.test(currentTrimmed)) {
      return true;
    }
    if (LOWERCASE_MERGE_ABBR_RE.test(currentTrimmed) && STARTS_LOWERCASE_RE.test(nextRaw)) {
      return true;
    }
    return false;
  }

  function segmentTextWithSpans(rawText, maxChars) {
    if (typeof rawText !== "string" || !rawText) {
      return [];
    }
    var rawSegs = rawSentenceSegments(rawText);
    if (rawSegs.length === 0) {
      return [];
    }

    var merged = [];
    for (var i = 0; i < rawSegs.length; i += 1) {
      var seg = rawSegs[i];
      var segStart = seg.index;
      var segEnd = seg.index + seg.segment.length;
      if (merged.length > 0) {
        var prev = merged[merged.length - 1];
        var prevTrimmed = rawText.slice(prev.start, prev.end).trimEnd();
        if (shouldMergeAbbreviation(prevTrimmed, seg.segment)) {
          prev.end = segEnd;
          continue;
        }
      }
      merged.push({ start: segStart, end: segEnd });
    }

    var output = [];
    for (var j = 0; j < merged.length; j += 1) {
      var span = merged[j];
      var subChunks = splitSpanIntoChunks(rawText, span.start, span.end, maxChars);
      for (var k = 0; k < subChunks.length; k += 1) {
        output.push(subChunks[k]);
      }
    }
    return output;
  }

  function segmentBlockText(text, maxChars) {
    var normalized = normalizeText(text);
    if (!normalized) {
      return [];
    }
    return segmentTextWithSpans(normalized, maxChars).map(function (c) {
      return c.text;
    });
  }

  function uint8ArrayToBase64(bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
      return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString("base64");
    }
    var chunkSize = 0x8000;
    var parts = [];
    for (var i = 0; i < arr.length; i += chunkSize) {
      var slice = arr.subarray(i, Math.min(arr.length, i + chunkSize));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }

  function base64ToUint8Array(base64) {
    if (typeof base64 !== "string" || !base64) {
      return new Uint8Array(0);
    }
    if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
      var buf = Buffer.from(base64, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    var binary = atob(base64);
    var out = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  function bytesToHex(bytes) {
    var hex = "";
    for (var i = 0; i < bytes.length; i += 1) {
      var b = bytes[i].toString(16);
      hex += b.length === 1 ? "0" + b : b;
    }
    return hex;
  }

  async function sha256Hex(input) {
    var text = typeof input === "string" ? input : String(input || "");
    if (root.crypto && root.crypto.subtle && typeof root.crypto.subtle.digest === "function") {
      var encoded = new TextEncoder().encode(text);
      var digest = await root.crypto.subtle.digest("SHA-256", encoded);
      return bytesToHex(new Uint8Array(digest));
    }
    if (typeof require === "function") {
      var nodeCrypto = require("crypto");
      return nodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
    }
    throw new Error("SHA-256 is not available in this environment");
  }

  async function deriveCacheKey(text, voice) {
    var resolvedVoice = typeof voice === "string" && voice ? voice : DEFAULT_VOICE;
    var normalized = normalizeText(text);
    return sha256Hex(resolvedVoice + "\0" + normalized);
  }

  function estimateSpeechRate(totalDecodedDurationSec, totalDecodedChars, priorRate) {
    var prior = typeof priorRate === "number" && priorRate > 0 ? priorRate : PRIOR_CHARS_PER_SEC;
    var chars = typeof totalDecodedChars === "number" && totalDecodedChars > 0 ? totalDecodedChars : 0;
    var duration = typeof totalDecodedDurationSec === "number" && totalDecodedDurationSec > 0 ? totalDecodedDurationSec : 0;
    var priorDuration = PRIOR_WEIGHT_CHARS / prior;
    return (chars + PRIOR_WEIGHT_CHARS) / (duration + priorDuration);
  }

  function computeReadingTime(params) {
    var opts = params || {};
    var segments = Array.isArray(opts.segments) ? opts.segments : [];
    if (segments.length === 0) {
      return {
        totalSec: 0,
        elapsedSec: 0,
        remainingSec: 0,
        rate: PRIOR_CHARS_PER_SEC
      };
    }

    var durationsByIndex = opts.durationsByIndex || {};
    var currentIndex = typeof opts.currentIndex === "number" ? Math.max(0, Math.min(segments.length - 1, opts.currentIndex)) : 0;
    var currentOffsetSec = typeof opts.currentOffsetSec === "number" && opts.currentOffsetSec > 0 ? opts.currentOffsetSec : 0;
    var playbackRate = typeof opts.playbackRate === "number" && opts.playbackRate > 0 ? opts.playbackRate : DEFAULT_PLAYBACK_RATE;
    var rate = estimateSpeechRate(opts.totalDecodedDurationSec, opts.totalDecodedChars);

    var totalSec = 0;
    var elapsedSec = 0;

    for (var i = 0; i < segments.length; i += 1) {
      var seg = segments[i];
      var segText = typeof seg === "string" ? seg : (seg && (seg.normalizedText || seg.text)) || "";
      var knownDuration = durationsByIndex[i];
      var segDuration = typeof knownDuration === "number" && knownDuration > 0
        ? knownDuration
        : Math.max(0.2, segText.length / rate);

      totalSec += segDuration;
      if (i < currentIndex) {
        elapsedSec += segDuration;
      } else if (i === currentIndex) {
        elapsedSec += Math.min(segDuration, currentOffsetSec);
      }
    }

    var scaledTotalSec = totalSec / playbackRate;
    var scaledElapsedSec = elapsedSec / playbackRate;
    var remainingSec = Math.max(0, scaledTotalSec - scaledElapsedSec);
    return {
      totalSec: scaledTotalSec,
      elapsedSec: scaledElapsedSec,
      remainingSec: remainingSec,
      rate: rate
    };
  }

  function formatDuration(seconds) {
    if (typeof seconds !== "number" || !isFinite(seconds) || seconds < 0) {
      return "0:00";
    }
    var whole = Math.floor(seconds);
    var hours = Math.floor(whole / 3600);
    var mins = Math.floor((whole % 3600) / 60);
    var secs = whole % 60;
    var secStr = secs < 10 ? "0" + secs : String(secs);
    if (hours > 0) {
      var minStr = mins < 10 ? "0" + mins : String(mins);
      return hours + ":" + minStr + ":" + secStr;
    }
    return mins + ":" + secStr;
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    DEFAULT_VOICE: DEFAULT_VOICE,
    VOICES: VOICES,
    FAVORITE_VOICE_THRESHOLD: FAVORITE_VOICE_THRESHOLD,
    isValidVoiceId: isValidVoiceId,
    buildVoiceGroups: buildVoiceGroups,
    MAX_CHUNK_CHARS: MAX_CHUNK_CHARS,
    CACHE_TTL_MS: CACHE_TTL_MS,
    PRIOR_CHARS_PER_SEC: PRIOR_CHARS_PER_SEC,
    DEFAULT_PLAYBACK_RATE: DEFAULT_PLAYBACK_RATE,
    MIN_PLAYBACK_RATE: MIN_PLAYBACK_RATE,
    MAX_PLAYBACK_RATE: MAX_PLAYBACK_RATE,
    SPEED_PRESETS: SPEED_PRESETS,
    normalizeText: normalizeText,
    isPunctuationOrWhitespaceOnly: isPunctuationOrWhitespaceOnly,
    splitIntoChunks: splitIntoChunks,
    segmentTextWithSpans: segmentTextWithSpans,
    segmentBlockText: segmentBlockText,
    uint8ArrayToBase64: uint8ArrayToBase64,
    base64ToUint8Array: base64ToUint8Array,
    sha256Hex: sha256Hex,
    deriveCacheKey: deriveCacheKey,
    estimateSpeechRate: estimateSpeechRate,
    computeReadingTime: computeReadingTime,
    formatDuration: formatDuration
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
