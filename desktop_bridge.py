"""
desktop_bridge.py - AI 手勢全域簡報控制器 (純 Python 標準庫 + Windows API)
功能：接收瀏覽器端的手勢觸發訊號，自動向 Windows 系統發送真實鍵盤事件，
使任何 PowerPoint、Keynote、Canva、Adobe PDF 或全螢幕投影片皆可實現隔空手勢翻頁。

安全性：
- 僅監聽本機迴環介面 127.0.0.1，外部網路無法連線。
- 僅接受預先定義的白名單按鍵指令，不接受任意按鍵注入。
- 支援 Access-Control-Allow-Private-Network 標頭，讓 Chrome/Edge 能從 GitHub Pages (HTTPS) 連線。
"""
import argparse
import ctypes
import datetime
import http.server
import json
import sys
import time

DEFAULT_PORT = 8765
BRIDGE_VERSION = "2.0.0"

# Windows Virtual Key Codes
VK_MAP = {
    "next": (0x27, "Right Arrow (下一頁)"),
    "prev": (0x25, "Left Arrow (上一頁)"),
    "pagedown": (0x22, "Page Down (下一頁)"),
    "pageup": (0x21, "Page Up (上一頁)"),
    "space": (0x20, "Space (空白鍵)"),
    "blackout": (0x42, "B (黑屏/恢復)"),
    "start": (0x74, "F5 (從頭播放)"),
    "esc": (0x1B, "Esc (離開全螢幕)"),
    "home": (0x24, "Home (第一頁)"),
    "end": (0x23, "End (最後一頁)"),
}

KEYEVENTF_KEYUP = 0x0002
user32 = ctypes.windll.user32 if sys.platform == "win32" else None


def press_key(vk_code: int) -> None:
    """模擬真實 Windows 按鍵按下與釋放"""
    if user32 is None:
        raise RuntimeError("Windows keybd_event is only supported on Windows.")
    user32.keybd_event(vk_code, 0, 0, 0)
    time.sleep(0.04)
    user32.keybd_event(vk_code, 0, KEYEVENTF_KEYUP, 0)


def now_str() -> str:
    return datetime.datetime.now().strftime("%H:%M:%S")


class GestureBridgeHandler(http.server.BaseHTTPRequestHandler):
    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin", "*")
        self.send_header("Access-Control-Allow-Origin", origin if origin else "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0].strip("/").lower()

        if path == "ping":
            self._send_json(
                200,
                {
                    "ok": True,
                    "status": "online",
                    "version": BRIDGE_VERSION,
                    "platform": sys.platform,
                    "actions": list(VK_MAP.keys()),
                },
            )
            return

        if path in VK_MAP:
            vk_code, desc = VK_MAP[path]
            try:
                press_key(vk_code)
                print(f"[{now_str()}] 觸發按鍵 /{path} -> {desc}")
                self._send_json(200, {"ok": True, "action": path, "key": desc})
            except Exception as exc:
                print(f"[{now_str()}] 錯誤 /{path}: {exc}")
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Unknown command", "allowed": list(VK_MAP.keys())})

    def log_message(self, format: str, *args) -> None:
        return


def main() -> None:
    parser = argparse.ArgumentParser(description="AI Gesture Presentation Desktop Bridge")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Local port (default: {DEFAULT_PORT})")
    args = parser.parse_args()

    print("=" * 68)
    print(f"   AI 手勢全域簡報控制器 v{BRIDGE_VERSION} (PowerPoint / Canva / PDF 橋接服務)")
    print("=" * 68)
    print(f"[*] 監聽位址: http://127.0.0.1:{args.port}")
    print("[*] 支援指令:", ", ".join(f"/{k}" for k in VK_MAP.keys()))
    print("[*] 使用方式：")
    print("    1. 保持此視窗開啟。")
    print("    2. 打開網頁版控制器，開啟「本機 PPT 橋接」開關。")
    print("    3. 將 PowerPoint / Canva / PDF 切換到全螢幕播放，揮手即可翻頁！")
    print("    ※ 若從 HTTPS 網站連線，瀏覽器可能會詢問「允許存取本機網路」，請點「允許」。")
    print("[*] 按 Ctrl+C 停止服務。\n")

    if sys.platform != "win32":
        print("[!] 警告：目前系統非 Windows，僅提供 /ping 測試，按鍵模擬無法作用。\n")

    http.server.ThreadingHTTPServer.allow_reuse_address = True
    try:
        with http.server.ThreadingHTTPServer(("127.0.0.1", args.port), GestureBridgeHandler) as httpd:
            httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服務已停止。")
        sys.exit(0)
    except OSError as exc:
        print(f"\n[!] 無法啟動伺服器（可能埠號 {args.port} 已被佔用）：{exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
