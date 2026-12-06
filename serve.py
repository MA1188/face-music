#!/usr/bin/env python3
"""Local static server for the face-music demo.

Usage:  python serve.py [port]

Prints every LAN URL the phone can open. Camera access still requires a
secure context (HTTPS or localhost) -- see README.md.
"""
import http.server
import os
import socket
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        try:
            os.makedirs(os.path.join(ROOT, "_dev"), exist_ok=True)
            with open(os.path.join(ROOT, "_dev", "requests.log"), "a", encoding="utf-8") as f:
                f.write((fmt % args) + "\n")
        except OSError:
            pass

    def do_POST(self):
        if self.path.startswith("/result"):
            n = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(n)
            os.makedirs(os.path.join(ROOT, "_dev"), exist_ok=True)
            with open(os.path.join(ROOT, "_dev", "result.json"), "wb") as f:
                f.write(body)
            self.send_response(204)
            self.end_headers()
        else:
            self.send_error(404)


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            if info[0] == socket.AF_INET:
                ips.add(info[4][0])
    except OSError:
        pass
    return sorted(i for i in ips if not i.startswith("127."))


def main():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        if probe.connect_ex(("127.0.0.1", PORT)) == 0:
            print(f"Port {PORT} is already in use. Try: python serve.py {PORT + 1}")
            return

    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("=" * 52)
    print("  face-music server is running")
    print("=" * 52)
    print(f"  this PC :  http://127.0.0.1:{PORT}/")
    for ip in lan_ips():
        print(f"  phone   :  http://{ip}:{PORT}/")
    print()
    print("  NOTE: browsers only allow the camera on HTTPS or localhost.")
    print("  On the phone use one of:")
    print("    1) adb reverse tcp:%d tcp:%d   then open http://localhost:%d/" % (PORT, PORT, PORT))
    print("    2) chrome://flags -> 'Insecure origins treated as secure'")
    print("       and add  http://<phone-url-above>")
    print("=" * 52)
    print("  Press Ctrl+C to stop.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
