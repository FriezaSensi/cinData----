#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cinData 人机验证 · 独立命令行点击器

把「标注位置」返回的坐标交给 Python 真点，不依赖扩展的桥接服务是否在跑。

    python mmvc_click.py --points "866,454 810,361" --viewport 1707x898
    python mmvc_click.py --json payload.json
    python mmvc_click.py --clipboard          # 弹窗里点「复制坐标」后直接用
    Get-Content payload.json | python mmvc_click.py --stdin

两种后端（与桥接服务一致）：

  cdp    Chrome DevTools Protocol 的 Input.dispatchMouseEvent。坐标就是页面视口
         CSS 像素，浏览器当成真实用户输入，不移动鼠标、不抢前台、点谁就是谁。
         需要 Chrome 以 --remote-debugging-port=9222 启动。

  win32  ctypes 调 SendInput 发真实鼠标事件，不需要重启 Chrome，
         但要把视口坐标换算成屏幕物理像素（要求目标标签页是活动标签页）。

安全边界（与扩展一致）：人机验证页一律不点。
URL 命中 hip.ke.com / captcha / verify / challenge 等特征就拒绝；
能连上 CDP 时再扫一遍页面 DOM，发现 Geetest / 防水墙 / reCAPTCHA
这类组件同样拒绝——这些环节必须由你本人完成，脚本不代劳。

例外：加 --allow-verify 可以放行（代点模式），只在「这套人机验证是你自己的、
且你在授权测试」时用。
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mmvc_bridge as bridge  # noqa: E402  复用它的 CDP 客户端与 Win32 点击器


# --- 护栏：人机验证页的特征 -------------------------------------------
VERIFY_URL_RES = [
    re.compile(r'(?:^|\.)hip\.ke\.com', re.I),
    re.compile(r'captcha', re.I),
    re.compile(r'/verify(?:[/?#]|$)', re.I),
    re.compile(r'challenge', re.I),
    re.compile(r'security[-_]?check', re.I),
    re.compile(r'risk[-_]?control', re.I),
]

# 与扩展内容脚本同一把尺子：可见、够大，才算验证组件
VERIFY_DOM_JS = r"""
(() => {
  const sels = [
    '.geetest_captcha', '.geetest_holder', '.geetest_box', '.geetest_popup', '.geetest_btn_click',
    '[class^="geetest_"]', '[id^="geetest_"]',
    '.yidun', '[class*="yidun"]', '#nc_1_wrapper', '.nc-container',
    '.g-recaptcha', 'iframe[src*="recaptcha"]', 'iframe[title*="recaptcha"]',
    '[class*="captcha"]', '[id*="captcha"]',
    '[class*="slider-verify"]', '[class*="verify-slider"]',
    'iframe[src*="geetest"]', 'iframe[src*="captcha"]'
  ];
  for (const s of sels) {
    let nodes;
    try { nodes = document.querySelectorAll(s); } catch (e) { continue; }
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (Number(cs.opacity || 1) < 0.05) continue;
      if (r.width < 80 || r.height < 50) continue;
      return s;
    }
  }
  return '';
})()
"""


def die(msg, code=2):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False, indent=2))
    sys.exit(code)


def refuse(msg):
    print(json.dumps({"ok": False, "refused": True, "error": msg}, ensure_ascii=False, indent=2))
    sys.exit(3)


def is_verify_url(url):
    return any(r.search(url or "") for r in VERIFY_URL_RES)


def read_clipboard():
    """Windows 上用 PowerShell 读剪贴板（纯标准库，不装任何东西）"""
    if os.name != "nt":
        return None
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"],
            capture_output=True, text=True, timeout=6,
        )
        if out.returncode == 0:
            return out.stdout
    except Exception:
        pass
    return None


def normalize_points(pts):
    out = []
    for i, p in enumerate(pts or []):
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            p = {"x": p[0], "y": p[1]}
        if not isinstance(p, dict):
            continue
        try:
            x = float(p.get("x"))
            y = float(p.get("y"))
        except (TypeError, ValueError):
            continue
        out.append({"index": p.get("index", i + 1), "label": p.get("label", ""), "x": x, "y": y})
    return out


def parse_points_text(text):
    """解析落点：JSON（payload 或数组）或 "x,y x,y" 这种写法"""
    text = (text or "").strip()
    if not text:
        return {}, []
    if text[0] in "{[":
        try:
            data = json.loads(text)
        except ValueError as exc:
            die("JSON 解析失败：%s" % exc)
        if isinstance(data, dict):
            return data, normalize_points(data.get("points") or [])
        return {}, normalize_points(data)
    nums = re.findall(r"(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)", text)
    return {}, [{"index": i + 1, "label": "", "x": float(x), "y": float(y)}
                for i, (x, y) in enumerate(nums)]


def cdp_eval(target, expression):
    """在目标标签页里执行一段 JS 并取回返回值"""
    ws = bridge.WSClient(target["webSocketDebuggerUrl"])
    try:
        ws.send_json({"id": 1, "method": "Runtime.evaluate",
                      "params": {"expression": expression, "returnByValue": True}})
        deadline = time.time() + 6
        while time.time() < deadline:
            msg = ws.recv_json()
            if msg.get("id") == 1:
                res = (msg.get("result") or {}).get("result") or {}
                return res.get("value")
        return None
    finally:
        ws.close()


def main():
    ap = argparse.ArgumentParser(description="cinData 人机验证 · 独立命令行点击器")
    ap.add_argument("--points", help='落点，如 "866,454 810,361"')
    ap.add_argument("--json", help="payload JSON 文件（弹窗「复制坐标」导出的那种）")
    ap.add_argument("--clipboard", action="store_true", help="从剪贴板读取坐标或 payload")
    ap.add_argument("--stdin", action="store_true", help="从标准输入读取")
    ap.add_argument("--viewport", help="视口尺寸 WxH（Win32 后端换算屏幕坐标要用）")
    ap.add_argument("--url", default="", help="目标页面地址（挑标签页 + 护栏判定）")
    ap.add_argument("--title", default="", help="目标页面标题")
    ap.add_argument("--backend", choices=["auto", "cdp", "win32"], default="auto")
    ap.add_argument("--cdp", default="http://127.0.0.1:9222", help="Chrome CDP 调试地址")
    ap.add_argument("--dry-run", action="store_true", help="只打印要点哪里，不真点")
    ap.add_argument("--allow-verify", action="store_true",
                    help="连人机验证组件里的落点也一起点（代点模式，仅限授权测试）")
    args = ap.parse_args()

    bridge._options["cdp_base"] = args.cdp.rstrip("/")
    bridge._options["dry_run"] = args.dry_run

    payload = {}
    points = []
    if args.json:
        try:
            with open(args.json, "r", encoding="utf-8") as fh:
                payload, points = parse_points_text(fh.read())
        except OSError as exc:
            die("读不了 %s：%s" % (args.json, exc))
    elif args.clipboard:
        text = read_clipboard()
        if not text:
            die("剪贴板是空的（或读不到）")
        payload, points = parse_points_text(text)
    elif args.stdin:
        payload, points = parse_points_text(sys.stdin.read())
    elif args.points:
        payload, points = parse_points_text(args.points)

    if not points:
        die("没有落点。用 --points / --json / --clipboard / --stdin 给坐标。")

    url = args.url or payload.get("url", "") or ""
    title = args.title or payload.get("title", "") or ""
    viewport = dict(payload.get("viewport") or {})
    if args.viewport:
        m = re.match(r"^\s*(\d+(?:\.\d+)?)\s*[x×, ]\s*(\d+(?:\.\d+)?)\s*$", args.viewport)
        if not m:
            die("--viewport 格式应为 WxH，例如 1707x898")
        viewport["w"] = float(m.group(1))
        viewport["h"] = float(m.group(2))
    viewport.setdefault("dpr", 1)

    # --- 护栏：人机验证页不点（--allow-verify 放行，仅限授权测试）---
    if is_verify_url(url) and not args.allow_verify:
        refuse("这个页面是人机验证/风控页（%s），脚本不点，请你自己点。" % url)

    base = bridge._options["cdp_base"]
    target = None
    if bridge.cdp_available(base):
        try:
            target = bridge.pick_target(bridge.cdp_list(base), url, title)
        except Exception:
            target = None
        if target:
            try:
                hit = cdp_eval(target, VERIFY_DOM_JS)
            except Exception:
                hit = None
            if hit and not args.allow_verify:
                refuse("页面上有 %s 验证组件，人机验证必须本人完成，脚本不点。" % hit)

    # --- 执行点击 ---
    if args.backend in ("auto", "cdp") and target:
        res = bridge.cdp_click(points, url, title)
    elif args.backend == "cdp":
        die("CDP 不可用：Chrome 是否以 --remote-debugging-port=9222 启动？")
    else:
        if not viewport.get("w") or not viewport.get("h"):
            die("Win32 后端需要视口尺寸：加 --viewport WxH，或用带 viewport 的 JSON")
        res = bridge.get_win32().click(
            {"url": url, "title": title, "viewport": viewport}, points)

    print(json.dumps({
        "ok": True,
        "backend": res.get("backend"),
        "clicked": res.get("clicked", len(points)),
        "points": points,
        "dryRun": bool(args.dry_run),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()