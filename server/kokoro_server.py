#!/usr/bin/env python3
"""Localhost HTTP bridge server for on-demand Kokoro-82M speech synthesis."""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import sys
import threading
import time
from typing import Any, Callable
import wave

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
_BUNDLED_MODELS_DIR = Path(__file__).resolve().parent / "models"
_DEFAULT_MODELS_DIR = Path.home() / "Projects" / "kokoro-tts" / "models"
os.environ.setdefault(
    "HF_HOME",
    str(Path.home() / "Library" / "Caches" / "com.kokoro.Kokoro-Page-Reader" / "hf_cache"),
)
os.environ.setdefault("HF_HUB_OFFLINE", "1")

import numpy as np
import torch

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 41587
SAMPLE_RATE = 24000
MAX_CONTENT_LENGTH = 16384
MAX_TEXT_LENGTH = 500
ALLOWED_VOICE = "af_heart"
DEFAULT_VOICE = "af_heart"
VOICE_ID_PATTERN = re.compile(r"^[ab][fm]_[a-z]+$")
CLIENT_HEADER = "X-Kokoro-Client"
CLIENT_HEADER_VALUE = "safari-extension"
DEFAULT_IDLE_TIMEOUT_SECONDS = 300.0
ORIGIN_PATTERN = re.compile(r"^safari-web-extension://[0-9a-fA-F-]+$")


@dataclass
class LoadedKokoroEngine:
    """Loaded Kokoro model, pipeline(s), and voice tensors."""

    device: str
    model: Any
    pipeline: Any
    voices: dict[str, Any]
    pipelines: dict[str, Any] = field(default_factory=dict)


@dataclass
class ServerState:
    """Shared runtime state across request threads."""

    engine: LoadedKokoroEngine
    expected_host: str = f"{DEFAULT_HOST}:{DEFAULT_PORT}"
    idle_timeout_seconds: float = DEFAULT_IDLE_TIMEOUT_SECONDS
    inference_lock: threading.Lock = field(default_factory=threading.Lock)
    state_lock: threading.Lock = field(default_factory=threading.Lock)
    shutting_down: bool = False
    last_activity: float = field(default_factory=time.monotonic)
    shutdown_callback: Callable[[], None] | None = None

    def touch(self) -> None:
        with self.state_lock:
            self.last_activity = time.monotonic()

    def is_shutting_down(self) -> bool:
        with self.state_lock:
            return self.shutting_down

    def request_shutdown(self) -> None:
        callback: Callable[[], None] | None = None
        with self.state_lock:
            if not self.shutting_down:
                self.shutting_down = True
                callback = self.shutdown_callback
        if callback is not None:
            def _drain_and_shutdown() -> None:
                with self.inference_lock:
                    pass
                callback()

            threading.Thread(target=_drain_and_shutdown, daemon=True, name="kokoro-shutdown").start()


def resolve_models_dir() -> Path:
    """Return configured local models directory (env -> bundled -> ~/Projects/kokoro-tts/models)."""
    env_dir = os.environ.get("KOKORO_MODELS_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    if (_BUNDLED_MODELS_DIR / "config.json").is_file() and (_BUNDLED_MODELS_DIR / "kokoro-v1_0.pth").is_file():
        return _BUNDLED_MODELS_DIR.resolve()
    return _DEFAULT_MODELS_DIR.resolve()


def load_local_engine(models_dir: Path | None = None) -> LoadedKokoroEngine:
    """Load Kokoro-82M weights and local voices strictly from local disk."""
    from kokoro import KModel, KPipeline

    resolved_dir = (models_dir or resolve_models_dir()).resolve()
    config_path = resolved_dir / "config.json"
    weights_path = resolved_dir / "kokoro-v1_0.pth"
    voices_dir = resolved_dir / "voices"
    default_voice_path = voices_dir / f"{DEFAULT_VOICE}.pt"

    for required in (config_path, weights_path, default_voice_path):
        if not required.is_file():
            raise FileNotFoundError(f"Required Kokoro model file missing: {required}")

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = (
        KModel(
            repo_id="hexgrad/Kokoro-82M",
            config=str(config_path),
            model=str(weights_path),
        )
        .to(device)
        .eval()
    )
    pipeline_a = KPipeline(
        lang_code="a",
        repo_id="hexgrad/Kokoro-82M",
        model=model,
    )
    pipelines: dict[str, Any] = {"a": pipeline_a}

    voices: dict[str, Any] = {}
    for pt_path in sorted(voices_dir.glob("*.pt")):
        voice_id = pt_path.stem
        if not VOICE_ID_PATTERN.fullmatch(voice_id):
            continue
        voices[voice_id] = torch.load(pt_path, map_location="cpu", weights_only=True)

    if DEFAULT_VOICE not in voices:
        voices[DEFAULT_VOICE] = torch.load(default_voice_path, map_location="cpu", weights_only=True)

    if any(v.startswith("b") for v in voices):
        pipelines["b"] = KPipeline(
            lang_code="b",
            repo_id="hexgrad/Kokoro-82M",
            model=model,
        )

    return LoadedKokoroEngine(
        device=device,
        model=model,
        pipeline=pipeline_a,
        voices=voices,
        pipelines=pipelines,
    )


def audio_chunks_to_wav_bytes(chunks: list[Any], sample_rate: int = SAMPLE_RATE) -> bytes:
    """Convert raw audio tensors/arrays into clamped 24 kHz mono PCM16 WAV bytes."""
    if not chunks:
        raise ValueError("Kokoro produced 0 audio chunks")

    arrays: list[np.ndarray] = []
    for chunk in chunks:
        if chunk is None:
            continue
        arr = chunk.detach().cpu().numpy() if hasattr(chunk, "detach") else np.asarray(chunk)
        arr = np.asarray(arr, dtype=np.float32).reshape(-1)
        if arr.size > 0:
            arrays.append(arr)

    if not arrays:
        raise ValueError("Kokoro produced 0 audio samples")

    full_audio = np.concatenate(arrays)
    if full_audio.size == 0:
        raise ValueError("Kokoro produced 0 audio samples")

    clipped = np.clip(full_audio, -1.0, 1.0)
    pcm16 = np.rint(clipped * 32767.0).astype("<i2")

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(pcm16.tobytes())
    return buf.getvalue()


def synthesize_wav_bytes(engine: LoadedKokoroEngine, text: str, voice_name: str) -> bytes:
    """Run Kokoro pipeline synthesis and return WAV bytes."""
    voice_tensor = engine.voices[voice_name]
    lang_code = "b" if voice_name.startswith("b") else "a"
    pipeline = engine.pipelines.get(lang_code, engine.pipeline) if engine.pipelines else engine.pipeline
    chunks: list[Any] = []
    for _graphemes, _phonemes, audio in pipeline(text, voice=voice_tensor, speed=1.0):
        chunks.append(audio)
    return audio_chunks_to_wav_bytes(chunks, sample_rate=SAMPLE_RATE)


def is_client_disconnected(sock: Any) -> bool:
    """Return True if the TCP peer closed or reset the socket before inference starts."""
    if sock is None or not hasattr(sock, "recv"):
        return False
    try:
        readable, _writable, exceptional = select.select([sock], [], [sock], 0.0)
        if not readable and not exceptional:
            return False
        peeked = sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
        return peeked == b""
    except BlockingIOError:
        return False
    except (ConnectionResetError, BrokenPipeError, TimeoutError, OSError):
        return True


def is_valid_extension_origin(origin: str | None) -> bool:
    """Validate Safari web extension Origin header."""
    if not origin:
        return False
    return bool(ORIGIN_PATTERN.fullmatch(origin.strip()))


class KokoroRequestHandler(BaseHTTPRequestHandler):
    """HTTP handler enforcing strict loopback security and single-lock synthesis."""

    protocol_version = "HTTP/1.1"
    timeout = 10

    server: "KokoroHTTPServer"

    def log_message(self, format: str, *args: Any) -> None:
        # Avoid noisy per-request stderr logs when launched headlessly.
        return

    @property
    def state(self) -> ServerState:
        return self.server.kokoro_state

    def _cors_headers(self, origin: str | None) -> dict[str, str]:
        if origin and is_valid_extension_origin(origin):
            return {
                "Access-Control-Allow-Origin": origin.strip(),
                "Vary": "Origin",
            }
        return {}

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8", extra_headers)

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        origin = self.headers.get("Origin")
        headers = {
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
            "Cache-Control": "no-store",
            "Connection": "close",
            **self._cors_headers(origin),
        }
        if extra_headers:
            headers.update(extra_headers)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)
        self.wfile.flush()
        self.close_connection = True

    def _validate_base_request(self, require_origin: bool = False) -> bool:
        if "Transfer-Encoding" in self.headers:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Transfer-Encoding is not supported"})
            return False

        host = (self.headers.get("Host") or "").strip()
        if host != self.state.expected_host:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid Host header"})
            return False

        origin = self.headers.get("Origin")
        if require_origin:
            if not is_valid_extension_origin(origin):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden Origin"})
                return False
        elif origin is not None and not is_valid_extension_origin(origin):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden Origin"})
            return False

        return True

    def _read_bounded_body(self, *, allow_empty: bool) -> bytes | None:
        if self.headers.get(CLIENT_HEADER) != CLIENT_HEADER_VALUE:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Missing or invalid X-Kokoro-Client header"})
            return None

        raw_content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if raw_content_type != "application/json":
            self._send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Content-Type must be application/json"})
            return None

        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            self._send_json(HTTPStatus.LENGTH_REQUIRED, {"error": "Content-Length header is required"})
            return None

        try:
            content_length = int(raw_length.strip())
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length header"})
            return None

        if content_length < 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Negative Content-Length is not allowed"})
            return None

        if content_length > MAX_CONTENT_LENGTH:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "Request body exceeds 16384 bytes"})
            return None

        if content_length == 0:
            if allow_empty:
                return b""
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Empty request body"})
            return None

        body = self.rfile.read(content_length)
        if len(body) != content_length:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Incomplete request body"})
            return None
        return body

    def do_OPTIONS(self) -> None:
        if not self._validate_base_request(require_origin=True):
            return
        origin = self.headers.get("Origin", "").strip()
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Kokoro-Client")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def do_GET(self) -> None:
        if not self._validate_base_request(require_origin=False):
            return

        if self.path == "/voices":
            if self.state.is_shutting_down():
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"ok": False, "shutting_down": True})
                return
            self.state.touch()
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "default": DEFAULT_VOICE,
                    "voices": sorted(self.state.engine.voices.keys()),
                },
            )
            return

        if self.path != "/health":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        if self.state.is_shutting_down():
            self._send_json(
                HTTPStatus.SERVICE_UNAVAILABLE,
                {"ok": False, "shutting_down": True},
            )
            return

        self.state.touch()
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "model": "kokoro-82m",
                "device": self.state.engine.device,
                "voice": DEFAULT_VOICE,
                "voices": sorted(self.state.engine.voices.keys()),
            },
        )

    def do_POST(self) -> None:
        if not self._validate_base_request(require_origin=False):
            return

        if self.path == "/shutdown":
            body = self._read_bounded_body(allow_empty=True)
            if body is None:
                return
            if body:
                try:
                    parsed = json.loads(body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON"})
                    return
                if not isinstance(parsed, dict):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON body must be an object"})
                    return

            self.state.request_shutdown()
            self._send_json(HTTPStatus.OK, {"ok": True, "shutting_down": True})
            return

        if self.path != "/tts":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        body = self._read_bounded_body(allow_empty=False)
        if body is None:
            return

        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON"})
            return

        if not isinstance(payload, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON body must be an object"})
            return

        voice = payload.get("voice", DEFAULT_VOICE)
        if voice is None:
            voice = DEFAULT_VOICE
        if (
            not isinstance(voice, str)
            or not VOICE_ID_PATTERN.fullmatch(voice)
            or voice not in self.state.engine.voices
        ):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Unsupported voice"})
            return

        text = payload.get("text")
        if not isinstance(text, str) or not (1 <= len(text) <= MAX_TEXT_LENGTH) or not text.strip():
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"text must be a non-empty string of 1..{MAX_TEXT_LENGTH} characters"},
            )
            return

        if self.state.is_shutting_down():
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Server is shutting down"})
            return

        self.state.touch()

        with self.state.inference_lock:
            if self.state.is_shutting_down():
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Server is shutting down"})
                return

            if is_client_disconnected(self.connection):
                self.close_connection = True
                return

            self.state.touch()
            try:
                wav_bytes = synthesize_wav_bytes(self.state.engine, text, voice)
            except ValueError as exc:
                self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {"error": str(exc)})
                return
            except Exception as exc:  # pragma: no cover - defensive runtime fallback
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Synthesis failed: {exc}"})
                return

        self.state.touch()
        self._send_bytes(HTTPStatus.OK, wav_bytes, "audio/wav")


class KokoroHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer wired to shared Kokoro ServerState."""

    allow_reuse_address = True
    daemon_threads = False

    def __init__(
        self,
        server_address: tuple[str, int],
        kokoro_state: ServerState,
    ) -> None:
        self.kokoro_state = kokoro_state
        super().__init__(server_address, KokoroRequestHandler)
        bound_host, bound_port = self.server_address[:2]
        if kokoro_state.expected_host.endswith(":0"):
            kokoro_state.expected_host = f"{bound_host}:{bound_port}"
        kokoro_state.shutdown_callback = self.shutdown


def start_idle_watchdog(state: ServerState, stop_event: threading.Event) -> threading.Thread:
    """Monitor inactivity and trigger clean shutdown after idle_timeout_seconds."""

    def _watch() -> None:
        poll_interval = min(1.0, max(0.05, state.idle_timeout_seconds / 10.0))
        while not stop_event.wait(poll_interval):
            if state.is_shutting_down():
                return
            with state.state_lock:
                elapsed = time.monotonic() - state.last_activity
            if elapsed >= state.idle_timeout_seconds:
                state.request_shutdown()
                return

    thread = threading.Thread(target=_watch, daemon=True, name="kokoro-idle-watchdog")
    thread.start()
    return thread


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    models_dir: Path | None = None,
    idle_timeout_seconds: float = DEFAULT_IDLE_TIMEOUT_SECONDS,
    engine: LoadedKokoroEngine | None = None,
) -> KokoroHTTPServer:
    """Build a configured KokoroHTTPServer instance."""
    loaded_engine = engine if engine is not None else load_local_engine(models_dir)
    state = ServerState(
        engine=loaded_engine,
        expected_host=f"{host}:{port}",
        idle_timeout_seconds=idle_timeout_seconds,
    )
    return KokoroHTTPServer((host, port), state)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local Kokoro-82M HTTP bridge server")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT_SECONDS)
    args = parser.parse_args(argv)

    server = create_server(
        host=args.host,
        port=args.port,
        idle_timeout_seconds=args.idle_timeout,
    )
    stop_watchdog = threading.Event()
    start_idle_watchdog(server.kokoro_state, stop_watchdog)

    def _handle_signal(_signum: int, _frame: Any) -> None:
        server.kokoro_state.request_shutdown()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        stop_watchdog.set()
        server.server_close()

    return 0


if __name__ == "__main__":
    sys.exit(main())
