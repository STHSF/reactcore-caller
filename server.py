#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ReactCore 可视化调用页面 —— 本机页面服务 + 转发代理（仅 Python 标准库）。

  python3 server.py                 # 打开 http://127.0.0.1:8788/
  python3 server.py --port 9000
  python3 server.py --mock          # 同时在 127.0.0.1:18080 启动本地 mock

工作方式：
  - GET  /                返回 index.html 等静态文件
  - *    /__proxy__/<路径> 转发到请求头 X-Upstream-Base 指定的 BASE + <路径>
  浏览器只访问 127.0.0.1 上的本服务（同源），由本服务去请求 BASE，因此不存在浏览器跨域（CORS）问题。
  SSE 响应逐块透传、不缓冲；响应状态码和响应头（含 MCP 的 Mcp-Session-Id）原样带回。
  只监听 127.0.0.1，不对外网开放。转发时不使用系统 http_proxy（等同 curl 的 --noproxy '*'）。
"""
import argparse
import http.client
import json
import os
import socket
import ssl
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
PROXY_PREFIX = "/__proxy__"
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
}
HOP_BY_HOP = {
    "server", "date",  # 本服务自己会发这两个头，避免重复
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
    "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
}
# 请求方向额外去掉：让上游返回未压缩内容，便于逐块透传
DROP_REQ = HOP_BY_HOP | {"accept-encoding", "x-upstream-base", "origin", "referer"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ReactCoreCaller/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[caller] %s %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------ static
    def _serve_static(self):
        path = urlsplit(self.path).path
        if path not in STATIC:
            return self._json(404, {"error": "not found"})
        fname, ctype = STATIC[path]
        try:
            with open(os.path.join(ROOT, fname), "rb") as f:
                data = f.read()
        except OSError:
            return self._json(404, {"error": "index.html 不存在"})
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ------------------------------------------------------------ proxy
    def _proxy(self):
        base = (self.headers.get("X-Upstream-Base") or "").strip()
        if not base:
            return self._json(400, {"proxyError": True, "message": "缺少 X-Upstream-Base（页面顶部的 BASE）"})
        b = urlsplit(base)
        if b.scheme not in ("http", "https") or not b.hostname:
            return self._json(400, {"proxyError": True, "message": "BASE 必须是 http:// 或 https:// 开头的地址：%s" % base})

        rest = self.path[len(PROXY_PREFIX):] or "/"
        if not rest.startswith("/"):
            rest = "/" + rest
        target_path = b.path.rstrip("/") + rest  # rest 里可能带 ?query

        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n > 0 else None

        headers = {}
        for k, v in self.headers.items():
            if k.lower() in DROP_REQ:
                continue
            headers[k] = v
        headers["Host"] = b.netloc
        headers["Accept-Encoding"] = "identity"

        port = b.port or (443 if b.scheme == "https" else 80)
        try:
            if b.scheme == "https":
                conn = http.client.HTTPSConnection(b.hostname, port, timeout=30, context=ssl.create_default_context())
            else:
                conn = http.client.HTTPConnection(b.hostname, port, timeout=30)
            conn.request(self.command, target_path, body=body, headers=headers)
            resp = conn.getresponse()
        except (socket.timeout, TimeoutError) as e:
            return self._json(504, {"proxyError": True, "message": "连接 BASE 超时：%s://%s（%s）" % (b.scheme, b.netloc, e)})
        except (ConnectionRefusedError, socket.gaierror, OSError) as e:
            return self._json(502, {"proxyError": True, "message": "无法连接 BASE %s://%s：%s" % (b.scheme, b.netloc, e)})

        # 流式阶段不设读超时：SSE 可能长时间没有数据
        try:
            if conn.sock is not None:
                conn.sock.settimeout(None)
        except OSError:
            pass

        try:
            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                if k.lower() in HOP_BY_HOP:
                    continue
                self.send_header(k, v)
            self.send_header("X-Proxy-Target", b.scheme + "://" + b.netloc + target_path.split("?")[0])
            # 不回传 Content-Length：用 chunked 编码逐块发出，结束时写终止块
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            while True:
                chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(65536)
                if not chunk:
                    break
                if self.command != "HEAD":
                    self.wfile.write(b"%X\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
            if self.command != "HEAD":
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            # 浏览器中止了请求（如点了停止生成）：关闭上游连接
            self.close_connection = True
        finally:
            try:
                conn.close()
            except Exception:
                pass

    # ------------------------------------------------------------ dispatch
    def _dispatch(self):
        if urlsplit(self.path).path.startswith(PROXY_PREFIX + "/") or urlsplit(self.path).path == PROXY_PREFIX:
            return self._proxy()
        if self.command in ("GET", "HEAD"):
            return self._serve_static()
        return self._json(405, {"error": "method not allowed"})

    do_GET = _dispatch
    do_HEAD = _dispatch
    do_POST = _dispatch
    do_PUT = _dispatch
    do_DELETE = _dispatch


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_mock(port):
    sys.path.insert(0, ROOT)
    import mock_server
    srv = mock_server.Server(("127.0.0.1", port), mock_server.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print("ReactCore mock 已启动：http://127.0.0.1:%d" % port, flush=True)


def main():
    ap = argparse.ArgumentParser(description="ReactCore 可视化调用页面（本机代理，仅 127.0.0.1）")
    ap.add_argument("--port", type=int, default=8788, help="页面端口，默认 8788")
    ap.add_argument("--mock", action="store_true", help="同时启动本地 mock（127.0.0.1:18080）")
    ap.add_argument("--mock-port", type=int, default=18080)
    args = ap.parse_args()
    if args.mock:
        start_mock(args.mock_port)
    srv = Server(("127.0.0.1", args.port), Handler)
    print("ReactCore 可视化调用页面：http://127.0.0.1:%d/  （仅本机可访问，Ctrl+C 退出）" % args.port, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
