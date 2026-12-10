#!/usr/bin/env python3
"""Bygger apps/web/dist/index.html från src/index.html: lägger in logotypen och engelska översättningar."""
import json, pathlib, sys
root = pathlib.Path(__file__).resolve().parent.parent / "apps" / "web"
sys.path.insert(0, str(root / "i18n"))
import en  # noqa: E402
src = (root / "src" / "index.html").read_text(encoding="utf-8")
logo = (root / "src" / "logo.svg").read_text(encoding="utf-8").replace(' class="logo"', "")
rx = ",".join("[new RegExp(%s), %s]" % (json.dumps(r, ensure_ascii=False), json.dumps(v, ensure_ascii=False)) for r, v in en.RX)
lines = src.replace("<!--LOGO-->", logo).split("\n")
for i, l in enumerate(lines):
    if l.startswith("const EN = {"): lines[i] = "const EN = %s;" % json.dumps(en.EN, ensure_ascii=False)
    if l.startswith("const EN_RX = ["): lines[i] = "const EN_RX = [%s];" % rx
out = root / "dist"; out.mkdir(exist_ok=True)
(out / "index.html").write_text("\n".join(lines), encoding="utf-8")
# Copy _routes.json to allow /auth/* and /api/* to pass through to Workers
routes_file = root / "src" / "_routes.json"
if routes_file.exists():
    (out / "_routes.json").write_text(routes_file.read_text(encoding="utf-8"), encoding="utf-8")
print("Byggt:", out / "index.html")
