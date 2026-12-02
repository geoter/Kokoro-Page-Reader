#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KOKORO_TARGET_DIR="${KOKORO_SOURCE_DIR:-"$(cd "$ROOT_DIR/.." && pwd)/kokoro-tts"}"
VENV_DIR="$KOKORO_TARGET_DIR/.venv"
MODELS_DIR="$KOKORO_TARGET_DIR/models"
VOICES_DIR="$ROOT_DIR/server/voices"

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: 'uv' is required. Install it from https://docs.astral.sh/uv/" >&2
  exit 1
fi

echo "==> Ensuring Python 3.12 and virtual environment at $VENV_DIR..."
uv python install 3.12 >/dev/null
mkdir -p "$KOKORO_TARGET_DIR" "$MODELS_DIR/voices" "$VOICES_DIR"

if [[ ! -x "$VENV_DIR/bin/python" ]]; then
  uv venv --python 3.12 "$VENV_DIR"
fi

echo "==> Installing Kokoro-82M Python dependencies..."
uv pip install --python "$VENV_DIR/bin/python" \
  "kokoro==0.9.4" \
  "torch>=2.5" \
  "numpy" \
  "soundfile" \
  "huggingface_hub" \
  "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl"

echo "==> Downloading local Kokoro-82M weights and 28 English voices..."
"$VENV_DIR/bin/python" - "$MODELS_DIR" "$VOICES_DIR" <<'PY'
from pathlib import Path
import shutil
import sys
import urllib.request

models_dir = Path(sys.argv[1])
voices_out = Path(sys.argv[2])
(models_dir / "voices").mkdir(parents=True, exist_ok=True)
voices_out.mkdir(parents=True, exist_ok=True)

base_files = {
    "config.json": "https://huggingface.co/hexgrad/Kokoro-82M/resolve/main/config.json",
    "kokoro-v1_0.pth": "https://huggingface.co/hexgrad/Kokoro-82M/resolve/main/kokoro-v1_0.pth",
}
for name, url in base_files.items():
    dest = models_dir / name
    if not dest.is_file() or dest.stat().st_size == 0:
        print(f"Downloading {name}...")
        urllib.request.urlretrieve(url, dest)

english_voices = [
    "af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore",
    "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
    "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam",
    "am_michael", "am_onyx", "am_puck", "am_santa",
    "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
    "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
]
for voice in english_voices:
    dest = voices_out / f"{voice}.pt"
    if not dest.is_file() or dest.stat().st_size < 100_000:
        url = f"https://huggingface.co/hexgrad/Kokoro-82M/resolve/main/voices/{voice}.pt"
        print(f"Downloading voices/{voice}.pt...")
        urllib.request.urlretrieve(url, dest)
    mirror = models_dir / "voices" / f"{voice}.pt"
    if not mirror.is_file():
        shutil.copy2(dest, mirror)
PY

echo "==> Local Kokoro environment ready at $KOKORO_TARGET_DIR"
