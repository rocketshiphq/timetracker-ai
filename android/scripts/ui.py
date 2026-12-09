#!/usr/bin/env python3
"""Tiny uiautomator helper for the smoke test: `ui.py tap <text|desc>`, `ui.py has <text>`."""
import re, subprocess, sys, xml.etree.ElementTree as ET

ADB = [__import__("os").environ.get("ADB", "adb")] + (["-s", __import__("os").environ["ANDROID_SERIAL"]] if "ANDROID_SERIAL" in __import__("os").environ else [])

def dump():
    subprocess.run(ADB + ["shell", "uiautomator", "dump", "/sdcard/ui.xml"], check=True, capture_output=True)
    xml = subprocess.run(ADB + ["exec-out", "cat", "/sdcard/ui.xml"], check=True, capture_output=True).stdout.decode()
    return ET.fromstring(xml)

def find(root, label, exact=True, last=False):
    hit = None
    for n in root.iter("node"):
        for key in ("text", "content-desc"):
            v = n.get(key) or ""
            if (v == label) if exact else (label.lower() in v.lower()):
                if not last:
                    return n
                hit = n
    return hit

def center(n):
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", n.get("bounds")))
    return (x1 + x2) // 2, (y1 + y2) // 2

if __name__ == "__main__":
    cmd, label = sys.argv[1], sys.argv[2]
    exact = "--contains" not in sys.argv
    n = find(dump(), label, exact, last="--last" in sys.argv)
    if cmd == "has":
        sys.exit(0 if n is not None else 1)
    if n is None:
        print(f"not found: {label}", file=sys.stderr); sys.exit(1)
    x, y = center(n)
    if cmd == "tap":
        subprocess.run(ADB + ["shell", "input", "tap", str(x), str(y)], check=True)
    elif cmd == "center":
        print(x, y)
