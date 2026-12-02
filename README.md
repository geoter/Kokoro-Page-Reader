<p align="center">
  <img src="extension/icons/icon-128.png" width="96" height="96" alt="Kokoro Page Reader Icon">
</p>

<h1 align="center">Kokoro Page Reader (Safari)</h1>

<p align="center">
  A macOS Safari Manifest V3 Web Extension that reads any webpage aloud from any <code>⌥ Option + click</code> point using your local Apple Silicon <a href="https://huggingface.co/hexgrad/Kokoro-82M"><strong>Kokoro-82M</strong></a> neural TTS model — 100% offline, on-demand, and zero cloud APIs.
</p>

## Screenshots

| Trigger (`⌥ Option + click`) | Expanded Player | Minimized Compact Pill |
| :---: | :---: | :---: |
| <img src="docs/images/read-from-here-pill.png" alt="Read from here pill" width="240"> | <img src="docs/images/player-expanded.jpg" alt="Expanded Kokoro player" width="380"> | <img src="docs/images/player-minimized.jpg" alt="Minimized compact pill player" width="320"> |

## Sample Audio

> Voice: `af_heart` — *"Welcome to Kokoro Page Reader. Option-click any sentence in Safari to hear it read aloud offline on Apple Silicon."*

**[▶ Play Sample Audio (M4A)](https://github.com/geoter/Kokoro-Page-Reader/raw/main/docs/media/sample-kokoro.m4a)** · **[▶ Play Sample Video (MP4)](https://github.com/geoter/Kokoro-Page-Reader/raw/main/docs/media/sample-kokoro.mp4)**

## Features

- **Click-to-read anywhere**: `⌥ Option + click` any sentence to reveal **Read from here**; once the player is open, `⌥ Option + click` jumps directly to any other sentence without an extra click.
- **On-demand local Kokoro-82M lifecycle**: Wakes `Kokoro Page Reader.app` headlessly in the background only when uncached audio is requested, keeps `KModel` warm on Apple Silicon `mps` across sentences, and cleanly shuts down both Python and the helper app when you close the player or tab (plus a `300 s` idle failsafe).
- **28 local English voices (US & UK)**: Choose between 28 `af_*` / `am_*` / `bf_*` / `bm_*` voices. Voices used for **more than 20 sentences** are automatically promoted into a **Favorites** group at the top of the selector.
- **24-hour IndexedDB sentence cache**: Synthesized `24 kHz` WAV audio is cached locally per `(voice, normalizedSentence)` for 24 hours (`500` entries / `100 MB` cap), playing instantly with zero Python wakeups on cache hits.
- **Compact & expandable Shadow DOM player**:
  - Starts expanded with **Back / Play-Pause / Forth**, **Slow / Fast** (`0.75×`–`2.0×`) speed controls, voice selector, clickable intra-sentence scrubber, and calibrated elapsed/remaining reading time.
  - Auto-minimizes after **5 seconds** of playback into a rounded bottom-right pill (`Previous`, `Play/Pause`, `Next`, `Expand`), staying minimized until you click **Expand**.
- **Active sentence highlighting**: Uses the CSS Custom Highlight API (`::highlight(kokoro-tts-current)`) without mutating page DOM.

---

## Option 1: Install the Standalone App Directly (End Users)

If you have a packaged **`Kokoro Page Reader.app`** (either from Releases or built once with `./scripts/build-standalone-app.sh`):

> The standalone `.app` (~1.5 GB) bundles its own isolated Python 3.12 runtime, PyTorch/Kokoro dependencies, `Kokoro-82M` weights, and all 28 English voices inside `Contents/Resources/` — no external Python or Homebrew setup is required.

1. Drag **`Kokoro Page Reader.app`** into `/Applications`.
2. Double-click **`/Applications/Kokoro Page Reader.app`** once so macOS LaunchServices registers both the Safari extension and the `kokororeader://` wake URL scheme.
3. Click **Quit and Open Safari Extensions Preferences…** in the onboarding window.
4. *(Only if using an ad-hoc / unsigned build)* In Safari, open **Safari → Settings → Advanced**, check **Show features for web developers**, and enable **Develop → Allow Unsigned Extensions**.
   > Team-signed builds persist automatically across Safari restarts without needing **Allow Unsigned Extensions**.
5. In **Safari → Settings → Extensions**, enable **Kokoro Page Reader** and choose **Always Allow on Every Website…**.

### How to Use

- Hold **`⌥ Option`** and **single-click** any sentence on a webpage, then click **Read from here**.
- While the player is active (expanded or minimized), **`⌥ Option + click`** another sentence to jump straight there.
- Use **Slow / Fast** (`0.75×`–`2.0×`) or click the `1.0×` readout to reset speed, switch voices from the dropdown, or click **Expand** on the minimized pill to bring back the full bar.
- Click **`×`** (or close the tab) to stop reading and shut down the background Kokoro process.

---

## Option 2: Local Developer Setup (Build from Source)

### Prerequisites

- macOS on **Apple Silicon** (`arm64`)
- **Xcode** (command-line tools / `xcodebuild` and `xcrun`)
- **[uv](https://docs.astral.sh/uv/)** (manages standalone Python 3.12 and dependencies)
- **Node.js 20+** (for running the extension JS test suite)

### 1. Clone the Repository

```bash
git clone https://github.com/geoter/Kokoro-Page-Reader.git
cd Kokoro-Page-Reader
```

### 2. Set Up Local Kokoro-82M Environment & Weights

Run the setup script to create `../kokoro-tts/.venv` (Python 3.12 with `kokoro==0.9.4`, `torch`, `numpy`, `en_core_web_sm`) and download `config.json`, `kokoro-v1_0.pth`, and all 28 English voice `.pt` files into `../kokoro-tts/models` and `server/voices/`:

```bash
chmod +x scripts/setup-local-kokoro.sh
./scripts/setup-local-kokoro.sh
```

> You can override the target directory with `KOKORO_SOURCE_DIR=/path/to/kokoro-tts ./scripts/setup-local-kokoro.sh`.

### 3. Build & Install

Choose **either** a self-contained `/Applications` bundle **or** an Xcode development build:

#### A. Build the Self-Contained Standalone `.app` (Recommended)

Packages the Release app, embeds a standalone `cpython-3.12` runtime + site-packages + `Kokoro-82M` weights + 28 voices, deep-signs all Mach-O binaries, installs to `/Applications/Kokoro Page Reader.app`, and registers the extension with `pluginkit`:

```bash
# Signed with your Apple Development team (replace with your Team ID):
DEVELOPMENT_TEAM=<YOUR_TEAM_ID> ./scripts/build-standalone-app.sh

# Or ad-hoc signed locally (requires Develop > Allow Unsigned Extensions in Safari):
CODE_SIGN_IDENTITY="-" DEVELOPMENT_TEAM="" ./scripts/build-standalone-app.sh
```

#### B. Run Directly from Xcode (Fast Iteration)

1. Open `safari/Kokoro Page Reader.xcodeproj` in Xcode.
2. Under **Signing & Capabilities** for **both** targets (`Kokoro Page Reader` and `Kokoro Page Reader Extension`), select your **Team** (or set both to Sign to Run Locally).
3. Build & Run (**⌘R**). When run directly from Xcode, `AppDelegate.swift` automatically falls back to `~/Projects/kokoro-tts/.venv/bin/python` and `~/Projects/kokoro-tts/models`.
4. To avoid Safari showing **two** copies of the extension (`DerivedData` + `/Applications`), remove whichever copy you aren't actively using and check:
   ```bash
   pluginkit -m -D -v -i com.kokoro.Kokoro-Page-Reader.Extension
   ```

---

## Running Tests

```bash
# Extension unit & security tests (Node.js built-in runner)
node --test tests/extension.test.js

# Local Kokoro HTTP bridge server tests
../kokoro-tts/.venv/bin/python -m unittest -v tests/test_kokoro_server.py
```

---

## Architecture Overview

| Path | Role |
| --- | --- |
| `extension/manifest.json` | Safari MV3 manifest (`storage`, `nativeMessaging`, `http://127.0.0.1/*`, top-frame classic scripts) |
| `extension/shared/tts-core.js` | Normalization, SHA-256 `(voice, text)` cache keys, `Intl.Segmenter` + `<= 350`-char chunking, speed & Favorites grouping |
| `extension/background/cache-store.js` | IndexedDB `kokoro_tts_cache_v1` with 24h TTL and `O(evicted)` key-cursor pruning |
| `extension/background/background.js` | Top-frame IPC router, cache-first lookup, native wake coalescing, singleflight `/tts`, `/shutdown` lifecycle |
| `extension/content/dom-reader.js` | Caret hit-testing, prose root scoping, hidden-DOM filtering, block-aware segmentation & DOM `Range` mapping |
| `extension/content/player-controller.js` | Web Audio `AudioContext` playback/seek, `Slow`/`Fast` rate scaling, 1-ahead prefetch, `180 ms` skip debounce |
| `extension/content/content.js` | Shadow DOM pill/player UI, 5s auto-minimize pill, voice selector + `Favorites`, active CSS Custom Highlight |
| `server/kokoro_server.py` | Loopback `127.0.0.1:41587` HTTP server with strict `Host`/`Origin`/header/size guards & MPS drain on `/shutdown` |
| `safari/` | Non-sandboxed `.accessory` macOS wake host (`kokororeader://wake`) + sandboxed `.appex` native handler |
| `scripts/` | `setup-local-kokoro.sh` and `build-standalone-app.sh` |

---

## Troubleshooting

- **Two extensions appear in Safari Settings → Extensions**: Check `pluginkit -m -D -v -i com.kokoro.Kokoro-Page-Reader.Extension`. If both an Xcode `DerivedData` build and `/Applications/Kokoro Page Reader.app` are registered, delete the `DerivedData` folder and re-register `/Applications/Kokoro Page Reader.app`:
  ```bash
  /System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister -f -R -trusted "/Applications/Kokoro Page Reader.app"
  ```
- **Nothing happens on `⌥ Option + click`**: Make sure you use **`⌥ Option` + single left-click** (not `fn`, not double-click), and verify website access is granted under **Safari → Settings → Extensions → Kokoro Page Reader → Always Allow on Every Website…**.
- **Server stays warm or fails to wake**: Open `/Applications/Kokoro Page Reader.app` once directly so LaunchServices registers `kokororeader://wake`. Note that the background server also auto-exits after `300 s` of inactivity.
