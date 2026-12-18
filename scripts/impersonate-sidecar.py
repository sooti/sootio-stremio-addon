#!/usr/bin/env python3
"""Tiny HTTP sidecar around curl_cffi for TLS-impersonated page fetches.

Endpoints:
  GET  /health -> {"ok": true}
  POST /fetch  JSON body:
    {
      "url": "...",
      "method": "GET",
      "headers": {},
      "data": null,
      "cookies": {},
      "proxy": "socks5h://...",
      "impersonate": "chrome",
      "timeout": 20,
      "allow_redirects": true,
      "max_bytes": 8388608
    }
    -> {
      "status": 200,
      "headers": {...},
      "body": "...",
      "final_url": "...",
      "elapsed_ms": 123,
      "cf_mitigated": false
    }

This sidecar only helps with passive TLS/HTTP fingerprint blocks. It cannot
execute JS or solve Cloudflare managed challenges / Turnstile: those responses
carry `cf-mitigated: challenge` and `cf_mitigated: true`, so callers can fall
back to a real browser (Patchright).

Run:
  PYTHONPATH=/tmp/opencode/pylibs python3 scripts/impersonate-sidecar.py
"""

import json
import os
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from curl_cffi import requests as curl_requests
except Exception as exc:  # ImportError or a broken native extension
    sys.stderr.write(
        "ERROR: curl_cffi is not available: %s\n"
        "Install it with `pip install curl_cffi` (or set PYTHONPATH to a "
        "directory containing it).\n" % exc
    )
    sys.exit(1)

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8791"))

DEFAULT_IMPERSONATE = "chrome"
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_TIMEOUT = 20.0
MAX_TIMEOUT = 120.0
DEFAULT_MAX_BYTES = 8 * 1024 * 1024
HARD_MAX_BYTES = 32 * 1024 * 1024
MAX_REQUEST_BODY = 2 * 1024 * 1024

CHALLENGE_MARKERS = (
    "just a moment",
    "attention required",
    "cf-chl",
    "challenge-platform",
    "verify you are human",
    "checking your browser",
    "performing security verification",
    "enable javascript and cookies to continue",
)


def _coerce_int(value, default, minimum, maximum):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def _coerce_timeout(value):
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return DEFAULT_TIMEOUT
    if parsed <= 0:
        return DEFAULT_TIMEOUT
    return max(0.5, min(MAX_TIMEOUT, parsed))


def _normalize_headers(raw):
    headers = {}
    if isinstance(raw, dict):
        for key, value in raw.items():
            if key is None or value is None:
                continue
            headers[str(key)] = str(value)
    return headers


def _normalize_cookies(raw):
    if not raw:
        return None
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    if isinstance(raw, str):
        parsed = {}
        for part in raw.split(";"):
            if "=" not in part:
                continue
            name, value = part.split("=", 1)
            name = name.strip()
            if name:
                parsed[name] = value.strip()
        return parsed or None
    if isinstance(raw, list):
        parsed = {}
        for item in raw:
            if isinstance(item, dict) and item.get("name"):
                parsed[str(item["name"])] = str(item.get("value", ""))
        return parsed or None
    return None


def _looks_like_challenge(status, headers, body):
    mitigated = None
    for key, value in headers.items():
        if str(key).lower() == "cf-mitigated":
            mitigated = str(value).lower()
            break
    if mitigated is not None:
        return True
    if status in (403, 429, 503):
        sample = (body or "")[:8000].lower()
        if any(marker in sample for marker in CHALLENGE_MARKERS):
            return True
    return False


def _decode_body(raw_bytes, headers):
    encoding = "utf-8"
    content_type = ""
    for key, value in headers.items():
        if str(key).lower() == "content-type":
            content_type = str(value)
            break
    if "charset=" in content_type.lower():
        candidate = content_type.lower().split("charset=", 1)[1].split(";", 1)[0].strip().strip('"\'')
        if candidate:
            encoding = candidate
    try:
        return raw_bytes.decode(encoding, errors="replace")
    except LookupError:
        return raw_bytes.decode("utf-8", errors="replace")


def do_fetch(payload):
    url = payload.get("url")
    if not isinstance(url, str) or not url.strip():
        raise ValueError("missing 'url'")
    url = url.strip()
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ValueError("only http/https URLs are supported")

    method = str(payload.get("method") or "GET").upper()
    headers = _normalize_headers(payload.get("headers"))
    data = payload.get("data")
    cookies = _normalize_cookies(payload.get("cookies"))
    proxy = payload.get("proxy")
    proxy = str(proxy).strip() if isinstance(proxy, str) and proxy.strip() else None
    impersonate = payload.get("impersonate")
    impersonate = str(impersonate).strip() if isinstance(impersonate, str) and impersonate.strip() else DEFAULT_IMPERSONATE
    timeout = _coerce_timeout(payload.get("timeout", DEFAULT_TIMEOUT))
    allow_redirects = payload.get("allow_redirects", True)
    if not isinstance(allow_redirects, bool):
        allow_redirects = str(allow_redirects).lower() not in ("0", "false", "no", "off")
    max_bytes = _coerce_int(payload.get("max_bytes"), DEFAULT_MAX_BYTES, 1024, HARD_MAX_BYTES)

    has_ua = any(str(k).lower() == "user-agent" for k in headers)
    if not has_ua:
        headers["User-Agent"] = DEFAULT_USER_AGENT

    if isinstance(data, (dict, list)):
        data = json.dumps(data)
    elif data is not None and not isinstance(data, (str, bytes, bytearray)):
        data = str(data)

    started = time.monotonic()
    session = curl_requests.Session(impersonate=impersonate)
    try:
        if proxy:
            session.proxy = proxy
        request_kwargs = {
            "method": method,
            "url": url,
            "headers": headers,
            "data": data,
            "cookies": cookies,
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": True,
        }
        response = session.request(**request_kwargs)
        try:
            response_headers = {str(k): str(v) for k, v in response.headers.items()}
            chunks = []
            total = 0
            truncated = False
            encoded_body = False
            try:
                iterator = response.iter_content(chunk_size=65536)
                for chunk in iterator:
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        remaining = max_bytes - (total - len(chunk))
                        if remaining > 0:
                            chunks.append(chunk[:remaining])
                        truncated = True
                        break
                    chunks.append(chunk)
            except Exception:
                # Fallback for unusual streaming failures: try buffered content.
                raw = response.content or b""
                if len(raw) > max_bytes:
                    raw = raw[:max_bytes]
                    truncated = True
                chunks = [raw]
                encoded_body = True
            raw_body = b"".join(chunks)
            body = _decode_body(raw_body, response_headers)
            status = int(response.status_code)
            final_url = str(response.url or url)
            elapsed_ms = int((time.monotonic() - started) * 1000)
            cf_mitigated = _looks_like_challenge(status, response_headers, body)
            result = {
                "status": status,
                "headers": response_headers,
                "body": body,
                "final_url": final_url,
                "elapsed_ms": elapsed_ms,
                "cf_mitigated": bool(cf_mitigated),
            }
            if truncated:
                result["truncated"] = True
            return result
        finally:
            try:
                response.close()
            except Exception:
                pass
    finally:
        try:
            session.close()
        except Exception:
            pass


class SidecarHandler(BaseHTTPRequestHandler):
    server_version = "impersonate-sidecar/1.0"
    protocol_version = "HTTP/1.1"

    def _send_json(self, status, obj):
        encoded = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(encoded)
        except BrokenPipeError:
            pass

    def log_message(self, fmt, *args):
        # Keep logs concise; errors are logged explicitly.
        sys.stderr.write("[sidecar] %s - %s\n" % (self.address_string(), fmt % args))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/health", "/healthz"):
            self._send_json(200, {"ok": True})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/fetch":
            self._send_json(404, {"error": "not found"})
            return
        try:
            length_header = self.headers.get("Content-Length")
            if length_header is None:
                self._send_json(411, {"error": "Content-Length required"})
                return
            length = int(length_header)
            if length < 0 or length > MAX_REQUEST_BODY:
                self._send_json(413, {"error": "request body too large"})
                return
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"error": "invalid JSON: %s" % exc})
                return
            if not isinstance(payload, dict):
                self._send_json(400, {"error": "JSON object expected"})
                return
        except Exception as exc:
            self._send_json(400, {"error": "bad request: %s" % exc})
            return

        try:
            result = do_fetch(payload)
            self._send_json(200, result)
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
        except Exception as exc:
            sys.stderr.write("[sidecar] fetch error: %s\n%s\n" % (exc, traceback.format_exc()))
            self._send_json(502, {"error": "%s: %s" % (type(exc).__name__, exc)})


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    server = ReusableThreadingHTTPServer((HOST, PORT), SidecarHandler)
    sys.stderr.write("[sidecar] listening on http://%s:%d\n" % (HOST, PORT))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
