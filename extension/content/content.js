(function (root) {
  "use strict";

  var HOST_ID = "kokoro-tts-host";
  var HIGHLIGHT_NAME = "kokoro-tts-current";
  var AUTO_MINIMIZE_MS = 5000;
  var SVG_NS = "http://www.w3.org/2000/svg";
  var INTERACTIVE_TAGS = {
    INPUT: true,
    TEXTAREA: true,
    SELECT: true,
    BUTTON: true,
    SUMMARY: true,
    LABEL: true,
    AUDIO: true,
    VIDEO: true
  };
  var INTERACTIVE_ROLES = {
    button: true,
    tab: true,
    menuitem: true,
    option: true,
    treeitem: true,
    switch: true,
    checkbox: true,
    combobox: true,
    slider: true,
    spinbutton: true,
    textbox: true
  };

  function isInteractiveTarget(target) {
    var el = target && target.nodeType === 3 ? target.parentElement : target;
    while (el && el.nodeType === 1) {
      if (el.id === HOST_ID) {
        return true;
      }
      if (el.isContentEditable) {
        return true;
      }
      var tag = (el.tagName || "").toUpperCase();
      if (INTERACTIVE_TAGS[tag]) {
        return true;
      }
      var role = typeof el.getAttribute === "function" ? (el.getAttribute("role") || "").toLowerCase() : "";
      if (role && INTERACTIVE_ROLES[role]) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  function isHtmlDocument(doc) {
    if (!doc || !doc.body) {
      return false;
    }
    if (typeof doc.contentType === "string" && doc.contentType.toLowerCase().indexOf("html") === -1) {
      return false;
    }
    return true;
  }

  function createShadowStyles(doc) {
    var style = doc.createElement("style");
    style.textContent = [
      ":host { all: initial; font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif; }",
      ".pill { position: fixed; z-index: 2147483647; display: none; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.16); background: rgba(20, 24, 34, 0.96); color: #f8fafc; font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: 0 10px 28px rgba(0,0,0,0.34); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }",
      ".pill:hover { background: rgba(33, 40, 56, 0.98); border-color: rgba(245, 118, 92, 0.7); }",
      ".pill-dot { width: 8px; height: 8px; border-radius: 50%; background: #f5765c; flex-shrink: 0; }",
      ".player { position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; width: min(440px, calc(100vw - 32px)); display: none; flex-direction: column; gap: 10px; padding: 12px 14px; border-radius: 16px; border: 1px solid rgba(255,255,255,0.14); background: rgba(18, 22, 32, 0.95); color: #f8fafc; box-shadow: 0 18px 42px rgba(0,0,0,0.42); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); }",
      ".top-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
      ".brand { display: flex; align-items: center; gap: 8px; min-width: 0; }",
      ".badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: rgba(245, 118, 92, 0.18); color: #ff9c84; white-space: nowrap; }",
      ".badge.cached { background: rgba(52, 211, 153, 0.16); color: #6ee7b7; }",
      ".badge.error { background: rgba(248, 113, 113, 0.2); color: #fca5a5; }",
      ".counter { font-size: 12px; color: #cbd5e1; font-variant-numeric: tabular-nums; }",
      ".voice-select { max-width: 146px; height: 24px; padding: 0 6px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.08); color: #f8fafc; font-size: 11px; font-weight: 600; cursor: pointer; }",
      ".voice-select:focus { outline: 1px solid #f5765c; }",
      ".close-btn { border: none; background: rgba(255,255,255,0.08); color: #cbd5e1; width: 24px; height: 24px; border-radius: 999px; font-size: 14px; line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }",
      ".close-btn:hover { background: rgba(255,255,255,0.18); color: #ffffff; }",
      ".header-actions { display: inline-flex; align-items: center; gap: 6px; }",
      ".mini-player { position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; display: none; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.14); background: rgba(18, 22, 32, 0.95); color: #f8fafc; box-shadow: 0 14px 36px rgba(0,0,0,0.42); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); }",
      ".mini-btn { border: 1px solid rgba(255,255,255,0.1); background: rgba(255,255,255,0.07); color: #f8fafc; width: 32px; height: 32px; border-radius: 999px; padding: 0; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }",
      ".mini-btn:hover:not(:disabled) { background: rgba(255,255,255,0.16); }",
      ".mini-btn:disabled { opacity: 0.4; cursor: default; }",
      ".mini-btn.primary { background: #f5765c; border-color: #f5765c; color: #141822; }",
      ".mini-btn.primary:hover:not(:disabled) { background: #ff8c74; }",
      ".mini-btn.expand { background: rgba(255,255,255,0.12); }",
      ".error-note { display: none; font-size: 12px; line-height: 1.35; color: #fca5a5; }",
      ".progress-wrap { display: flex; flex-direction: column; gap: 4px; }",
      ".progress-track { position: relative; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.12); cursor: pointer; overflow: hidden; }",
      ".progress-overall { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; background: rgba(245, 118, 92, 0.28); pointer-events: none; }",
      ".progress-sentence { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; background: linear-gradient(90deg, #f5765c, #ffa570); border-radius: 999px; pointer-events: none; }",
      ".time-row { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: #94a3b8; font-variant-numeric: tabular-nums; }",
      ".controls { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
      ".btn-group { display: flex; align-items: center; gap: 6px; }",
      ".ctrl-btn { border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.07); color: #f8fafc; height: 32px; padding: 0 12px; border-radius: 10px; font-size: 12px; font-weight: 600; cursor: pointer; }",
      ".ctrl-btn:hover:not(:disabled) { background: rgba(255,255,255,0.16); }",
      ".ctrl-btn:disabled { opacity: 0.42; cursor: default; }",
      ".ctrl-btn.primary { background: #f5765c; border-color: #f5765c; color: #141822; min-width: 72px; }",
      ".ctrl-btn.primary:hover:not(:disabled) { background: #ff8c74; }",
      ".speed-group { display: flex; align-items: center; gap: 4px; }",
      ".ctrl-btn.speed-btn { padding: 0 9px; font-size: 11px; }",
      ".speed-readout { border: none; background: transparent; color: #cbd5e1; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; min-width: 38px; text-align: center; cursor: pointer; padding: 4px 2px; border-radius: 6px; }",
      ".speed-readout:hover { background: rgba(255,255,255,0.08); color: #ffffff; }"
    ].join("\n");
    return style;
  }

  function createIconNode(doc, name) {
    if (!doc || typeof doc.createElementNS !== "function") {
      var fallback = doc.createElement("span");
      var glyphs = { prev: "\u23ee", play: "\u25b6", pause: "\u23f8", next: "\u23ed", expand: "\u2922" };
      fallback.textContent = glyphs[name] || "";
      return fallback;
    }
    var svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("aria-hidden", "true");

    if (name === "expand") {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.9");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      var p1 = doc.createElementNS(SVG_NS, "path");
      p1.setAttribute("d", "M12.5 3.5H16.5V7.5M7.5 16.5H3.5V12.5M16.5 3.5L11.5 8.5M3.5 16.5L8.5 11.5");
      svg.appendChild(p1);
      return svg;
    }

    svg.setAttribute("fill", "currentColor");
    var path = doc.createElementNS(SVG_NS, "path");
    if (name === "prev") {
      path.setAttribute("d", "M4.5 4.5H6.5V15.5H4.5V4.5ZM15.5 4.5L8.5 10L15.5 15.5V4.5Z");
    } else if (name === "next") {
      path.setAttribute("d", "M4.5 4.5L11.5 10L4.5 15.5V4.5ZM13.5 4.5H15.5V15.5H13.5V4.5Z");
    } else if (name === "pause") {
      path.setAttribute("d", "M5.5 4.5H8.5V15.5H5.5V4.5ZM11.5 4.5H14.5V15.5H11.5V4.5Z");
    } else {
      path.setAttribute("d", "M6.5 4L16 10L6.5 16V4Z");
    }
    svg.appendChild(path);
    return svg;
  }

  function setButtonIcon(doc, btn, name) {
    while (btn.firstChild) {
      btn.removeChild(btn.firstChild);
    }
    btn.appendChild(createIconNode(doc, name));
  }

  function createContentApp(deps) {
    var options = deps || {};
    var core = options.core || root.KokoroTTS;
    var doc = options.document || (typeof document !== "undefined" ? document : null);
    var win = options.window || (typeof window !== "undefined" ? window : null);
    var sendMessage = options.sendMessage;
    var setTimer = options.setTimeout || setTimeout;
    var clearTimer = options.clearTimeout || clearTimeout;
    var autoMinimizeMs = typeof options.autoMinimizeMs === "number" ? options.autoMinimizeMs : AUTO_MINIMIZE_MS;

    var hostEl = null;
    var shadow = null;
    var pillBtn = null;
    var playerEl = null;
    var miniEl = null;
    var badgeEl = null;
    var counterEl = null;
    var voiceSelect = null;
    var errorEl = null;
    var trackEl = null;
    var overallFillEl = null;
    var sentenceFillEl = null;
    var elapsedEl = null;
    var remainingEl = null;
    var backBtn = null;
    var playBtn = null;
    var forthBtn = null;
    var slowBtn = null;
    var speedReadoutBtn = null;
    var fastBtn = null;
    var minimizeBtn = null;
    var closeBtn = null;
    var miniPrevBtn = null;
    var miniPlayBtn = null;
    var miniNextBtn = null;
    var miniExpandBtn = null;

    var pendingExtraction = null;
    var rafId = null;
    var uiMounted = false;
    var activeHighlight = null;
    var isMinimized = false;
    var hasAutoMinimized = false;
    var autoMinimizeTimer = null;
    var wasActiveSession = false;
    var voiceUsageCounts = Object.assign({}, options.voiceUsageCounts || {});
    var lastFavoriteOrderKey = "";

    function getFavoriteOrderKey() {
      var groups = typeof core.buildVoiceGroups === "function"
        ? core.buildVoiceGroups(voiceUsageCounts)
        : { favorites: [] };
      return groups.favorites.map(function (v) { return v.id; }).join(",");
    }

    function populateVoiceSelect(selectedVoice) {
      if (!voiceSelect || !doc) {
        return;
      }
      while (voiceSelect.firstChild) {
        voiceSelect.removeChild(voiceSelect.firstChild);
      }
      var catalog = Array.isArray(core.VOICES) ? core.VOICES : [{ id: core.DEFAULT_VOICE, label: "Heart (US \u00b7 F)" }];
      var groups = typeof core.buildVoiceGroups === "function"
        ? core.buildVoiceGroups(voiceUsageCounts, catalog)
        : { favorites: [], others: catalog };

      function appendOptions(parent, list) {
        for (var i = 0; i < list.length; i += 1) {
          var opt = doc.createElement("option");
          opt.value = list[i].id;
          opt.textContent = list[i].label;
          parent.appendChild(opt);
        }
      }

      if (groups.favorites.length > 0) {
        var favGroup = doc.createElement("optgroup");
        favGroup.label = "Favorites";
        favGroup.setAttribute("label", "Favorites");
        appendOptions(favGroup, groups.favorites);
        voiceSelect.appendChild(favGroup);

        var allGroup = doc.createElement("optgroup");
        allGroup.label = "All Voices";
        allGroup.setAttribute("label", "All Voices");
        appendOptions(allGroup, groups.others);
        voiceSelect.appendChild(allGroup);
      } else {
        appendOptions(voiceSelect, catalog);
      }

      lastFavoriteOrderKey = groups.favorites.map(function (v) { return v.id; }).join(",");
      voiceSelect.value = selectedVoice || player.getStateSnapshot().voice || core.DEFAULT_VOICE;
    }

    function recordVoiceSentence(voiceId) {
      if (!voiceId || !core.isValidVoiceId || !core.isValidVoiceId(voiceId)) {
        return;
      }
      voiceUsageCounts[voiceId] = (Number(voiceUsageCounts[voiceId]) || 0) + 1;
      if (typeof options.onVoiceUsageChange === "function") {
        options.onVoiceUsageChange(Object.assign({}, voiceUsageCounts));
      }
      var nextKey = getFavoriteOrderKey();
      if (nextKey !== lastFavoriteOrderKey) {
        populateVoiceSelect(player.getStateSnapshot().voice);
      }
    }

    function setVoiceUsageCounts(nextCounts) {
      voiceUsageCounts = Object.assign({}, nextCounts || {});
      populateVoiceSelect(player.getStateSnapshot().voice);
    }

    function updateHighlight(range) {
      var cssObj = options.CSS || (win && win.CSS) || (typeof CSS !== "undefined" ? CSS : null);
      var HighlightCtor = options.Highlight || (win && win.Highlight) || (typeof Highlight === "function" ? Highlight : null);
      if (!win || !cssObj || !cssObj.highlights || typeof HighlightCtor !== "function") {
        return;
      }
      if (!range) {
        if (activeHighlight) {
          activeHighlight.clear();
        }
        cssObj.highlights.delete(HIGHLIGHT_NAME);
        return;
      }
      try {
        if (!activeHighlight) {
          activeHighlight = new HighlightCtor();
        }
        activeHighlight.clear();
        activeHighlight.add(range);
        if (!cssObj.highlights.has || !cssObj.highlights.has(HIGHLIGHT_NAME)) {
          cssObj.highlights.set(HIGHLIGHT_NAME, activeHighlight);
        }
        var startNode = range.startContainer;
        var el = startNode && startNode.nodeType === 3 ? startNode.parentElement : startNode;
        if (el && typeof el.getBoundingClientRect === "function" && typeof el.scrollIntoView === "function") {
          var rect = el.getBoundingClientRect();
          if (rect.top < 24 || rect.bottom > (win.innerHeight - 96)) {
            el.scrollIntoView({ block: "center", behavior: "smooth" });
          }
        }
      } catch (_err) {
        // Ignore invalid ranges if page DOM mutated underneath.
      }
    }

    var player = core.createPlayerController({
      core: core,
      sendMessage: sendMessage,
      initialVoice: options.initialVoice,
      onVoiceChange: options.onVoiceChange,
      onVoiceSentence: recordVoiceSentence,
      createAudioContext: options.createAudioContext,
      onHighlightChange: function (range) {
        updateHighlight(range);
      },
      onStateChange: function (state) {
        renderPlayerState(state);
      }
    });

    function ensureMounted() {
      if (uiMounted || !doc || !doc.body) {
        return;
      }
      uiMounted = true;
      hostEl = doc.createElement("div");
      hostEl.id = HOST_ID;
      shadow = hostEl.attachShadow({ mode: "open" });
      shadow.appendChild(createShadowStyles(doc));

      pillBtn = doc.createElement("button");
      pillBtn.type = "button";
      pillBtn.className = "pill";
      var pillDot = doc.createElement("span");
      pillDot.className = "pill-dot";
      var pillLabel = doc.createElement("span");
      pillLabel.textContent = "Read from here";
      pillBtn.appendChild(pillDot);
      pillBtn.appendChild(pillLabel);

      playerEl = doc.createElement("div");
      playerEl.className = "player";

      var topRow = doc.createElement("div");
      topRow.className = "top-row";
      var brand = doc.createElement("div");
      brand.className = "brand";
      badgeEl = doc.createElement("span");
      badgeEl.className = "badge";
      badgeEl.textContent = "Local Kokoro";
      counterEl = doc.createElement("span");
      counterEl.className = "counter";
      counterEl.textContent = "0 / 0";
      voiceSelect = doc.createElement("select");
      voiceSelect.className = "voice-select";
      voiceSelect.setAttribute("aria-label", "Select Kokoro voice");
      populateVoiceSelect(player.getStateSnapshot().voice || core.DEFAULT_VOICE);

      brand.appendChild(badgeEl);
      brand.appendChild(counterEl);
      brand.appendChild(voiceSelect);

      var headerActions = doc.createElement("div");
      headerActions.className = "header-actions";

      minimizeBtn = doc.createElement("button");
      minimizeBtn.type = "button";
      minimizeBtn.className = "close-btn";
      minimizeBtn.setAttribute("aria-label", "Minimize Kokoro reader");
      minimizeBtn.textContent = "\u2013";

      closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "close-btn";
      closeBtn.setAttribute("aria-label", "Close Kokoro reader");
      closeBtn.textContent = "\u00d7";

      headerActions.appendChild(minimizeBtn);
      headerActions.appendChild(closeBtn);
      topRow.appendChild(brand);
      topRow.appendChild(headerActions);

      errorEl = doc.createElement("div");
      errorEl.className = "error-note";

      var progressWrap = doc.createElement("div");
      progressWrap.className = "progress-wrap";
      trackEl = doc.createElement("div");
      trackEl.className = "progress-track";
      trackEl.setAttribute("role", "slider");
      trackEl.setAttribute("aria-label", "Sentence playback progress");
      overallFillEl = doc.createElement("div");
      overallFillEl.className = "progress-overall";
      sentenceFillEl = doc.createElement("div");
      sentenceFillEl.className = "progress-sentence";
      trackEl.appendChild(overallFillEl);
      trackEl.appendChild(sentenceFillEl);

      var timeRow = doc.createElement("div");
      timeRow.className = "time-row";
      elapsedEl = doc.createElement("span");
      elapsedEl.textContent = "0:00";
      remainingEl = doc.createElement("span");
      remainingEl.textContent = "-0:00";
      timeRow.appendChild(elapsedEl);
      timeRow.appendChild(remainingEl);
      progressWrap.appendChild(trackEl);
      progressWrap.appendChild(timeRow);

      var controls = doc.createElement("div");
      controls.className = "controls";
      var btnGroup = doc.createElement("div");
      btnGroup.className = "btn-group";

      backBtn = doc.createElement("button");
      backBtn.type = "button";
      backBtn.className = "ctrl-btn";
      backBtn.textContent = "Back";

      playBtn = doc.createElement("button");
      playBtn.type = "button";
      playBtn.className = "ctrl-btn primary";
      playBtn.textContent = "Play";

      forthBtn = doc.createElement("button");
      forthBtn.type = "button";
      forthBtn.className = "ctrl-btn";
      forthBtn.textContent = "Forth";

      btnGroup.appendChild(backBtn);
      btnGroup.appendChild(playBtn);
      btnGroup.appendChild(forthBtn);
      controls.appendChild(btnGroup);

      var speedGroup = doc.createElement("div");
      speedGroup.className = "speed-group";

      slowBtn = doc.createElement("button");
      slowBtn.type = "button";
      slowBtn.className = "ctrl-btn speed-btn";
      slowBtn.setAttribute("aria-label", "Slower playback speed");
      slowBtn.textContent = "Slow";

      speedReadoutBtn = doc.createElement("button");
      speedReadoutBtn.type = "button";
      speedReadoutBtn.className = "speed-readout";
      speedReadoutBtn.setAttribute("aria-label", "Reset playback speed to 1.0x");
      speedReadoutBtn.textContent = "1.0\u00d7";

      fastBtn = doc.createElement("button");
      fastBtn.type = "button";
      fastBtn.className = "ctrl-btn speed-btn";
      fastBtn.setAttribute("aria-label", "Faster playback speed");
      fastBtn.textContent = "Fast";

      speedGroup.appendChild(slowBtn);
      speedGroup.appendChild(speedReadoutBtn);
      speedGroup.appendChild(fastBtn);
      controls.appendChild(speedGroup);

      playerEl.appendChild(topRow);
      playerEl.appendChild(errorEl);
      playerEl.appendChild(progressWrap);
      playerEl.appendChild(controls);

      miniEl = doc.createElement("div");
      miniEl.className = "mini-player";

      miniPrevBtn = doc.createElement("button");
      miniPrevBtn.type = "button";
      miniPrevBtn.className = "mini-btn";
      miniPrevBtn.setAttribute("aria-label", "Previous sentence");
      setButtonIcon(doc, miniPrevBtn, "prev");

      miniPlayBtn = doc.createElement("button");
      miniPlayBtn.type = "button";
      miniPlayBtn.className = "mini-btn primary";
      miniPlayBtn.setAttribute("aria-label", "Play or pause");
      setButtonIcon(doc, miniPlayBtn, "play");

      miniNextBtn = doc.createElement("button");
      miniNextBtn.type = "button";
      miniNextBtn.className = "mini-btn";
      miniNextBtn.setAttribute("aria-label", "Next sentence");
      setButtonIcon(doc, miniNextBtn, "next");

      miniExpandBtn = doc.createElement("button");
      miniExpandBtn.type = "button";
      miniExpandBtn.className = "mini-btn expand";
      miniExpandBtn.setAttribute("aria-label", "Expand Kokoro reader");
      setButtonIcon(doc, miniExpandBtn, "expand");

      miniEl.appendChild(miniPrevBtn);
      miniEl.appendChild(miniPlayBtn);
      miniEl.appendChild(miniNextBtn);
      miniEl.appendChild(miniExpandBtn);

      shadow.appendChild(pillBtn);
      shadow.appendChild(playerEl);
      shadow.appendChild(miniEl);
      doc.body.appendChild(hostEl);

      pillBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted || !pendingExtraction) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        var extraction = pendingExtraction;
        hidePill();
        clearAutoMinimizeTimer();
        isMinimized = false;
        hasAutoMinimized = false;
        player.unlockAudio();
        player.startSession(extraction);
      });

      backBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.prev();
      });

      playBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.togglePlayPause();
      });

      forthBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.next();
      });

      slowBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.slower();
      });

      speedReadoutBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.setPlaybackRate(core.DEFAULT_PLAYBACK_RATE || 1.0);
      });

      fastBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.faster();
      });

      voiceSelect.addEventListener("change", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.setVoice(voiceSelect.value);
      });

      minimizeBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        clearAutoMinimizeTimer();
        hasAutoMinimized = true;
        isMinimized = true;
        renderPlayerState(player.getStateSnapshot());
      });

      closeBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.closeSession();
      });

      miniPrevBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.prev();
      });

      miniPlayBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.togglePlayPause();
      });

      miniNextBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        player.next();
      });

      miniExpandBtn.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        clearAutoMinimizeTimer();
        hasAutoMinimized = true;
        isMinimized = false;
        renderPlayerState(player.getStateSnapshot());
      });

      trackEl.addEventListener("click", function (ev) {
        if (!ev.isTrusted) {
          return;
        }
        var rect = trackEl.getBoundingClientRect();
        if (!rect || rect.width <= 0) {
          return;
        }
        var fraction = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        player.seekWithinSentence(fraction, true);
      });
    }

    function showPill(x, y, extraction) {
      ensureMounted();
      pendingExtraction = extraction;
      if (!pillBtn || !win) {
        return;
      }
      pillBtn.style.display = "inline-flex";
      var left = Math.max(12, Math.min(win.innerWidth - 156, x + 8));
      var top = Math.max(12, Math.min(win.innerHeight - 52, y - 42));
      pillBtn.style.left = left + "px";
      pillBtn.style.top = top + "px";
    }

    function hidePill() {
      pendingExtraction = null;
      if (pillBtn) {
        pillBtn.style.display = "none";
      }
    }

    function stopTicker() {
      if (rafId !== null && win && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
    }

    function startTicker() {
      if (rafId !== null || !win || typeof win.requestAnimationFrame !== "function") {
        return;
      }
      var tick = function () {
        rafId = null;
        var snap = player.getStateSnapshot();
        if (!snap.hasActiveSession || snap.status !== "playing") {
          return;
        }
        updateProgressAndTimes(snap);
        rafId = win.requestAnimationFrame(tick);
      };
      rafId = win.requestAnimationFrame(tick);
    }

    function updateProgressAndTimes(state) {
      if (!uiMounted) {
        return;
      }
      var overallPct = state.totalCount > 0
        ? ((state.currentIndex + (state.currentDurationSec > 0 ? state.currentOffsetSec / state.currentDurationSec : 0)) / state.totalCount) * 100
        : 0;
      var sentencePct = state.currentDurationSec > 0
        ? (state.currentOffsetSec / state.currentDurationSec) * 100
        : 0;
      overallFillEl.style.width = Math.max(0, Math.min(100, overallPct)).toFixed(2) + "%";
      sentenceFillEl.style.width = Math.max(0, Math.min(100, sentencePct)).toFixed(2) + "%";
      elapsedEl.textContent = core.formatDuration(state.elapsedSec);
      remainingEl.textContent = "-" + core.formatDuration(state.remainingSec);
    }

    function clearAutoMinimizeTimer() {
      if (autoMinimizeTimer !== null) {
        clearTimer(autoMinimizeTimer);
        autoMinimizeTimer = null;
      }
    }

    function scheduleAutoMinimizeIfNeeded(state) {
      if (hasAutoMinimized || isMinimized || autoMinimizeTimer !== null) {
        return;
      }
      if (!state || !state.hasActiveSession || state.status !== "playing") {
        return;
      }
      autoMinimizeTimer = setTimer(function () {
        autoMinimizeTimer = null;
        var snap = player.getStateSnapshot();
        if (snap && snap.hasActiveSession) {
          hasAutoMinimized = true;
          isMinimized = true;
          renderPlayerState(snap);
        }
      }, autoMinimizeMs);
    }

    function renderPlayerState(state) {
      if (!state || !state.hasActiveSession) {
        wasActiveSession = false;
        clearAutoMinimizeTimer();
        isMinimized = false;
        hasAutoMinimized = false;
        stopTicker();
        if (playerEl) {
          playerEl.style.display = "none";
        }
        if (miniEl) {
          miniEl.style.display = "none";
        }
        return;
      }
      if (!wasActiveSession) {
        wasActiveSession = true;
        isMinimized = false;
        hasAutoMinimized = false;
      }
      ensureMounted();
      if (!playerEl || !miniEl) {
        return;
      }

      scheduleAutoMinimizeIfNeeded(state);

      var isPlaying = state.status === "playing";
      var atStart = state.currentIndex <= 0 && state.currentOffsetSec <= 0.1;
      var atEnd = state.currentIndex + 1 >= state.totalCount;

      if (isMinimized) {
        playerEl.style.display = "none";
        miniEl.style.display = "inline-flex";
        setButtonIcon(doc, miniPlayBtn, isPlaying ? "pause" : "play");
        miniPrevBtn.disabled = atStart;
        miniNextBtn.disabled = atEnd;
        stopTicker();
        return;
      }

      miniEl.style.display = "none";
      playerEl.style.display = "flex";
      counterEl.textContent = (state.currentIndex + 1) + " / " + state.totalCount;

      if (state.status === "error") {
        badgeEl.className = "badge error";
        badgeEl.textContent = "Error";
        errorEl.style.display = "block";
        errorEl.textContent = state.errorMessage || "Failed to synthesize audio";
      } else {
        badgeEl.className = state.fromCache ? "badge cached" : "badge";
        badgeEl.textContent = state.badgeText || (state.fromCache ? "Cached" : "Local Kokoro");
        errorEl.style.display = "none";
        errorEl.textContent = "";
      }

      playBtn.textContent = isPlaying ? "Pause" : "Play";
      backBtn.disabled = atStart;
      forthBtn.disabled = atEnd;

      var rate = typeof state.playbackRate === "number" ? state.playbackRate : 1.0;
      var minRate = typeof core.MIN_PLAYBACK_RATE === "number" ? core.MIN_PLAYBACK_RATE : 0.75;
      var maxRate = typeof core.MAX_PLAYBACK_RATE === "number" ? core.MAX_PLAYBACK_RATE : 2.0;
      speedReadoutBtn.textContent = (Number.isInteger(rate) ? rate.toFixed(1) : String(rate)) + "\u00d7";
      slowBtn.disabled = rate <= minRate + 0.001;
      fastBtn.disabled = rate >= maxRate - 0.001;
      if (voiceSelect && state.voice && voiceSelect.value !== state.voice) {
        voiceSelect.value = state.voice;
      }

      updateProgressAndTimes(state);

      if (isPlaying) {
        startTicker();
      } else {
        stopTicker();
      }
    }

    function handleCaptureClick(event) {
      if (!event || event.isTrusted !== true) {
        return false;
      }
      if (!event.altKey || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) {
        if (pillBtn && pillBtn.style.display !== "none") {
          var path = typeof event.composedPath === "function" ? event.composedPath() : [];
          if (path.indexOf(hostEl) === -1) {
            hidePill();
          }
        }
        return false;
      }
      if (!isHtmlDocument(doc)) {
        return false;
      }
      var sel = win && typeof win.getSelection === "function" ? win.getSelection() : null;
      if (sel && sel.isCollapsed === false) {
        return false;
      }
      if (isInteractiveTarget(event.target)) {
        return false;
      }

      var extraction = core.extractFromPoint(doc, event.clientX, event.clientY);
      if (!extraction || !extraction.segments || extraction.segments.length === 0) {
        hidePill();
        return false;
      }

      if (typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      if (typeof event.stopPropagation === "function") {
        event.stopPropagation();
      }
      if (player.hasActiveSession()) {
        hidePill();
        player.unlockAudio();
        player.startSession(extraction);
        return true;
      }
      showPill(event.clientX, event.clientY, extraction);
      return true;
    }

    function handleKeyDown(event) {
      if (event && event.key === "Escape") {
        hidePill();
      }
    }

    function handlePageHide() {
      hidePill();
      if (player.hasActiveSession()) {
        player.closeSession();
      }
    }

    function attach() {
      if (!doc || !win) {
        return;
      }
      doc.addEventListener("click", handleCaptureClick, true);
      doc.addEventListener("keydown", handleKeyDown, true);
      win.addEventListener("pagehide", handlePageHide);
    }

    function detach() {
      if (!doc || !win) {
        return;
      }
      doc.removeEventListener("click", handleCaptureClick, true);
      doc.removeEventListener("keydown", handleKeyDown, true);
      win.removeEventListener("pagehide", handlePageHide);
    }

    return {
      player: player,
      attach: attach,
      detach: detach,
      setVoiceUsageCounts: setVoiceUsageCounts,
      handleCaptureClick: handleCaptureClick,
      handlePageHide: handlePageHide
    };
  }

  var api = Object.assign(root.KokoroTTS || (root.KokoroTTS = {}), {
    isInteractiveTarget: isInteractiveTarget,
    createContentApp: createContentApp
  });

  root.KokoroTTS = api;

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }

  var extApi = typeof browser !== "undefined" ? browser : (typeof chrome !== "undefined" ? chrome : null);
  if (extApi && extApi.runtime && typeof extApi.runtime.sendMessage === "function" && typeof document !== "undefined" && typeof window !== "undefined") {
    var VOICE_STORAGE_KEY = "kokoro_selected_voice";
    var VOICE_USAGE_STORAGE_KEY = "kokoro_voice_usage";
    var app = createContentApp({
      core: root.KokoroTTS,
      document: document,
      window: window,
      onVoiceChange: function (nextVoice) {
        if (extApi.storage && extApi.storage.local && typeof extApi.storage.local.set === "function") {
          var payload = {};
          payload[VOICE_STORAGE_KEY] = nextVoice;
          try {
            extApi.storage.local.set(payload);
          } catch (_err) {
            // Ignore storage persistence errors.
          }
        }
      },
      onVoiceUsageChange: function (counts) {
        if (extApi.storage && extApi.storage.local && typeof extApi.storage.local.set === "function") {
          var payload = {};
          payload[VOICE_USAGE_STORAGE_KEY] = counts;
          try {
            extApi.storage.local.set(payload);
          } catch (_err) {
            // Ignore storage persistence errors.
          }
        }
      },
      sendMessage: function (msg) {
        return extApi.runtime.sendMessage(msg);
      }
    });
    if (extApi.storage && extApi.storage.local && typeof extApi.storage.local.get === "function") {
      try {
        Promise.resolve(extApi.storage.local.get([VOICE_STORAGE_KEY, VOICE_USAGE_STORAGE_KEY])).then(function (stored) {
          if (stored && stored[VOICE_USAGE_STORAGE_KEY] && typeof stored[VOICE_USAGE_STORAGE_KEY] === "object") {
            app.setVoiceUsageCounts(stored[VOICE_USAGE_STORAGE_KEY]);
          }
          var savedVoice = stored && stored[VOICE_STORAGE_KEY];
          if (savedVoice && root.KokoroTTS.isValidVoiceId(savedVoice)) {
            app.player.setVoice(savedVoice);
          }
        }).catch(function () {});
      } catch (_err) {
        // Ignore storage read errors.
      }
    }
    app.attach();
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
