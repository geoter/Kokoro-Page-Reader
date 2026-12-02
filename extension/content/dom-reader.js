(function (root) {
  "use strict";

  var MAX_HIT_DISTANCE_PX = 24;
  var EXCLUDED_TAGS = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
    SVG: true,
    TEXTAREA: true,
    SELECT: true,
    AUDIO: true,
    VIDEO: true,
    CANVAS: true,
    IFRAME: true,
    OBJECT: true,
    EMBED: true
  };
  var BLOCK_TAGS = {
    ADDRESS: true,
    ARTICLE: true,
    ASIDE: true,
    BLOCKQUOTE: true,
    CAPTION: true,
    DD: true,
    DETAILS: true,
    DIALOG: true,
    DIV: true,
    DL: true,
    DT: true,
    FIELDSET: true,
    FIGCAPTION: true,
    FIGURE: true,
    FOOTER: true,
    FORM: true,
    H1: true,
    H2: true,
    H3: true,
    H4: true,
    H5: true,
    H6: true,
    HEADER: true,
    HGROUP: true,
    HR: true,
    LI: true,
    MAIN: true,
    NAV: true,
    OL: true,
    P: true,
    PRE: true,
    SECTION: true,
    SUMMARY: true,
    TABLE: true,
    TBODY: true,
    TD: true,
    TFOOT: true,
    TH: true,
    THEAD: true,
    TR: true,
    UL: true
  };
  var INLINE_DISPLAY_VALUES = {
    inline: true,
    "inline-block": true,
    "inline-flex": true,
    "inline-grid": true,
    "inline-table": true,
    contents: true,
    ruby: true,
    "ruby-base": true,
    "ruby-text": true
  };

  function isElementNode(node) {
    return Boolean(node && node.nodeType === 1);
  }

  function isTextNode(node) {
    return Boolean(node && node.nodeType === 3);
  }

  function defaultGetComputedStyle(el) {
    if (typeof getComputedStyle === "function") {
      try {
        return getComputedStyle(el);
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  function isExcludedElement(el, getStyleFn) {
    if (!isElementNode(el)) {
      return false;
    }
    if (el.id === "kokoro-tts-host") {
      return true;
    }
    var tag = (el.tagName || "").toUpperCase();
    if (EXCLUDED_TAGS[tag]) {
      return true;
    }
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) {
      return true;
    }
    if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
      return true;
    }
    var style = getStyleFn(el);
    if (style) {
      if (style.display === "none" || style.visibility === "hidden") {
        return true;
      }
    }
    return false;
  }

  function hasExcludedAncestor(node, rootEl, getStyleFn) {
    var cur = isTextNode(node) ? node.parentElement : node;
    while (cur && cur !== rootEl) {
      if (isExcludedElement(cur, getStyleFn)) {
        return true;
      }
      cur = cur.parentElement;
    }
    return isExcludedElement(rootEl, getStyleFn);
  }

  function isBlockBoundaryElement(el, getStyleFn) {
    if (!isElementNode(el)) {
      return false;
    }
    var tag = (el.tagName || "").toUpperCase();
    var style = getStyleFn(el);
    if (style && style.display) {
      return !INLINE_DISPLAY_VALUES[style.display];
    }
    return Boolean(BLOCK_TAGS[tag]);
  }

  function findProseRoot(target, doc) {
    var d = doc || (typeof document !== "undefined" ? document : null);
    var el = isTextNode(target) ? target.parentElement : target;
    if (el && typeof el.closest === "function") {
      var scoped = el.closest("article, main, [role='main']");
      if (scoped) {
        return scoped;
      }
    }
    return (d && d.body) || el || null;
  }

  function rectDistance(rect, x, y) {
    if (!rect) {
      return Infinity;
    }
    var dx = x < rect.left ? rect.left - x : (x > rect.right ? x - rect.right : 0);
    var dy = y < rect.top ? rect.top - y : (y > rect.bottom ? y - rect.bottom : 0);
    return Math.hypot(dx, dy);
  }

  function findNearestTextNode(el, getStyleFn) {
    if (!el) {
      return null;
    }
    if (isTextNode(el)) {
      return el;
    }
    var childNodes = el.childNodes || [];
    for (var i = 0; i < childNodes.length; i += 1) {
      var child = childNodes[i];
      if (isTextNode(child) && (child.nodeValue || child.data || "").trim()) {
        return child;
      }
      if (isElementNode(child) && !isExcludedElement(child, getStyleFn)) {
        var found = findNearestTextNode(child, getStyleFn);
        if (found) {
          return found;
        }
      }
    }
    return null;
  }

  function hitTestTextPoint(doc, clientX, clientY, options) {
    var opts = options || {};
    var getStyleFn = opts.getComputedStyle || defaultGetComputedStyle;
    if (!doc) {
      return null;
    }

    var node = null;
    var offset = 0;
    var caretRect = null;

    if (typeof doc.caretPositionFromPoint === "function") {
      var pos = doc.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        node = pos.offsetNode;
        offset = pos.offset || 0;
        if (typeof pos.getClientRect === "function") {
          caretRect = pos.getClientRect();
        }
      }
    } else if (typeof doc.caretRangeFromPoint === "function") {
      var range = doc.caretRangeFromPoint(clientX, clientY);
      if (range) {
        node = range.startContainer;
        offset = range.startOffset || 0;
        if (typeof range.getBoundingClientRect === "function") {
          caretRect = range.getBoundingClientRect();
        }
      }
    }

    if (!node) {
      return null;
    }

    if (!isTextNode(node)) {
      var textCandidate = findNearestTextNode(node, getStyleFn);
      if (!textCandidate) {
        return null;
      }
      node = textCandidate;
      offset = 0;
    }

    var rawValue = typeof node.nodeValue === "string" ? node.nodeValue : (node.data || "");
    if (!rawValue || !rawValue.trim()) {
      return null;
    }

    if (hasExcludedAncestor(node, doc.body || node.parentElement, getStyleFn)) {
      return null;
    }

    if (typeof doc.createRange === "function") {
      try {
        var textRange = doc.createRange();
        textRange.selectNodeContents(node);
        var rects = typeof textRange.getClientRects === "function" ? Array.from(textRange.getClientRects()) : [];
        if (rects.length > 0) {
          var minDist = Infinity;
          for (var i = 0; i < rects.length; i += 1) {
            var d = rectDistance(rects[i], clientX, clientY);
            if (d < minDist) {
              minDist = d;
            }
          }
          if (minDist > MAX_HIT_DISTANCE_PX) {
            return null;
          }
        } else if (caretRect && rectDistance(caretRect, clientX, clientY) > MAX_HIT_DISTANCE_PX) {
          return null;
        }
      } catch (_err) {
        if (caretRect && rectDistance(caretRect, clientX, clientY) > MAX_HIT_DISTANCE_PX) {
          return null;
        }
      }
    }

    return {
      node: node,
      offset: Math.max(0, Math.min(rawValue.length, offset))
    };
  }

  function buildRangeForSpan(doc, runs, spanStart, spanEnd) {
    var startRun = null;
    var endRun = null;
    for (var i = 0; i < runs.length; i += 1) {
      var run = runs[i];
      if (!startRun && spanStart >= run.blockStart && spanStart <= run.blockEnd) {
        startRun = run;
      }
      if (spanEnd >= run.blockStart && spanEnd <= run.blockEnd) {
        endRun = run;
      }
    }
    if (!startRun && runs.length > 0) {
      startRun = runs[0];
    }
    if (!endRun && runs.length > 0) {
      endRun = runs[runs.length - 1];
    }
    if (!startRun || !endRun) {
      return null;
    }

    var startLen = (startRun.node.nodeValue || startRun.node.data || "").length;
    var endLen = (endRun.node.nodeValue || endRun.node.data || "").length;
    var startOffset = Math.max(0, Math.min(startLen, spanStart - startRun.blockStart));
    var endOffset = Math.max(0, Math.min(endLen, spanEnd - endRun.blockStart));

    if (doc && typeof doc.createRange === "function") {
      try {
        var r = doc.createRange();
        r.setStart(startRun.node, startOffset);
        r.setEnd(endRun.node, endOffset);
        return r;
      } catch (_err) {
        return null;
      }
    }
    return {
      startContainer: startRun.node,
      startOffset: startOffset,
      endContainer: endRun.node,
      endOffset: endOffset
    };
  }

  function extractSegmentsFromRoot(rootEl, hitPoint, options) {
    var opts = options || {};
    var core = opts.core || root.KokoroTTS;
    var doc = opts.document || (rootEl && rootEl.ownerDocument) || (typeof document !== "undefined" ? document : null);
    var getStyleFn = opts.getComputedStyle || defaultGetComputedStyle;

    if (!rootEl || isExcludedElement(rootEl, getStyleFn)) {
      return {
        root: rootEl || null,
        segments: [],
        startIndex: -1
      };
    }

    var blocks = [];
    var currentRuns = [];
    var currentText = "";

    function flushBlock() {
      if (currentRuns.length === 0) {
        currentText = "";
        return;
      }
      blocks.push({
        rawText: currentText,
        runs: currentRuns
      });
      currentRuns = [];
      currentText = "";
    }

    function walk(node) {
      if (!node) {
        return;
      }
      if (isTextNode(node)) {
        var data = typeof node.nodeValue === "string" ? node.nodeValue : (node.data || "");
        if (!data) {
          return;
        }
        var blockStart = currentText.length;
        currentText += data;
        currentRuns.push({
          node: node,
          blockStart: blockStart,
          blockEnd: currentText.length
        });
        return;
      }

      if (!isElementNode(node)) {
        return;
      }
      if (isExcludedElement(node, getStyleFn)) {
        return;
      }
      var tag = (node.tagName || "").toUpperCase();
      if (tag === "BR") {
        flushBlock();
        return;
      }

      var isBlock = node !== rootEl && isBlockBoundaryElement(node, getStyleFn);
      if (isBlock) {
        flushBlock();
      }

      var children = node.childNodes || [];
      for (var i = 0; i < children.length; i += 1) {
        walk(children[i]);
      }

      if (isBlock) {
        flushBlock();
      }
    }

    walk(rootEl);
    flushBlock();

    var segments = [];
    var hitBlockPos = null;
    var hitSeen = false;
    var firstIndexAtOrAfterHit = -1;

    for (var b = 0; b < blocks.length; b += 1) {
      var block = blocks[b];
      var blockHitOffset = null;
      if (hitPoint && hitPoint.node) {
        for (var r = 0; r < block.runs.length; r += 1) {
          var run = block.runs[r];
          if (run.node === hitPoint.node) {
            blockHitOffset = run.blockStart + Math.max(0, hitPoint.offset || 0);
            hitSeen = true;
            break;
          }
        }
      }

      var spans = core.segmentTextWithSpans(block.rawText, core.MAX_CHUNK_CHARS);
      for (var s = 0; s < spans.length; s += 1) {
        var span = spans[s];
        var segIndex = segments.length;
        var range = buildRangeForSpan(doc, block.runs, span.start, span.end);

        if (blockHitOffset !== null && hitBlockPos === null) {
          if (blockHitOffset >= span.start && blockHitOffset <= span.end) {
            hitBlockPos = segIndex;
          } else if (blockHitOffset < span.start && firstIndexAtOrAfterHit === -1) {
            firstIndexAtOrAfterHit = segIndex;
          }
        } else if (hitSeen && hitBlockPos === null && firstIndexAtOrAfterHit === -1) {
          firstIndexAtOrAfterHit = segIndex;
        }

        segments.push({
          index: segIndex,
          text: span.text,
          normalizedText: span.text,
          range: range
        });
      }
    }

    if (segments.length === 0) {
      return {
        root: rootEl,
        segments: [],
        startIndex: -1
      };
    }

    var startIndex = 0;
    if (hitBlockPos !== null) {
      startIndex = hitBlockPos;
    } else if (firstIndexAtOrAfterHit !== -1) {
      startIndex = firstIndexAtOrAfterHit;
    } else if (hitSeen) {
      startIndex = segments.length - 1;
    }

    return {
      root: rootEl,
      segments: segments,
      startIndex: startIndex
    };
  }

  function extractFromPoint(doc, clientX, clientY, options) {
    var hit = hitTestTextPoint(doc, clientX, clientY, options);
    if (!hit) {
      return null;
    }
    var proseRoot = findProseRoot(hit.node, doc);
    if (!proseRoot) {
      return null;
    }
    var result = extractSegmentsFromRoot(proseRoot, hit, options);
    return {
      hit: hit,
      root: result.root,
      segments: result.segments,
      startIndex: result.startIndex
    };
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    MAX_HIT_DISTANCE_PX: MAX_HIT_DISTANCE_PX,
    hitTestTextPoint: hitTestTextPoint,
    findProseRoot: findProseRoot,
    extractSegmentsFromRoot: extractSegmentsFromRoot,
    extractFromPoint: extractFromPoint
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
