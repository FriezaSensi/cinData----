#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cinData 人机验证 · Python 桥接服务

扩展（M3.1 Flash 视觉定位）把命中的坐标 POST 到本服务，由本脚本在浏览器里
执行真实点击。服务只用 Python 标准库，不需要 pip 安装任何东西。

    POST /click   {"url": ..., "title": ..., "points": [{"x":..,"y":..,"label":..}],
                    "viewport": {...}, "window": {...}}
    POST /drag    {"url": ..., "title": ..., "from": {"x":..,"y":..},
                    "to": {"x":..,"y":..}, "steps": 24, "durationMs": 700,
                    "viewport": {...}}
    GET  /health  返回当前后端与可用目标
    POST /log     扩展的诊断日志 {"level","tag","message","data"}，追加到 diag.log

两种点击后端：

  cdp    通过 Chrome DevTools Protocol 的 Input.dispatchMouseEvent 下发事件。
         坐标就是页面视口 CSS 像素，浏览器把它当成"真实用户输入"，
         不移动鼠标、不抢前台、点谁就是谁。要求 Chrome 以
         --remote-debugging-port=9222 启动（精确、无误差）。

  win32  用 ctypes 直接调 SendInput，把真实鼠标事件投递到屏幕坐标。
         不需要重启 Chrome，但视口原点的换算有 1~3 像素误差，
         且要求目标标签页是浏览器当前活动标签页、窗口在前台。

默认 auto：探测到 CDP 就用 cdp，否则用 win32。

    python mmvc_bridge.py                 # 监听 127.0.0.1:8765
    python mmvc_bridge.py --backend win32 # 强制走 win32
    python mmvc_bridge.py --dry-run       # 只打印要点哪里，不真点
"""

import argparse
import base64
import ctypes
import hashlib
import json
import math
import os
import socket
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bridge.log")
_lock = threading.Lock()
_options = {"backend": "auto", "cdp_base": "http://127.0.0.1:9222", "dry_run": False}


def log(msg):
    line = "[%s] %s" % (time.strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with _lock:
            with open(LOG_PATH, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
    except OSError:
        pass


# --------------------------------------------------------------------------
# 最小 WebSocket 客户端（只为连 CDP，不引第三方依赖）
# --------------------------------------------------------------------------
class WSError(Exception):
    pass


class WSClient:
    def __init__(self, url, timeout=10.0):
        if not url.startswith("ws://"):
            raise WSError("只支持 ws:// （CDP 本地调试端口）: %s" % url)
        rest = url[5:]
        hostport, _, path = rest.partition("/")
        path = "/" + path
        if ":" in hostport:
            host, port_s = hostport.rsplit(":", 1)
            port = int(port_s)
        else:
            host, port = hostport, 80
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (path, hostport, key)
        )
        self.sock.sendall(req.encode())
        expect = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise WSError("CDP 握手失败：连接被关闭")
            head += chunk
        header_text = head.decode("latin-1", "replace")
        if "101" not in header_text.split("\r\n")[0]:
            raise WSError("CDP 握手失败：%s" % header_text.split("\r\n")[0])
        if expect.lower() not in header_text.lower():
            raise WSError("CDP 握手失败：Sec-WebSocket-Accept 不匹配")
        self._buf = head.split(b"\r\n\r\n", 1)[1]

    def _read(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise WSError("CDP 连接已断开")
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def send_json(self, obj):
        payload = json.dumps(obj).encode("utf-8")
        header = bytearray([0x81])  # FIN + text
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < (1 << 16):
            header.append(0x80 | 126)
            header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", n)
        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def recv_json(self):
        while True:
            b0, b1 = self._read(2)
            opcode = b0 & 0x0F
            length = b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read(8))[0]
            data = self._read(length) if length else b""
            if opcode == 0x9:            # ping -> pong
                self.sock.sendall(b"\x8a\x80" + os.urandom(4))
                continue
            if opcode == 0x8:
                raise WSError("CDP 关闭了连接")
            if opcode in (0x1, 0x2):
                return json.loads(data.decode("utf-8", "replace"))

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------
# CDP 后端
# --------------------------------------------------------------------------
def cdp_available(base):
    try:
        with urllib.request.urlopen(base + "/json/version", timeout=1.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def cdp_list(base):
    with urllib.request.urlopen(base + "/json/list", timeout=3) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def pick_target(targets, url, title):
    pages = [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
    if not pages:
        return None
    base_url = (url or "").split("#")[0].rstrip("/")
    for t in pages:
        if (t.get("url") or "").rstrip("/") == base_url:
            return t
    for t in pages:
        if base_url and (t.get("url") or "").startswith(base_url):
            return t
    if title:
        key = title[:24]
        for t in pages:
            if key and key in (t.get("title") or ""):
                return t
    return None


def cdp_click(points, url, title):
    base = _options["cdp_base"]
    target = pick_target(cdp_list(base), url, title)
    if not target:
        raise RuntimeError("CDP 里找不到对应标签页（url=%s）" % url)
    ws = WSClient(target["webSocketDebuggerUrl"])
    try:
        sent = 0
        for i, p in enumerate(points):
            x, y = float(p["x"]), float(p["y"])
            ws.send_json({"id": sent * 10 + 1, "method": "Input.dispatchMouseEvent",
                          "params": {"type": "mouseMoved", "x": x, "y": y}})
            ws.send_json({"id": sent * 10 + 2, "method": "Input.dispatchMouseEvent",
                          "params": {"type": "mousePressed", "x": x, "y": y, "button": "left",
                                     "buttons": 1, "clickCount": 1}})
            time.sleep(0.06)
            ws.send_json({"id": sent * 10 + 3, "method": "Input.dispatchMouseEvent",
                          "params": {"type": "mouseReleased", "x": x, "y": y, "button": "left",
                                     "buttons": 0, "clickCount": 1}})
            sent += 1
            time.sleep(0.32)
        return {"backend": "cdp", "target": target.get("title") or target.get("url"),
                "targetId": target.get("id"), "clicked": sent}
    finally:
        ws.close()


def cdp_drag(start, end, steps, duration_ms, url, title):
    """CDP 后端拖动：按下 → 逐步移动 → 松手"""
    base = _options["cdp_base"]
    target = pick_target(cdp_list(base), url, title)
    if not target:
        raise RuntimeError("CDP 里找不到对应标签页（url=%s）" % url)
    ws = WSClient(target["webSocketDebuggerUrl"])
    try:
        x1, y1 = float(start["x"]), float(start["y"])
        x2, y2 = float(end["x"]), float(end["y"])
        delay = (float(duration_ms) / 1000.0) / max(1, int(steps))
        ws.send_json({"id": 1, "method": "Input.dispatchMouseEvent",
                      "params": {"type": "mouseMoved", "x": x1, "y": y1}})
        ws.send_json({"id": 2, "method": "Input.dispatchMouseEvent",
                      "params": {"type": "mousePressed", "x": x1, "y": y1, "button": "left",
                                 "buttons": 1, "clickCount": 1}})
        time.sleep(0.06)
        moved = 0
        for i in range(1, int(steps) + 1):
            r = i / float(steps)
            # 两头慢中间快，像人手拖动的节奏
            e = 0.5 - 0.5 * math.cos(math.pi * r)
            x = x1 + (x2 - x1) * e
            y = y1 + (y2 - y1) * e
            ws.send_json({"id": 10 + i, "method": "Input.dispatchMouseEvent",
                          "params": {"type": "mouseMoved", "x": x, "y": y, "button": "left",
                                     "buttons": 1}})
            moved += 1
            time.sleep(delay)
        time.sleep(0.3)
        ws.send_json({"id": 999, "method": "Input.dispatchMouseEvent",
                      "params": {"type": "mouseReleased", "x": x2, "y": y2, "button": "left",
                                 "buttons": 0, "clickCount": 1}})
        return {"backend": "cdp", "target": target.get("title") or target.get("url"),
                "targetId": target.get("id"), "moved": moved,
                "from": [x1, y1], "to": [x2, y2]}
    finally:
        ws.close()


# --------------------------------------------------------------------------
# Win32 后端（纯 ctypes）
# --------------------------------------------------------------------------
if os.name == "nt":
    class _MOUSEINPUT(ctypes.Structure):
        _fields_ = [("dx", ctypes.c_long), ("dy", ctypes.c_long),
                    ("mouseData", ctypes.c_ulong), ("dwFlags", ctypes.c_ulong),
                    ("time", ctypes.c_ulong), ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong))]

    class _INPUTUNION(ctypes.Union):
        _fields_ = [("mi", _MOUSEINPUT)]

    class _INPUT(ctypes.Structure):
        _anonymous_ = ("u",)
        _fields_ = [("type", ctypes.c_ulong), ("u", _INPUTUNION)]

    class _RECT(ctypes.Structure):
        _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                    ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

    class _POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class Win32Clicker:
    INPUT_MOUSE = 0
    MOUSEEVENTF_MOVE = 0x0001
    MOUSEEVENTF_ABSOLUTE = 0x8000
    MOUSEEVENTF_LEFTDOWN = 0x0002
    MOUSEEVENTF_LEFTUP = 0x0004
    # 多显示器：绝对坐标要按整块虚拟桌面换算，否则副屏上的目标会被投到主屏
    MOUSEEVENTF_VIRTUALDESK = 0x4000
    SM_CXSCREEN = 0
    SM_CYSCREEN = 1
    SM_XVIRTUALSCREEN = 76
    SM_YVIRTUALSCREEN = 77
    SM_CXVIRTUALSCREEN = 78
    SM_CYVIRTUALSCREEN = 79

    def __init__(self):
        if os.name != "nt":
            raise RuntimeError("win32 后端只支持 Windows")
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        try:
            self.dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
        except Exception:
            self.dwmapi = None
        self._enable_dpi_awareness()

    def _enable_dpi_awareness(self):
        """让本进程按真实 DPI 取窗口坐标，否则在缩放显示器上会整体偏移"""
        try:
            self.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
            return
        except Exception:
            pass
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
            return
        except Exception:
            pass
        try:
            self.user32.SetProcessDPIAware()
        except Exception:
            pass

    # --- 找 Chrome 窗口 -------------------------------------------------
    def _proc_name(self, pid):
        try:
            h = self.kernel32.OpenProcess(0x1000, False, pid)
            if not h:
                return ""
            buf = ctypes.create_unicode_buffer(512)
            size = ctypes.c_ulong(len(buf))
            if self.kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return os.path.basename(buf.value)
            self.kernel32.CloseHandle(h)
        except Exception:
            pass
        return ""

    def find_window(self, title_hint="", want_w=0):
        """挑出真正要点的那个浏览器窗口。

        只看标题不够：扩展弹窗也是 chrome.exe 的窗口、标题可能一样，
        目标标签页也不一定是前台标签页。所以两条线索一起打分：
          · 标题里含有页面标题
          · 客户区宽度与页面视口换算出来的物理宽度接近
        """
        cands = []
        user32 = self.user32

        def cb(hwnd, _):
            if not user32.IsWindowVisible(hwnd):
                return True
            buf = ctypes.create_unicode_buffer(512)
            user32.GetWindowTextW(hwnd, buf, 512)
            t = buf.value
            if not t:
                return True
            if t.startswith("DevTools"):
                return True
            pid = ctypes.c_ulong()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            name = self._proc_name(pid.value).lower()
            if name in ("chrome.exe", "msedge.exe", "brave.exe"):
                cands.append((hwnd, t))
            return True

        proto = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        user32.EnumWindows(proto(cb), 0)
        if not cands:
            return None, None

        key = (title_hint or "").strip()[:24]
        # 先按标题筛：目标标签页必须正在显示，窗口标题才会等于页面标题。
        # 标题对不上就说明「这个标签页不是那个窗口的活动标签页」，
        # 这时候宁可报错也别乱拖——拖到别的窗口等于替用户在无关页面上乱点。
        titled = [(hwnd, t) for hwnd, t in cands if key and key in t]
        if not titled:
            if key:
                raise RuntimeError(
                    "找不到标题包含「%s」的浏览器窗口：目标标签页不是该窗口当前的活动标签页，已放弃拖动" % key)
            titled = cands
        if not titled:
            return None, None

        best = None
        best_score = -1
        for hwnd, t in titled:
            score = 0
            if want_w:
                _cx, _cy, cw, _ch = self._client_box(hwnd)
                # 客户区宽度 ≈ 视口物理宽度（纵向滚动条会让它略宽）
                if cw and abs(cw - want_w) <= max(32, want_w * 0.08):
                    score += 60
            if score > best_score:
                best_score = score
                best = (hwnd, t)
        if best is not None:
            return best
        # 认不出来就用前台窗口
        fg = user32.GetForegroundWindow()
        for hwnd, t in titled:
            if hwnd == fg:
                return hwnd, t
        return titled[0][0], titled[0][1]

    def _dpi_scale(self, hwnd):
        try:
            dpi = self.user32.GetDpiForWindow(hwnd)
            if dpi:
                return dpi / 96.0
        except Exception:
            pass
        return 1.0

    def _win_rect(self, hwnd):
        class RECT(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
        r = RECT()
        self.user32.GetWindowRect(hwnd, ctypes.byref(r))
        return r

    def _visible_frame(self, hwnd):
        """窗口的可见边框矩形（物理像素）。DWM 的 EXTENDED_FRAME_BOUNDS
        会去掉 Windows 那圈看不见的 -11px 拖拽边框，误差更小。"""
        class RECT(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
        r = RECT()
        try:
            hr = self.dwmapi.DwmGetWindowAttribute(ctypes.c_void_p(hwnd), 9,
                                                    ctypes.byref(r), ctypes.sizeof(r))
        except Exception:
            hr = -1
        if hr != 0:
            r = self._win_rect(hwnd)
        return r.left, r.top, r.right - r.left, r.bottom - r.top

    def to_screen(self, payload, x, y, hwnd=None):
        """页面视口 CSS 像素 → 屏幕物理像素

        不用「窗口边框推算视口原点」的老办法了——Windows 那圈看不见的 -11px
        拖拽边框会让原点差出十来个像素。改用客户区实测：
          · 客户区左上角 = 标签栏左上角（ClientToScreen 直接拿）
          · 视口物理宽度 = innerWidth × dpr（dpr 含系统缩放与页面缩放）
          · 视口顶端 = 客户区底边 − 视口物理高度（上面是标签栏 + 地址栏）
        """
        vp = payload.get("viewport") or {}
        inner_w = float(vp.get("innerW") or vp.get("w") or 0)
        inner_h = float(vp.get("innerH") or vp.get("h") or 0)
        scale = float(vp.get("dpr") or 0)
        if hwnd is None:
            hwnd, _title = self.find_window(
                payload.get("title") or "", int(inner_w * (scale or 1.0)))
        if not hwnd:
            raise RuntimeError("找不到 Chrome 窗口")
        if scale <= 0:
            scale = self._dpi_scale(hwnd)
        cx, cy, cw, ch = self._client_box(hwnd)
        content_w = inner_w * scale
        content_h = inner_h * scale
        origin_x = cx
        origin_y = cy + max(0.0, ch - content_h)
        return origin_x + x * scale, origin_y + y * scale, scale

    # --- 屏幕 / 窗口几何 ------------------------------------------------

    def _screen_metrics(self):
        """整块虚拟桌面（物理像素）。

        GetSystemMetrics(SM_CXSCREEN) 只给主屏；多显示器时绝对坐标必须
        配合 MOUSEEVENTF_VIRTUALDESK 按虚拟桌面换算，否则副屏上的目标
        会被投到主屏去（点空）。
        """
        u = self.user32
        return {
            "x": u.GetSystemMetrics(self.SM_XVIRTUALSCREEN),
            "y": u.GetSystemMetrics(self.SM_YVIRTUALSCREEN),
            "w": u.GetSystemMetrics(self.SM_CXVIRTUALSCREEN),
            "h": u.GetSystemMetrics(self.SM_CYVIRTUALSCREEN),
        }

    def _client_box(self, hwnd):
        """客户区在屏幕上的物理像素矩形 (left, top, width, height)

        Chrome 的标签栏与地址栏都画在客户区里，网页内容区是客户区的下半部分。
        """
        u = self.user32
        cr = _RECT()
        u.GetClientRect(hwnd, ctypes.byref(cr))
        p = _POINT(0, 0)
        u.ClientToScreen(hwnd, ctypes.byref(p))
        return p.x, p.y, cr.right - cr.left, cr.bottom - cr.top

    def _focus_window(self, hwnd):
        """把目标窗口拉到前台。

        后台进程直接调 SetForegroundWindow 常被 Windows 的前台锁挡掉，
        于是点下去的第一下只是"激活窗口"，真正要点的控件收不到。
        这里先试 SwitchToThisWindow，再用经典的 ALT 键技巧兜底。
        """
        u = self.user32
        if u.GetForegroundWindow() == hwnd:
            return True
        try:
            if u.IsIconic(hwnd):
                u.ShowWindow(hwnd, 9)  # SW_RESTORE
        except Exception:
            pass
        u.SetForegroundWindow(hwnd)
        if u.GetForegroundWindow() == hwnd:
            return True
        try:
            u.SwitchToThisWindow(hwnd, True)
        except Exception:
            pass
        time.sleep(0.12)
        if u.GetForegroundWindow() == hwnd:
            return True
        try:
            VK_MENU = 0x12
            KEYEVENTF_KEYUP = 0x0002
            u.keybd_event(VK_MENU, 0, 0, 0)
            u.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
        except Exception:
            pass
        u.SetForegroundWindow(hwnd)
        time.sleep(0.12)
        return u.GetForegroundWindow() == hwnd

    # --- 真实鼠标 ------------------------------------------------------

    def click(self, payload, points):
        """按编号顺序把真实鼠标移到每个落点并点击"""
        vp = payload.get("viewport") or {}
        inner_w = float(vp.get("innerW") or vp.get("w") or 0)
        scale = float(vp.get("dpr") or 0) or 1.0
        hwnd, title = self.find_window(payload.get("title") or "", int(inner_w * scale))
        if not hwnd:
            raise RuntimeError("找不到 Chrome 窗口")
        focused = self._focus_window(hwnd)
        if not focused:
            log("警告：没能把窗口 %s 拉到前台，点击可能只起到激活作用" % title)
        time.sleep(0.25)
        clicked = []
        for p in points:
            x, y = float(p["x"]), float(p["y"])
            sx, sy, scale = self.to_screen(payload, x, y, hwnd)
            if _options["dry_run"]:
                log("dry-run: 点击 %s -> 屏幕 (%.0f, %.0f) [%s]" %
                    (p.get("label", ""), sx, sy, title))
                clicked.append({"x": sx, "y": sy, "label": p.get("label", ""),
                                "index": p.get("index"), "dryRun": True})
                continue
            self._move_and_click(int(sx), int(sy))
            clicked.append({"x": sx, "y": sy, "label": p.get("label", ""),
                            "index": p.get("index")})
            time.sleep(0.32)
        return {"backend": "win32", "clicked": len(clicked), "window": title,
                "focused": focused, "points": clicked}

    def _abs(self, sx, sy):
        """屏幕物理像素 → SendInput 绝对坐标（按整块虚拟桌面换算）"""
        m = self._screen_metrics()
        w = max(1, m["w"] - 1)
        h = max(1, m["h"] - 1)
        ax = int(round((sx - m["x"]) * 65535.0 / w))
        ay = int(round((sy - m["y"]) * 65535.0 / h))
        return max(0, min(65535, ax)), max(0, min(65535, ay))

    def _send(self, events):
        n = len(events)
        arr = (_INPUT * n)(*events)
        sent = self.user32.SendInput(n, arr, ctypes.sizeof(_INPUT))
        if sent != n:
            raise RuntimeError("SendInput 只发出 %d/%d 个事件" % (sent, n))

    def _send_move(self, ax, ay):
        mi = _MOUSEINPUT(ax, ay, 0,
                         self.MOUSEEVENTF_MOVE | self.MOUSEEVENTF_ABSOLUTE | self.MOUSEEVENTF_VIRTUALDESK,
                         0, None)
        self._send([_INPUT(self.INPUT_MOUSE, _INPUTUNION(mi))])

    def _move_to(self, sx, sy, steps=6):
        """把指针平滑地挪到某个屏幕坐标（不按下）"""
        u = self.user32
        cur = _POINT()
        try:
            u.GetCursorPos(ctypes.byref(cur))
        except Exception:
            cur = _POINT(0, 0)
        for i in range(1, steps + 1):
            ratio = i / float(steps)
            mx = int(round(cur.x + (sx - cur.x) * ratio))
            my = int(round(cur.y + (sy - cur.y) * ratio))
            ax, ay = self._abs(mx, my)
            self._send_move(ax, ay)
            time.sleep(0.016)
        ax, ay = self._abs(sx, sy)
        self._send_move(ax, ay)
        time.sleep(0.05)

    def _move_and_click(self, sx, sy, steps=6):
        """先把指针挪过去（看得见地在移动），再按下抬起"""
        self._move_to(sx, sy, steps)
        down = _MOUSEINPUT(0, 0, 0, self.MOUSEEVENTF_LEFTDOWN, 0, None)
        up = _MOUSEINPUT(0, 0, 0, self.MOUSEEVENTF_LEFTUP, 0, None)
        self._send([_INPUT(self.INPUT_MOUSE, _INPUTUNION(down)),
                    _INPUT(self.INPUT_MOUSE, _INPUTUNION(up))])

    def drag(self, payload, start, end, steps=24, duration_ms=700):
        """按住滑块拖到终点再松手（滑块验证用）

        真实鼠标事件，浏览器当成真人输入（isTrusted=true）。
        移动节奏做成两头慢中间快，贴近人手。
        """
        vp = payload.get("viewport") or {}
        inner_w = float(vp.get("innerW") or vp.get("w") or 0)
        scale = float(vp.get("dpr") or 0) or 1.0
        hwnd, title = self.find_window(payload.get("title") or "", int(inner_w * scale))
        if not hwnd:
            raise RuntimeError("找不到 Chrome 窗口")
        focused = self._focus_window(hwnd)
        if not focused:
            log("警告：没能把窗口 %s 拉到前台，拖动可能没落到页面上" % title)
        time.sleep(0.25)

        x1, y1 = float(start["x"]), float(start["y"])
        x2, y2 = float(end["x"]), float(end["y"])
        sx1, sy1, scale = self.to_screen(payload, x1, y1, hwnd)
        sx2, sy2, _ = self.to_screen(payload, x2, y2, hwnd)

        if _options["dry_run"]:
            log("dry-run: 拖动 (%.0f, %.0f) -> (%.0f, %.0f) [%s]"
                % (sx1, sy1, sx2, sy2, title))
            return {"backend": "win32", "dryRun": True, "window": title, "focused": focused,
                    "from": [sx1, sy1], "to": [sx2, sy2], "moved": 0}

        self._move_to(int(sx1), int(sy1))
        time.sleep(0.08)
        down = _MOUSEINPUT(0, 0, 0, self.MOUSEEVENTF_LEFTDOWN, 0, None)
        self._send([_INPUT(self.INPUT_MOUSE, _INPUTUNION(down))])
        time.sleep(0.08)

        steps = max(2, int(steps))
        delay = (float(duration_ms) / 1000.0) / steps
        for i in range(1, steps + 1):
            r = i / float(steps)
            e = 0.5 - 0.5 * math.cos(math.pi * r)
            mx = int(round(sx1 + (sx2 - sx1) * e))
            my = int(round(sy1 + (sy2 - sy1) * e))
            ax, ay = self._abs(mx, my)
            self._send_move(ax, ay)
            time.sleep(delay)

        time.sleep(0.3)
        up = _MOUSEINPUT(0, 0, 0, self.MOUSEEVENTF_LEFTUP, 0, None)
        self._send([_INPUT(self.INPUT_MOUSE, _INPUTUNION(up))])
        return {"backend": "win32", "window": title, "focused": focused,
                "from": [sx1, sy1], "to": [sx2, sy2], "moved": steps}


# --------------------------------------------------------------------------
# 分发
# --------------------------------------------------------------------------
_win32 = None


def get_win32():
    global _win32
    if _win32 is None:
        _win32 = Win32Clicker()
    return _win32


def pick_backend(payload):
    """请求里带的 backend 优先于启动参数。

    扩展侧的三档执行方式：
      internal     —— 不走本脚本
      python-win32 —— backend=win32
      python-cdp   —— backend=cdp
    """
    want = str((payload or {}).get("backend") or "").lower()
    if want in ("cdp", "win32", "auto"):
        return want
    return _options["backend"]


def do_click(payload):
    points = payload.get("points") or []
    if not points:
        raise RuntimeError("payload 里没有可点击的坐标")
    backend = pick_backend(payload)
    if backend in ("auto", "cdp") and cdp_available(_options["cdp_base"]):
        try:
            return cdp_click(points, payload.get("url", ""), payload.get("title", ""))
        except Exception as exc:
            if backend == "cdp":
                raise
            log("CDP 后端失败（%s），改用 win32" % exc)
    if backend == "cdp":
        raise RuntimeError("CDP 不可用（Chrome 是否以 --remote-debugging-port=9222 启动？）")
    res = get_win32().click(payload, points)
    if _options["dry_run"]:
        res["dryRun"] = True
    return res


def do_drag(payload, start, end, steps, duration_ms):
    """拖动：滑块验证要「按住 → 拖过去 → 松手」，不是点一下"""
    if not start or not end:
        raise RuntimeError("payload 里没有起止坐标")
    backend = pick_backend(payload)
    if backend in ("auto", "cdp") and cdp_available(_options["cdp_base"]):
        try:
            return cdp_drag(start, end, steps, duration_ms,
                            payload.get("url", ""), payload.get("title", ""))
        except Exception as exc:
            if backend == "cdp":
                raise
            log("CDP 后端拖动失败（%s），改用 win32" % exc)
    if backend == "cdp":
        raise RuntimeError("CDP 不可用（Chrome 是否以 --remote-debugging-port=9222 启动？）")
    res = get_win32().drag(payload, start, end, steps, duration_ms)
    if _options["dry_run"]:
        res["dryRun"] = True
    return res


def write_diag(payload):
    """扩展的诊断日志：每个阶段、每次报错写一行到脚本旁边的 diag.log"""
    level = str(payload.get("level") or "info").upper()
    tag = str(payload.get("tag") or "")
    message = str(payload.get("message") or "")
    data = payload.get("data")
    extra = ""
    if data is not None:
        try:
            extra = " " + json.dumps(data, ensure_ascii=False)
        except Exception:
            extra = " " + str(data)
    line = "[%s] %s %s: %s%s" % (time.strftime("%H:%M:%S"), level, tag, message, extra)
    try:
        target = os.path.join(os.path.dirname(os.path.abspath(__file__)), "diag.log")
        with open(target, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception as exc:
        print("诊断日志写入失败：%s" % exc, flush=True)
    print("DIAG " + line, flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "MMVCBridge/1.0"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        # Chrome 的私有网络访问（PNA / LNA）预检要求这一行，
        # 否则扩展页面发到 127.0.0.1 的请求会被浏览器直接拦掉
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def _note(self):
        """每个请求都留一行：方法、路径、来源、内容类型——用来判断扩展的请求到底有没有到"""
        log("收到请求：%s %s  origin=%s  ctype=%s  pna=%s"
            % (self.command, self.path,
               self.headers.get("Origin") or "-",
               self.headers.get("Content-Type") or "-",
               self.headers.get("Access-Control-Request-Private-Network") or "-"))

    def do_OPTIONS(self):
        self._note()
        self._send_json(204, {})

    def do_GET(self):
        self._note()
        path = self.path.split("?")[0].rstrip("/") or "/"
        if path == "/health":
            base = _options["cdp_base"]
            ok_cdp = cdp_available(base)
            targets = []
            if ok_cdp:
                try:
                    targets = [{"id": t.get("id"), "title": t.get("title"), "url": t.get("url")}
                               for t in cdp_list(base) if t.get("type") == "page"]
                except Exception:
                    targets = []
            self._send_json(200, {
                "ok": True,
                "service": "mmvc-bridge",
                "backend": _options["backend"],
                "available": {"win32": os.name == "nt", "cdp": ok_cdp},
                "cdpAvailable": ok_cdp,
                "cdpBase": base,
                "dryRun": _options["dry_run"],
                "pages": targets,
            })
            return
        if path == "/":
            self._send_json(200, {"ok": True, "service": "mmvc-bridge",
                                  "hint": "POST /click、POST /drag 或 GET /health"})
            return
        self._send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        self._note()
        path = self.path.split("?")[0].rstrip("/") or "/"
        if path == "/log":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b"{}"
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": "bad json: %s" % exc})
                return
            write_diag(payload)
            self._send_json(200, {"ok": True})
            return
        if path == "/drag":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b"{}"
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": "bad json: %s" % exc})
                return
            start = payload.get("from") or {}
            end = payload.get("to") or {}
            steps = int(payload.get("steps") or 24)
            duration = int(payload.get("durationMs") or 700)
            log("收到拖动请求：(%.0f, %.0f) -> (%.0f, %.0f)，%s 步 / %sms，url=%s，后端=%s"
                % (float(start.get("x", 0)), float(start.get("y", 0)),
                   float(end.get("x", 0)), float(end.get("y", 0)),
                   steps, duration, payload.get("url", ""), pick_backend(payload)))
            try:
                res = do_drag(payload, start, end, steps, duration)
                log("拖动完成：%s" % json.dumps(res, ensure_ascii=False))
                self._send_json(200, {"ok": True, "result": res})
            except Exception as exc:
                log("拖动失败：%s" % exc)
                self._send_json(500, {"ok": False, "error": str(exc)})
            return
        if path != "/click":
            self._send_json(404, {"ok": False, "error": "not found"})
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b"{}"
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": "bad json: %s" % exc})
            return
        points = payload.get("points") or []
        log("收到点击请求：%s 个坐标，url=%s，方式=%s，后端=%s"
            % (len(points), payload.get("url", ""), payload.get("source", "?"),
               pick_backend(payload)))
        try:
            res = do_click(payload)
            log("点击完成：%s" % json.dumps(res, ensure_ascii=False))
            self._send_json(200, {"ok": True, "result": res})
        except Exception as exc:
            log("点击失败：%s" % exc)
            self._send_json(500, {"ok": False, "error": str(exc)})


def main():
    ap = argparse.ArgumentParser(description="cinData 人机验证 · Python 桥接服务")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--backend", choices=["auto", "cdp", "win32"], default="auto")
    ap.add_argument("--cdp", default="http://127.0.0.1:9222", help="Chrome CDP 调试地址")
    ap.add_argument("--dry-run", action="store_true", help="只打印不点击")
    args = ap.parse_args()

    _options["backend"] = args.backend
    _options["cdp_base"] = args.cdp.rstrip("/")
    _options["dry_run"] = args.dry_run

    log("启动：%s:%d  backend=%s cdp=%s dry_run=%s"
        % (args.host, args.port, args.backend, _options["cdp_base"], args.dry_run))
    log("CDP 可用：%s" % cdp_available(_options["cdp_base"]))
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    log("就绪，扩展的『桥接地址』请填 http://%s:%d/click" % (args.host, args.port))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("收到中断，退出")
        srv.shutdown()


if __name__ == "__main__":
    main()
