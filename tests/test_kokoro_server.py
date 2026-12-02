import http.client
import io
import json
import socket
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock
import wave

import numpy as np
import torch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

import kokoro_server  # noqa: E402


def build_dummy_engine(audio_chunks_fn, *, device="cpu"):
    class FakePipeline:
        def __call__(self, text, voice=None, speed=1.0):
            return audio_chunks_fn(text, voice, speed)

    return kokoro_server.LoadedKokoroEngine(
        device=device,
        model=object(),
        pipeline=FakePipeline(),
        voices={"af_heart": torch.zeros((510, 1, 256), dtype=torch.float32)},
    )


class KokoroServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: list[tuple[str, object]] = []
        self.engine = build_dummy_engine(self._default_chunks)
        self.server = kokoro_server.create_server(
            host="127.0.0.1",
            port=0,
            idle_timeout_seconds=60.0,
            engine=self.engine,
        )
        self.host, self.port = self.server.server_address[:2]
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    def _default_chunks(self, text, voice, speed):
        self.calls.append((text, voice))
        # Include out-of-range samples to verify [-1, 1] clipping
        arr = torch.tensor([-1.5, -0.5, 0.0, 0.5, 1.5], dtype=torch.float32)
        yield (text, "p", arr)

    def _raw_request(self, method: str, path: str, headers: dict[str, str], body: bytes = b"") -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=3.0)
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        status = resp.status
        conn.close()
        return status, resp_headers, data

    def test_load_local_engine_uses_local_files_with_zero_hf_downloads(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            models_dir = Path(tmp).resolve()
            (models_dir / "voices").mkdir()
            (models_dir / "config.json").write_text("{}", encoding="utf-8")
            (models_dir / "kokoro-v1_0.pth").write_bytes(b"weights")
            voice_path = models_dir / "voices" / "af_heart.pt"
            torch.save(torch.ones((2, 1, 4), dtype=torch.float32), voice_path)

            captured = {}

            class FakeKModel:
                def __init__(self, repo_id=None, config=None, model=None):
                    captured["kmodel"] = (repo_id, config, model)

                def to(self, device):
                    captured["device"] = device
                    return self

                def eval(self):
                    return self

            class FakeKPipeline:
                def __init__(self, lang_code=None, repo_id=None, model=None):
                    captured["pipeline"] = (lang_code, repo_id, model)

            fake_kokoro = types.SimpleNamespace(KModel=FakeKModel, KPipeline=FakeKPipeline)
            download_spy = mock.Mock(side_effect=AssertionError("hf_hub_download must not be called"))

            with mock.patch.dict(sys.modules, {"kokoro": fake_kokoro, "huggingface_hub": types.SimpleNamespace(hf_hub_download=download_spy)}):
                loaded = kokoro_server.load_local_engine(models_dir)

            self.assertEqual(download_spy.call_count, 0)
            self.assertEqual(captured["kmodel"][1], str(models_dir / "config.json"))
            self.assertEqual(captured["kmodel"][2], str(models_dir / "kokoro-v1_0.pth"))
            self.assertEqual(captured["pipeline"][0], "a")
            self.assertIn("af_heart", loaded.voices)

    def test_tts_returns_clipped_24khz_mono_pcm16_wav(self) -> None:
        body = json.dumps({"text": "Hello local Kokoro.", "voice": "af_heart"}).encode("utf-8")
        status, headers, data = self._raw_request(
            "POST",
            "/tts",
            {
                "Host": f"{self.host}:{self.port}",
                "Origin": "safari-web-extension://1234ABCD-5678",
                "Content-Type": "application/json",
                "X-Kokoro-Client": "safari-extension",
                "Content-Length": str(len(body)),
            },
            body,
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "audio/wav")
        self.assertEqual(headers["access-control-allow-origin"], "safari-web-extension://1234ABCD-5678")

        with wave.open(io.BytesIO(data), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 24000)
            samples = np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2")
            self.assertEqual(samples[0], -32767)
            self.assertEqual(samples[-1], 32767)

    def test_security_cors_and_framing_guards(self) -> None:
        valid_host = f"{self.host}:{self.port}"
        valid_origin = "safari-web-extension://abcdef01-2345"

        # OPTIONS preflight allowed for extension origin, rejected for web origins
        status, headers, _ = self._raw_request("OPTIONS", "/tts", {"Host": valid_host, "Origin": valid_origin})
        self.assertEqual(status, 204)
        self.assertEqual(headers["access-control-allow-origin"], valid_origin)
        self.assertIn("X-Kokoro-Client", headers["access-control-allow-headers"])

        status, _, _ = self._raw_request("OPTIONS", "/tts", {"Host": valid_host, "Origin": "https://example.com"})
        self.assertEqual(status, 403)

        # Host DNS rebinding check
        status, _, _ = self._raw_request("GET", "/health", {"Host": "evil.example:41587"})
        self.assertEqual(status, 403)

        # Web Origin rejected on GET/POST
        status, _, _ = self._raw_request("GET", "/health", {"Host": valid_host, "Origin": "https://example.com"})
        self.assertEqual(status, 403)

        # Missing X-Kokoro-Client
        body = b'{"text":"Hi"}'
        status, _, _ = self._raw_request(
            "POST",
            "/tts",
            {"Host": valid_host, "Content-Type": "application/json", "Content-Length": str(len(body))},
            body,
        )
        self.assertEqual(status, 403)

        # Transfer-Encoding rejected
        status, _, _ = self._raw_request(
            "POST",
            "/tts",
            {
                "Host": valid_host,
                "Content-Type": "application/json",
                "X-Kokoro-Client": "safari-extension",
                "Transfer-Encoding": "chunked",
            },
            b"0\r\n\r\n",
        )
        self.assertEqual(status, 400)

        # Content-Length negative and > 16384 rejected via raw socket
        for raw_cl, expected_status in [("-1", 400), ("16385", 413)]:
            with socket.create_connection((self.host, self.port), timeout=2.0) as s:
                req = (
                    f"POST /tts HTTP/1.1\r\n"
                    f"Host: {valid_host}\r\n"
                    f"Content-Type: application/json\r\n"
                    f"X-Kokoro-Client: safari-extension\r\n"
                    f"Content-Length: {raw_cl}\r\n\r\n"
                ).encode("ascii")
                s.sendall(req)
                resp_line = s.recv(1024).decode("ascii", errors="replace")
                self.assertIn(f" {expected_status} ", resp_line)

        # Path traversal or non-af_heart voices rejected
        for bad_voice in ["../bad.pt", "bf_emma"]:
            bad_body = json.dumps({"text": "Hi", "voice": bad_voice}).encode("utf-8")
            status, _, _ = self._raw_request(
                "POST",
                "/tts",
                {
                    "Host": valid_host,
                    "Content-Type": "application/json",
                    "X-Kokoro-Client": "safari-extension",
                    "Content-Length": str(len(bad_body)),
                },
                bad_body,
            )
            self.assertEqual(status, 400)

    def test_zero_sample_audio_returns_422(self) -> None:
        self.engine.pipeline = lambda text, voice=None, speed=1.0: iter([(text, "p", torch.zeros((0,), dtype=torch.float32))])
        body = json.dumps({"text": "Empty audio", "voice": "af_heart"}).encode("utf-8")
        status, _, _ = self._raw_request(
            "POST",
            "/tts",
            {
                "Host": f"{self.host}:{self.port}",
                "Content-Type": "application/json",
                "X-Kokoro-Client": "safari-extension",
                "Content-Length": str(len(body)),
            },
            body,
        )
        self.assertEqual(status, 422)

    def test_disconnected_queued_request_skips_inference_after_lock(self) -> None:
        started = threading.Event()
        release = threading.Event()

        def blocking_chunks(text, voice, speed):
            self.calls.append((text, voice))
            started.set()
            release.wait(timeout=3.0)
            yield (text, "p", torch.tensor([0.1, 0.2], dtype=torch.float32))

        self.engine.pipeline = blocking_chunks
        valid_host = f"{self.host}:{self.port}"
        body1 = json.dumps({"text": "First active", "voice": "af_heart"}).encode("utf-8")
        body2 = json.dumps({"text": "Second cancelled", "voice": "af_heart"}).encode("utf-8")

        results = []

        def run_first():
            results.append(
                self._raw_request(
                    "POST",
                    "/tts",
                    {
                        "Host": valid_host,
                        "Content-Type": "application/json",
                        "X-Kokoro-Client": "safari-extension",
                        "Content-Length": str(len(body1)),
                    },
                    body1,
                )
            )

        t1 = threading.Thread(target=run_first)
        t1.start()
        self.assertTrue(started.wait(timeout=2.0))

        # Send second request and immediately close its client socket while queued on lock
        s2 = socket.create_connection((self.host, self.port), timeout=2.0)
        req2 = (
            f"POST /tts HTTP/1.1\r\n"
            f"Host: {valid_host}\r\n"
            f"Content-Type: application/json\r\n"
            f"X-Kokoro-Client: safari-extension\r\n"
            f"Content-Length: {len(body2)}\r\n\r\n"
        ).encode("ascii") + body2
        s2.sendall(req2)
        time.sleep(0.05)
        s2.close()
        time.sleep(0.05)

        release.set()
        t1.join(timeout=2.0)
        time.sleep(0.1)

        self.assertEqual(len(results), 1)
        self.assertEqual(results[0][0], 200)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], "First active")

    def test_shutdown_flips_health_to_503_while_draining_active_tts(self) -> None:
        started = threading.Event()
        release = threading.Event()

        def blocking_chunks(text, voice, speed):
            self.calls.append((text, voice))
            started.set()
            release.wait(timeout=3.0)
            yield (text, "p", torch.tensor([0.25, -0.25], dtype=torch.float32))

        self.engine.pipeline = blocking_chunks
        valid_host = f"{self.host}:{self.port}"
        body = json.dumps({"text": "Drain me cleanly", "voice": "af_heart"}).encode("utf-8")
        tts_res = []

        t_tts = threading.Thread(
            target=lambda: tts_res.append(
                self._raw_request(
                    "POST",
                    "/tts",
                    {
                        "Host": valid_host,
                        "Content-Type": "application/json",
                        "X-Kokoro-Client": "safari-extension",
                        "Content-Length": str(len(body)),
                    },
                    body,
                )
            )
        )
        t_tts.start()
        self.assertTrue(started.wait(timeout=2.0))

        # POST /shutdown immediately flips /health to 503 while in-flight /tts finishes draining
        shut_status, _, _ = self._raw_request(
            "POST",
            "/shutdown",
            {
                "Host": valid_host,
                "Content-Type": "application/json",
                "X-Kokoro-Client": "safari-extension",
                "Content-Length": "2",
            },
            b"{}",
        )
        self.assertEqual(shut_status, 200)

        try:
            health_status, _, _ = self._raw_request("GET", "/health", {"Host": valid_host})
            self.assertEqual(health_status, 503)
        except OSError:
            # Listening socket may already be closed while active thread drains
            self.assertTrue(self.server.kokoro_state.is_shutting_down())

        release.set()
        t_tts.join(timeout=2.0)
        self.assertEqual(tts_res[0][0], 200)

    def test_multi_voice_routing_and_voices_endpoint(self) -> None:
        pipeline_calls = []

        class TaggedPipeline:
            def __init__(self, lang):
                self.lang = lang

            def __call__(self, text, voice=None, speed=1.0):
                pipeline_calls.append((self.lang, text))
                yield (text, "p", torch.tensor([0.1, -0.1], dtype=torch.float32))

        self.engine.voices["bf_emma"] = torch.ones((510, 1, 256), dtype=torch.float32)
        self.engine.pipelines = {"a": TaggedPipeline("a"), "b": TaggedPipeline("b")}

        valid_host = f"{self.host}:{self.port}"
        status, _, body_bytes = self._raw_request("GET", "/voices", {"Host": valid_host})
        self.assertEqual(status, 200)
        voices_json = json.loads(body_bytes.decode("utf-8"))
        self.assertEqual(voices_json["default"], "af_heart")
        self.assertEqual(voices_json["voices"], ["af_heart", "bf_emma"])

        for voice_id in ("af_heart", "bf_emma"):
            req_body = json.dumps({"text": "Voice check", "voice": voice_id}).encode("utf-8")
            st, _, _ = self._raw_request(
                "POST",
                "/tts",
                {
                    "Host": valid_host,
                    "Content-Type": "application/json",
                    "X-Kokoro-Client": "safari-extension",
                    "Content-Length": str(len(req_body)),
                },
                req_body,
            )
            self.assertEqual(st, 200)

        self.assertEqual(pipeline_calls, [("a", "Voice check"), ("b", "Voice check")])


if __name__ == "__main__":
    unittest.main()
