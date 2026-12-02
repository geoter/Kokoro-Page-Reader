---
name: Safari Local Kokoro-82M Read-From-Here TTS Extension
overview: Build a macOS Safari Manifest V3 Web Extension in a new Projects/safari-kokoro-tts repo that starts neural speech from any Option/Alt+clicked point on a webpage using the local Kokoro-82M model on demand (auto-starting on trigger and shutting down on close), caches synthesized sentences locally for 24 hours, and renders transport, progress, and reading-time controls.
todos:
  - id: implement-local-kokoro-bridge-server
    content: Create server/kokoro_server.py (stdlib ThreadingHTTPServer bound to 127.0.0.1:41587 running under kokoro-tts/.venv/bin/python with PYTORCH_ENABLE_MPS_FALLBACK=1, read-only local loading of kokoro-tts/models/{config.json,kokoro-v1_0.pth,voices/af_heart.pt} into one shared KModel + English KPipeline(lang_code="a") under threading.Lock() with post-lock disconnect/shutdown skip, Host/Origin/do_OPTIONS/X-Kokoro-Client/0..16384 Content-Length/Transfer-Encoding/timeout guards, in-memory 24kHz clipped PCM16 WAV output, POST /shutdown immediately flipping /health to 503 while draining MPS, and 300s idle-exit failsafe).
    status: pending
  - id: scaffold-manifest-and-shared-core
    content: Create extension/manifest.json (MV3 with storage and nativeMessaging permissions, no tabs permission or popup action, http://127.0.0.1/* host_permissions, and all_frames: false classic content_scripts), extension icons in extension/icons/, and extension/shared/tts-core.js as a classic globalThis.KokoroTTS IIFE with conditional module.exports (whitespace normalization, SHA-256 cache-key derivation, base64/Uint8Array conversion, Intl.Segmenter sentence segmentation with punctuation-only filtering and codepoint-safe <=350-char chunking, and cumulative character-weighted reading-time math).
    status: pending
  - id: implement-indexeddb-cache-and-background
    content: Implement extension/background/cache-store.js (IndexedDB kokoro_tts_cache_v1 with 24-hour expiresAt TTL, incremental (entryCount, totalBytes) tracking with ["expiresAt", "byteSize"] key-cursor O(evicted) pruning via objectStore.delete(cursor.primaryKey), and QuotaExceededError fallthrough) and extension/background/background.js (session-backed active-tab tracking via sender.tab.id + tabs.onRemoved + tabs.query({}) without tabs permission, cache-first lookup before waking Python, sendNativeMessage ENSURE_BACKEND coalescing, AbortController cancellation for superseded /tts calls, POST /shutdown with JSON {} on last tab/player close, singleflight request coalescing, and top-frame sender-verified routing).
    status: pending
  - id: implement-dom-reader-and-player-controller
    content: Implement classic globalThis.KokoroTTS IIFE scripts extension/content/dom-reader.js (caret hit-testing at Option/Alt+click coordinates, prose root scoping excluding script/style/noscript/template/svg/hidden/aria-hidden/display:none/visibility:hidden elements, computed block + <br> sentence flushing with inline continuity, 0-segment guard, and DOM Range mapping) and extension/content/player-controller.js (Web Audio AudioContext decode/playback on sliced ArrayBuffers, per-source playToken / onended detachment so Pause and intra-sentence Seek never false-advance while reusing the active AudioBuffer, in-place same-tab session replacement without SESSION_CLOSE, superseded fetch cancellation, 1-sentence lookahead prefetch, 180ms uncached skip debounce, and cumulative character-weighted reading time).
    status: pending
  - id: implement-content-ui-popup-and-native-wrapper
    content: Implement extension/content/content.css and classic IIFE extension/content/content.js (capture-phase isTrusted Option/Alt+click listener excluding contentEditable and ARIA interactive widgets, Shadow DOM "Read from here" pill and transport bar with Back, Play/Pause, Forth, progress bar, reading time, status/cache badge, Close button, and active-session-gated pagehide dispatching SESSION_CLOSE), and generate/patch --macos-only safari/ Xcode project (ad-hoc signed SafariWebExtensionHandler.swift waking non-sandboxed Kokoro Page Reader.app via kokororeader://wake, bundled server/kokoro_server.py resource, suppressed Main.storyboard window + applicationShouldTerminateAfterLastWindowClosed on headless wake, serialized child Process generations waiting for port 41587 release, and NSAllowsLocalNetworking).
    status: pending
  - id: add-tests-and-verify-builds
    content: Create automated tests in tests/extension.test.js (node --test including vm.Script classic-script parse checks, hidden-DOM/0-segment/<=350-char chunking, objectStore.delete(cursor.primaryKey) key-cursor pruning in O(evicted) steps, 0 idle-navigation wakeups, top-frame IPC guards, and superseded /tts abort) and tests/test_kokoro_server.py (kokoro-tts/.venv unittest asserting read-only local models/ loading, 0..16384 Content-Length/Transfer-Encoding/Host/Origin/do_OPTIONS/X-Kokoro-Client/af_heart guards, /health 503 shutdown draining, and post-lock disconnect skip), then verify safari/ builds cleanly via xcodebuild -scheme "Kokoro Page Reader" with ad-hoc signing.
    status: pending
isProject: false
---

## What

Safari on macOS has no built-in way to click an arbitrary sentence on a webpage and have it read aloud by the user's local Apple Silicon `Kokoro-82M` neural TTS setup with transport controls, reading-time feedback, and local sentence caching. Spawning a fresh Python/PyTorch CLI per sentence adds multi-second model-load lag, keeping a PyTorch MPS server running permanently wastes unified memory when not reading, and re-synthesizing already-heard sentences within the same day wastes local GPU/CPU cycles and battery.

## Goal

Create a new project at `safari-kokoro-tts` (reusing the existing Python 3.12 environment and cached `hexgrad/Kokoro-82M` weights in `kokoro-tts` without modifying that repo) that:

1. Shows a floating **"Read from here"** pill when the user `Option/Alt + clicks` on readable webpage prose.
2. Starts the local `Kokoro-82M` Python inference server on demand when uncached speech is requested, keeps `KModel` warm in memory across sentences while reading, and automatically shuts down both the Python server and helper host app when the extension player is closed (or the reading tab closes).
3. Caches synthesized `24 kHz` WAV sentence audio locally in IndexedDB for 24 hours (`86,400,000 ms`) keyed by `(voice, normalizedSentence)` so previously synthesized sentences play instantly from cache without even waking the Python process.
4. Displays an isolated Shadow DOM player bar with Play/Pause, Back, Forth, interactive progress bar and sentence counter, elapsed and remaining reading time, active-sentence highlight, and cache/engine status.

## Settled Decisions

- **Target platform**: macOS Safari only (`--macos-only` Xcode wrapper).
- **Repository location**: New folder `safari-kokoro-tts` under `Projects` (`kokoro-tts` remains untouched and read-only; its `.venv` and local `models/` weights are referenced directly).
- **TTS engine**: Local `hexgrad/Kokoro-82M` (`kokoro` Python package in `kokoro-tts/.venv`, local voice `af_heart` from `kokoro-tts/models/voices/af_heart.pt`, Apple Silicon `mps` with `PYTORCH_ENABLE_MPS_FALLBACK=1` and `cpu` fallback) instead of AI/ML API.
- **Process lifecycle**: Start the local Kokoro backend automatically when the extension is triggered (on uncached synthesis) and stop it automatically when the extension player/tab is closed.
- **Page trigger gesture**: `Option/Alt + click` on a point on the page reveals `"Read from here"`.
- **Local cache TTL**: 24 hours per synthesized sentence in IndexedDB on the extension background origin.

## Approach

### Architecture & On-Demand Lifecycle

```mermaid
sequenceDiagram
    participant Page as Content Script (Classic IIFE + Shadow DOM + AudioContext)
    participant BG as Background Script (MV3 Non-Persistent)
    participant IDB as IndexedDB (kokoro_tts_cache_v1, 24h TTL)
    participant AppEx as SafariWebExtensionHandler (.appex)
    participant Host as Kokoro Page Reader.app (Non-Sandboxed Accessory)
    participant Py as kokoro_server.py (127.0.0.1:41587, Local MPS KModel)

    Page->>Page: Option/Alt+click -> caret hit-test -> "Read from here" pill
    Page->>Page: Click "Read from here" -> unlock AudioContext & segment <=350c blocks
    Page->>BG: runtime.sendMessage({ type: "TTS_SYNTHESIZE", text }) (frameId === 0)
    BG->>IDB: Readonly get(SHA-256("af_heart\0" + normalizedText))
    alt Cache Hit (< 24h old)
        IDB-->>BG: { audioBytes, mimeType: "audio/wav" } (0 Python wakeups)
        BG-->>Page: { ok: true, audioBase64, mimeType, fromCache: true }
    else Cache Miss or Expired
        BG->>Py: GET http://127.0.0.1:41587/health
        opt Server Not Running or 503 Shutting Down
            BG->>AppEx: runtime.sendNativeMessage({ action: "ENSURE_BACKEND" })
            AppEx->>Host: NSWorkspace.open("kokororeader://wake", activates=false)
            Host->>Py: Wait old generation/port release -> spawn kokoro-tts/.venv/bin/python kokoro_server.py
            AppEx->>Py: Poll GET /health until 200 OK
            AppEx-->>BG: { ok: true }
        end
        BG->>Py: POST /tts (X-Kokoro-Client: safari-extension, { text, voice: "af_heart" })
        Py-->>BG: 24kHz PCM16 WAV bytes (read-only local models/, 0 HF network calls)
        BG->>IDB: Readwrite put({ key, audioBytes, expiresAt, byteSize }) + O(evicted) key-cursor prune
        BG-->>Page: { ok: true, audioBase64, mimeType: "audio/wav", fromCache: false }
    end
    Page->>Page: decodeAudioData(bytes.slice().buffer) -> play & prefetch i+1
    Page->>BG: Close button or active-session pagehide / tabs.onRemoved -> SESSION_CLOSE
    opt Last Active Reading Tab Closed
        BG->>Py: POST /shutdown (Content-Type: application/json, X-Kokoro-Client: safari-extension, "{}")
        Py->>Host: Flip /health -> 503, drain active MPS /tts, exit 0 -> current generation terminates Host App
    end
```

### 1. Sandbox-Safe On-Demand Local Kokoro Bridge (`server/` & `safari/`)

- **Why a two-part native bridge**: macOS PluginKit requires Safari `.appex` bundles to run inside App Sandbox (`com.apple.security.app-sandbox = true`), which blocks spawning external Homebrew/venv Python (`/opt/homebrew/opt/python@3.12/...`) or reading `~/Projects/kokoro-tts/models/` directly from `SafariWebExtensionHandler.swift`, and macOS Sonoma+ TCC (`kTCCServiceSystemPolicyAppData`) blocks non-sandboxed apps from reading `~/Library/Containers/...`. Instead:
  - **`SafariWebExtensionHandler.swift` (sandboxed `.appex`, ad-hoc signed)**: Built under the `--macos-only` `"Kokoro Page Reader"` Xcode scheme with ad-hoc code signing (`CODE_SIGN_STYLE=Manual`, `CODE_SIGNING_IDENTITY="-"`) so macOS PluginKit preserves `com.apple.security.app-sandbox = true` and `com.apple.security.network.client = true` alongside `NSAllowsLocalNetworking = true`. On `ENSURE_BACKEND`, it checks `http://127.0.0.1:41587/health`; if unreachable or `503` (draining shutdown), it opens `kokororeader://wake` via `NSWorkspace.shared.open` with `activates = false` and `addsToRecentItems = false` (keeping Safari focused) and polls `/health` every `200 ms` (up to `25 s`) until `200 OK` before replying to `background.js`. If LaunchServices has not registered the host app yet, it returns an actionable error instructing the user to open `Kokoro Page Reader.app` once.
  - **`Kokoro Page Reader.app` (non-sandboxed containing app)**: Declares `CFBundleURLSchemes = ["kokororeader"]`, `NSAllowsLocalNetworking = true`, and includes `server/kokoro_server.py` in its Copy Bundle Resources phase. `Main.storyboard` sets the onboarding window `visibleAtLaunch="NO"` (only shown when the user launches the app directly without a `kokororeader://wake` URL event) and `AppDelegate.applicationShouldTerminateAfterLastWindowClosed` returns `false` while running headlessly under `.accessory` activation policy (no Dock icon or window steal). Child Python processes are tracked by a serialized monotonic `processGeneration`: when `kokororeader://wake` arrives while a previous generation is exiting, the host app waits for the old `Process` and port `41587` to release before spawning `kokoro-tts/.venv/bin/python` (`KOKORO_PYTHON` override or default `~/Projects/kokoro-tts/.venv/bin/python`) on bundled `kokoro_server.py` with `PYTORCH_ENABLE_MPS_FALLBACK=1`, and `terminationHandler` calls `NSApp.terminate(nil)` only if its `generation` is still current and no wake is pending (`applicationWillTerminate` sends `SIGTERM` to any live child `Process`).
- **`server/kokoro_server.py` (zero new pip dependencies, 100% offline local weights)**:
  - Uses Python 3.12 stdlib `ThreadingHTTPServer(("127.0.0.1", 41587))`, `wave`, `io.BytesIO`, `select`, `socket`, and `threading.Lock` plus installed `torch`, `numpy`, and `kokoro` (`0.9.4`).
  - **Direct read-only local model loading & MPS safety**: Resolves `MODELS_DIR` from `KOKORO_MODELS_DIR` or default `~/Projects/kokoro-tts/models` and loads `KModel(repo_id="hexgrad/Kokoro-82M", config=str(MODELS_DIR / "config.json"), model=str(MODELS_DIR / "kokoro-v1_0.pth")).to(device).eval()` (`"mps"` when `torch.backends.mps.is_available()`, else `"cpu"`), a single `KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M", model=shared_model)`, and preloaded `torch.load(MODELS_DIR / "voices" / "af_heart.pt", map_location="cpu", weights_only=True)` (matching `kokoro-tts/tts.py` with `0` `hf_hub_download` network calls and `0` writes into `kokoro-tts/`). Wraps inference in one `threading.Lock()`, immediately skipping `pipeline(...)` after acquiring the lock if `shutting_down` is set or the client socket has already disconnected (`MSG_PEEK | MSG_DONTWAIT`).
  - **In-memory WAV encoding**: Concatenates `result.audio.detach().cpu().numpy()` chunks, clamps with `np.clip(audio, -1.0, 1.0)` before scaling to `int16` (`32767`) to prevent peak wrap-around clicks, rejects `0`-sample outputs with HTTP `422` (preventing 24-hour empty-audio cache poisoning), and returns `audio/wav` bytes from memory (`0` disk writes).
  - **Coordinated shutdown & idle failsafe**: On `POST /shutdown`, immediately sets `shutting_down = True` so `GET /health` returns `503 Service Unavailable`, triggers `server.shutdown()` on a background thread so `ThreadingHTTPServer` cleanly drains any in-flight MPS `/tts` call before closing port `41587` and exiting `0`, and runs a `300 s` idle watchdog timer so a Safari force-quit (`Cmd+Q`) never leaves `Kokoro-82M` resident indefinitely.

### 2. Localhost Security & Extension Trust Boundaries

- **Blocking localhost CSRF, DNS rebinding, framing bugs & path traversal in `kokoro_server.py`**:
  - Set a per-request socket `timeout = 10` on the HTTP handler to prevent idle connections from pinning worker threads.
  - Enforce `Host == "127.0.0.1:41587"` on all requests to defeat DNS rebinding, and reject any request containing a `Transfer-Encoding` header (`400 Bad Request`).
  - Implement `do_OPTIONS` returning `204 No Content` with `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, X-Kokoro-Client`, and `Vary: Origin` **only** when `Origin` matches `^safari-web-extension://[0-9a-fA-F-]+$`; reject all other `OPTIONS` preflights and any request carrying a non-matching `Origin` header with `403 Forbidden`.
  - Require `X-Kokoro-Client: safari-extension`, `Content-Type: application/json`, and `0 <= int(Content-Length) <= 16384` enforced before `self.rfile.read(length)` on `POST /tts` and `POST /shutdown` (`POST /shutdown` accepts `{}` or `0`-byte body; negative, non-integer, missing, or `> 16384` `Content-Length` is rejected with `400`/`411`/`413`, preventing unbounded `rfile.read(-1)`).
  - Validate `voice` strictly as `"af_heart"` (defaulting omitted `voice` to `"af_heart"` and rejecting `.pt` paths, `../` traversal, or non-local voices with `400`) and bound `text` to `1..500` characters.
  - Keep `kokororeader://wake` strictly parameterless (cannot stop playback or override binary/model paths).
- **Extension context & permission hardening**:
  - Omit the `"tabs"` permission from `extension/manifest.json` (`permissions: ["storage", "nativeMessaging"]` only) and declare `"all_frames": false` on `content_scripts`.
  - Require `event.isTrusted === true` on gesture and Shadow DOM control clicks in `content.js`.
  - Require `sender.id === browser.runtime.id && Boolean(sender.tab?.id) && sender.frameId === 0` on all `runtime.onMessage` routes (`TTS_SYNTHESIZE`, `TTS_CANCEL`, and `SESSION_CLOSE`) in `background.js`.
  - Render all DOM text strictly via `textContent` / DOM APIs (never `innerHTML`).

### 3. Gesture Hit-Testing, Extraction, CSP-Safe Audio & 24h Cache

- **Classic script packaging for Safari MV3 + Node tests**: Author `extension/shared/tts-core.js`, `extension/content/dom-reader.js`, `extension/content/player-controller.js`, `extension/content/content.js`, `extension/background/cache-store.js`, and `extension/background/background.js` as classic non-module IIFEs attaching to `globalThis.KokoroTTS` with `if (typeof module === "object" && module.exports)` exports for `node --test`, avoiding ES module `import`/`export` `SyntaxError` in Safari MV3 `content_scripts`.
- **Capture-phase `Option/Alt + click`**: Listen on `click` (capture) for `event.isTrusted && event.altKey && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey`. Ignore clicks inside `#kokoro-tts-host`, non-HTML documents, non-collapsed text selections, `element.isContentEditable` (covering `contenteditable=""` and `"plaintext-only"`), `<input>`, `<textarea>`, `<select>`, `<button>`, `<summary>`, `<label>`, `<audio>`, `<video>`, and interactive ARIA widget roles (`button, tab, menuitem, option, treeitem, switch, checkbox, combobox, slider, spinbutton, textbox`). When a prose text node is hit within `<= 24px` of `(clientX, clientY)` (`caretPositionFromPoint` / `caretRangeFromPoint`), call `event.preventDefault()` and `event.stopPropagation()` so macOS Safari does not download inline `<a href>` links, and show `"Read from here"`.
- **Filtered block-aware segmentation & Custom Highlight**: Scope to closest `<article>`, `<main>`, or `[role="main"]` (fallback `document.body`), rejecting `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `[hidden]`, `[aria-hidden="true"]`, and computed `display: none` / `visibility: hidden` subtrees. Flush `Intl.Segmenter` sentence boundaries on `<br>` and computed CSS block boundaries (`block`, `list-item`, `table-*`, `flex`, `grid`, headings, paragraphs, `<dt>`/`<dd>`, etc.) while preserving inline spans/links, drop punctuation-only segments, split *any* segment `> 350` chars on clause/word boundaries with a UTF-16 codepoint-safe `<= 350`-char hard fallback (staying safely inside `Kokoro-82M`'s `510`-phoneme window without `ps[:510]` truncation), guard `0`-segment extractions cleanly (dismissing the pill / showing non-playable notice without `0 / 0` `NaN` state), and highlight the active sentence `Range` via `CSS.highlights.set("kokoro-tts-current", new Highlight(range))` with zero DOM mutation.
- **Web Audio transport, in-place session replacement & reading time**:
  - Unlock `AudioContext` synchronously inside the `"Read from here"` click handler, `await audioContext.resume()` whenever `state !== "running"`, and decode `bytes.slice().buffer` via `decodeAudioData` (bypassing host-page `media-src` CSP and WebKit buffer detachment).
  - Attach a monotonically increasing `playToken` and clear `source.onended = null` before `source.stop()` so **Pause** and intra-sentence **Seek** never false-advance to `i + 1`; intra-sentence seek restarts from the already-decoded `AudioBuffer` (`0` IPC/DB/decode calls). Re-clicking `"Read from here"` in the same tab replaces the active player session in-place (aborting stale synthesis without dispatching `SESSION_CLOSE` so the warm Python model stays alive).
  - Controls: **Back**, **Play/Pause**, **Forth**, clickable **Progress bar** (`k / N` + intra-sentence progress), **Reading time** (`elapsed` / `remaining` calibrated from cumulative character-weighted speech rate `totalDecodedDuration / totalDecodedChars` blended with a `15 chars/s` initial prior so spaceless/CJK and 1-word headings never divide by zero or skew), status badge (`Cached` / `Starting Kokoro…` / `Synthesizing…` / error), and **Close** (`SESSION_CLOSE`). `pagehide` dispatches `SESSION_CLOSE` **only** when `hasActiveSession === true` (`0` MV3 background wakeups on idle page navigations).
- **24-hour IndexedDB cache & cost bounds**:
  - `kokoro_tts_cache_v1` stores `{ key, audioBytes: ArrayBuffer, mimeType: "audio/wav", createdAt, expiresAt: createdAt + 86_400_000, byteSize }` with compound index `["expiresAt", "byteSize"]`.
  - Read hits are `readonly` (`0` writes, `0` cursor scans on hit) and skip `ENSURE_BACKEND`; expired entries delete on read miss; `cache-store.js` seeds `(entryCount, totalBytes)` once on first write per background wake via `index("expiresAt_byteSize").openKeyCursor()` (`0` audio blobs deserialized) and prunes expired (`expiresAt <= now`) plus oldest overflow entries (`> 500` entries or `> 100 MB`) in `O(evicted)` cursor steps calling `objectStore.delete(cursor.primaryKey)` (avoiding `InvalidStateError` on key-only `cursor.delete()`); `QuotaExceededError` falls through to uncached synthesis.
  - Bounds synthesis fan-out with 1-sentence lookahead prefetch (only after `i` starts playing), `180 ms` skip debounce on uncached sentences, `AbortController` cancellation of superseded `/tts` requests, `inFlightByKey` singleflight coalescing, and `storage.session`-backed `activeTabIds` tracking reconciled against `browser.tabs.query({})` and `browser.tabs.onRemoved` without `"tabs"` permission.

## Files to Touch

All files below are new inside `safari-kokoro-tts/` (`kokoro-tts/` is read-only and unmodified):

- `server/kokoro_server.py` *(new)* — Loopback `127.0.0.1:41587` Kokoro-82M HTTP server (read-only local `kokoro-tts/models/` loading, shared `KModel` + English `KPipeline`, `threading.Lock` + post-lock disconnect/shutdown skip, security/CORS/framing guards, in-memory WAV output, `/health`, `/tts`, `/shutdown` `503` drain, `300 s` idle watchdog).
- `extension/manifest.json` *(new)* — Safari MV3 manifest (`permissions: ["storage", "nativeMessaging"]`, `host_permissions: ["http://127.0.0.1/*"]`, non-persistent background scripts, `all_frames: false` classic content scripts, no `"tabs"` permission or popup).
- `extension/icons/icon-16.png`, `icon-32.png`, `icon-48.png`, `icon-128.png`, `icon-256.png` *(new)* — Extension icons.
- `extension/shared/tts-core.js` *(new)* — Classic `globalThis.KokoroTTS` IIFE for normalization, SHA-256 key, base64/`Uint8Array` codec, `Intl.Segmenter` + universal `<= 350`-char codepoint-safe chunker, and cumulative character-weighted reading-time math.
- `extension/background/cache-store.js` *(new)* — IndexedDB `kokoro_tts_cache_v1` with 24h TTL, incremental `(entryCount, totalBytes)` tracking, `O(evicted)` key-cursor pruning via `objectStore.delete(cursor.primaryKey)`, and error fallthrough.
- `extension/background/background.js` *(new)* — Top-frame sender-verified router, cache-first lookup, `ENSURE_BACKEND` + `AbortController`-cancellable `/tts` + `/shutdown` lifecycle manager (`storage.session` + `tabs.onRemoved` + `tabs.query({})`), and singleflight coalescer.
- `extension/content/dom-reader.js` *(new)* — Classic IIFE for point caret hit-testing, prose root scoping excluding `<script>`/`<style>`/hidden subtrees, computed block + `<br>` boundary flushing, `0`-segment handling, and sentence `Range` mapping.
- `extension/content/player-controller.js` *(new)* — Classic IIFE `AudioContext` playback/seek controller with `playToken`/`onended` guard, active `AudioBuffer` reuse on seek, in-place same-tab session replacement, 1-ahead prefetch, `180 ms` skip debounce, superseded synthesis cancellation, and character-weighted reading-time tracker.
- `extension/content/content.css` *(new)* — `::highlight(kokoro-tts-current)` active sentence highlight rule.
- `extension/content/content.js` *(new)* — Classic IIFE capture-phase `Option/Alt + click` listener, Shadow DOM `"Read from here"` pill, docked player bar, and active-session-gated `pagehide` handler.
- `safari/` *(new, generated & patched)* — `--macos-only` Xcode project (`"Kokoro Page Reader"` scheme, ad-hoc signed) from `xcrun safari-web-extension-converter --macos-only --force`, patched with `SafariWebExtensionHandler.swift` (`ENSURE_BACKEND`), non-sandboxed accessory host app (`kokororeader://wake`, bundled `server/kokoro_server.py` resource, suppressed `Main.storyboard` window + `applicationShouldTerminateAfterLastWindowClosed` on headless wake, serialized child `Process` generations), `com.apple.security.network.client`, and `NSAllowsLocalNetworking`.
- `tests/extension.test.js` *(new)* — `node --test` suite for classic-script parsing (`vm.Script`), DOM filtering/segmentation/`<= 350`-char chunking/`0`-segment handling, cache TTL/`objectStore.delete(cursor.primaryKey)` `O(evicted)` pruning, player pause/seek/prefetch/debounce/abort, idle `pagehide` suppression, same-tab re-triggering, lifecycle shutdown, and top-frame IPC security.
- `tests/test_kokoro_server.py` *(new)* — Python `unittest` suite verifying read-only local `models/` path wiring (`0` `hf_hub_download` calls), WAV clipping, `0`-sample `422`, `threading.Lock` serialization + post-lock disconnect skip, `af_heart` voice check, `0..16384` `Content-Length`/`Transfer-Encoding`/`Host`/`Origin`/`do_OPTIONS`/`X-Kokoro-Client` guards, and `/shutdown` `503` draining.

## How We Will Know It Worked

1. **Automated JS unit & cost/security tests (`node --test tests/extension.test.js`)**:
   - **Classic script & extraction/chunk edge cases**: Every script in `extension/shared/`, `extension/content/`, and `extension/background/` parses cleanly under `new vm.Script(code)` (`0` ES module `import`/`export` tokens); `<script>`, `<style>`, `[hidden]`, `[aria-hidden="true"]`, and `display: none` nodes are excluded; unpunctuated `<h2>` + `<p>`, `<div>`, and `<br>` lines stay separate sentences; `0`-segment clicks exit cleanly without `NaN` time/progress; abbreviations stay intact; long sentences and spaceless/CJK strings split cleanly `<= 350` chars.
   - **Cache reuse, zero-wakeup & `O(evicted)` key-cursor bounds**: Second synthesis of the same `("af_heart", sentence)` within 24h asserts `ensureBackendCalls === 0`, `httpTtsCalls === 0`, `idbPutCount === 0`, and `fromCache === true`; the IDB test double throws `InvalidStateError` if `cursor.delete()` is called on `openKeyCursor()` and verifies `objectStore.delete(cursor.primaryKey)` is used with `blobReadCount === 0` and `O(evicted)` cursor steps on steady-state writes (`<= 1` step when `evicted === 0`); `QuotaExceededError` falls back to uncached audio.
   - **Fan-out, seek, abort & lifecycle bounds**: Idle page navigation (`pagehide` with no active session) dispatches `0` `runtime.sendMessage` calls; starting a 40-sentence session dispatches at most `2` `/tts` calls (`0` and `1`); 5 rapid `next()` clicks within `180 ms` dispatch `1` `/tts` call and abort superseded in-flight `/tts` fetches; `pause -> intra-sentence seek -> resume` does not advance sentence index and performs `0` IPC/DB/`decodeAudioData` calls; re-triggering `"Read from here"` in the same tab dispatches `0` `/shutdown` calls; closing the last active reading tab or clicking Close dispatches `POST /shutdown` (`{}`) exactly once.
   - **Extension security**: `manifest.json` omits `"tabs"` and sets `all_frames: false`; rejects untrusted (`isTrusted === false`) clicks, foreign `sender.id`, missing `sender.tab.id`, and iframe messages (`sender.frameId !== 0`).
2. **Automated Python server tests (`kokoro-tts/.venv/bin/python -m unittest tests/test_kokoro_server.py`)**:
   - Verifies `kokoro_server.py` loads local `config.json`, `kokoro-v1_0.pth`, and `voices/af_heart.pt` with `0` `hf_hub_download` calls; valid `POST /tts` returns `24 kHz` mono `PCM_16` WAV with `[-1, 1]` clipping; `do_OPTIONS` returns CORS allow headers for `Origin: safari-web-extension://<uuid>` and `403` for web origins; rejects `Host != 127.0.0.1:41587`, `Origin: https://example.com`, missing `X-Kokoro-Client`, `Transfer-Encoding: chunked`, `Content-Length: -1` or `> 16384`, `voice="../bad.pt"` or `voice="bf_emma"`, and `0`-sample audio (`422`); verifies disconnected queued sockets skip MPS inference after acquiring `threading.Lock`, and `POST /shutdown` (`{}`) immediately flips `/health` to `503` while draining an active `/tts` call before exiting `0`.
3. **macOS Xcode build & live Kokoro smoke verification**:
   - Build `safari/` via `xcodebuild -project safari/"Kokoro Page Reader.xcodeproj" -scheme "Kokoro Page Reader" -configuration Debug CODE_SIGN_STYLE=Manual CODE_SIGNING_IDENTITY="-" DEVELOPMENT_TEAM="" build` with exit code `0`, verify `Kokoro Page Reader.app/Contents/Resources/kokoro_server.py` exists and `codesign -d --entitlements -` shows sandbox + network client entitlements on the `.appex`, and run a live `kokoro_server.py` synthesis smoke check confirming `af_heart` generates playable WAV audio offline on Apple Silicon MPS and exits cleanly on `/shutdown`.

## Out of Scope

- Modifying files or installing extra packages inside `kokoro-tts/`.
- iOS / iPadOS Safari targets and Mac App Store sandboxing/notarization of bundled Python runtimes.
- Cloud TTS providers (AI/ML API, ElevenLabs, OpenAI) or remote sync.
- Word-level phoneme timestamp highlighting or pitch-shifted playback speed controls.
