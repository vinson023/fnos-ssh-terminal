import os, re, html, sys

SRC = r"C:\飞牛开发文档\fnnas-portal\raw"
OUT = r"D:\SSH\_doc_text"

def strip_html(s):
    # remove script/style
    s = re.sub(r"(?is)<(script|style|svg|head)[^>]*>.*?</\1>", " ", s)
    # code blocks: preserve
    s = re.sub(r"(?is)<br\s*/?>", "\n", s)
    s = re.sub(r"(?is)</(p|div|li|tr|h1|h2|h3|h4|h5|pre|table|section)>", "\n", s)
    s = re.sub(r"(?is)</t[dh]>", " | ", s)
    s = re.sub(r"(?s)<[^>]+>", "", s)
    s = html.unescape(s)
    s = re.sub(r"[ \t\u00a0]+", " ", s)
    s = re.sub(r"\n\s*\n\s*\n+", "\n\n", s)
    return s.strip()

for root, dirs, files in os.walk(SRC):
    for f in files:
        if not f.endswith(".html"):
            continue
        p = os.path.join(root, f)
        rel = os.path.relpath(p, SRC).replace("\\", "/")
        name = rel.replace("/index.html", "").replace("/", "__") + ".txt"
        with open(p, "r", encoding="utf-8", errors="ignore") as fh:
            t = fh.read()
        txt = strip_html(t)
        os.makedirs(OUT, exist_ok=True)
        with open(os.path.join(OUT, name), "w", encoding="utf-8") as fh:
            fh.write(txt)
        print(name, len(txt))
