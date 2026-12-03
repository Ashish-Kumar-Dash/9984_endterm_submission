"""Replace the Google Fonts @import in an exported SVG with embedded, subsetted @font-face rules.

GitHub (and any <img>-embedded SVG) blocks external font loads, so the faces are inlined as
base64 WOFF2, subset by Google Fonts' `text=` parameter to the characters the SVG uses.
Usage: python embed_fonts.py in.svg out.svg
"""
import base64
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

src, dst = sys.argv[1], sys.argv[2]
svg = open(src, encoding="utf-8").read()

chars = set()
for el in ET.fromstring(svg).iter():
    if el.tag.endswith("text") and el.text:
        chars.update(el.text)
text = "".join(sorted(chars))

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
FAMILIES = ["Geist:wght@400;500;600", "Geist+Mono:wght@400;500", "Instrument+Serif:ital@0;1"]


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


faces = []
for fam in FAMILIES:
    css = get(f"https://fonts.googleapis.com/css2?family={fam}&text={urllib.parse.quote(text)}&display=swap").decode()
    for block in re.findall(r"@font-face\s*{[^}]*}", css):
        url = re.search(r"url\((https://[^)]+)\)", block).group(1)
        data = base64.b64encode(get(url)).decode()
        faces.append(re.sub(r"url\(https://[^)]+\)", f"url(data:font/woff2;base64,{data})", block))

out, n = re.subn(r"@import url\('https://fonts\.googleapis\.com/[^']*'\);", "\n".join(faces), svg, count=1)
assert n == 1, "no @import found"
open(dst, "w", encoding="utf-8").write(out)
print(f"{len(faces)} faces, {len(text)} chars, {len(out) // 1024} KiB -> {dst}")
