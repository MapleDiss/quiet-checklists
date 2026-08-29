#!/usr/bin/env bash
set -euo pipefail

NAME="Quiet_Checklists_1.18.xdc"
ROOT="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if ! command -v tsc >/dev/null 2>&1; then
  echo "TypeScript compiler (tsc) is required." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required." >&2
  exit 1
fi

tsc --allowJs --target ES2017 --module none --skipLibCheck --removeComments \
  --outFile "$TMP/app.transpiled.js" "$ROOT/app.js"

# Lossless token compaction. Acorn is used only as a tokenizer/parser for the
# build; the AST of the compact result must exactly match the transpiled input.
cat > "$TMP/minify.js" <<'NODE'
const fs = require("fs");
const cp = require("child_process");
let acorn = null;
try { acorn = require("acorn"); } catch (_) {}
if (!acorn) {
  try {
    const globalRoot = cp.execSync("npm root -g", { encoding: "utf8" }).trim();
    acorn = require(globalRoot + "/ts-node/node_modules/acorn");
  } catch (_) {}
}
if (!acorn) {
  console.error("Acorn is required for the verified production minification pass.");
  process.exit(1);
}
const input = fs.readFileSync(process.argv[2], "utf8");
const tokenizer = acorn.tokenizer(input, { ecmaVersion: 2017, allowHashBang: true });
const tokens = [];
for (;;) {
  const token = tokenizer.getToken();
  if (token.type.label === "eof") break;
  tokens.push(token);
}
const punct = new Set(["=>","++","--","**","==","!=","===","!==","<=",">=","<<",">>",">>>","&&","||","+=","-=","*=","/=","%=","**=","<<=",">>=",">>>=","&=","|=","^=","..."]);
const prefixes = new Set();
for (const value of punct) for (let i = 2; i < value.length; i += 1) prefixes.add(value.slice(0, i));
const wordChar = (value) => Boolean(value) && /[A-Za-z0-9_$]/.test(value);
function needsSpace(previous, current, hadGap) {
  if (!hadGap) return false;
  const a = input.slice(previous.start, previous.end);
  const b = input.slice(current.start, current.end);
  const last = a[a.length - 1];
  const first = b[0];
  if (wordChar(last) && wordChar(first)) return true;
  if (/[0-9]/.test(last || "") && first === ".") return true;
  if (last === "." && /[0-9]/.test(first || "")) return true;
  if (previous.type.label === "regexp" || current.type.label === "regexp") return true;
  if (last === "/" && (first === "/" || first === "*")) return true;
  const combined = a + b;
  if (punct.has(combined) || prefixes.has(combined)) return true;
  for (const operator of punct) {
    for (let cut = 1; cut < operator.length; cut += 1) {
      if (a.endsWith(operator.slice(0, cut)) && b.startsWith(operator.slice(cut))) return true;
    }
  }
  return false;
}
let output = "";
let previous = null;
for (const token of tokens) {
  if (previous && needsSpace(previous, token, token.start > previous.end)) output += " ";
  output += input.slice(token.start, token.end);
  previous = token;
}
function clean(node) {
  if (Array.isArray(node)) return node.map(clean);
  if (node && typeof node === "object") {
    const result = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "loc" || key === "raw") continue;
      result[key] = clean(value);
    }
    return result;
  }
  return node;
}
const before = clean(acorn.parse(input, { ecmaVersion: 2017, allowHashBang: true }));
const after = clean(acorn.parse(output, { ecmaVersion: 2017, allowHashBang: true }));
if (JSON.stringify(before) !== JSON.stringify(after)) {
  console.error("Production JavaScript AST verification failed.");
  process.exit(2);
}
fs.writeFileSync(process.argv[3], output);
NODE
node "$TMP/minify.js" "$TMP/app.transpiled.js" "$TMP/app.js"
node --check "$TMP/app.js"

python3 - "$ROOT" "$TMP" <<'PY'
from pathlib import Path
import re
import string
import sys

root = Path(sys.argv[1])
out = Path(sys.argv[2])
family = (root / "maplediss-family-heritage.css").read_text()
app_css = (root / "app.css").read_text()
css = re.sub(r"/\*.*?\*/", "", family + "\n" + app_css, flags=re.S)

# Conservative CSS whitespace compaction outside quoted strings.
result = []
i = 0
quote = None
while i < len(css):
    char = css[i]
    if quote:
        result.append(char)
        if char == "\\" and i + 1 < len(css):
            result.append(css[i + 1])
            i += 2
            continue
        if char == quote:
            quote = None
        i += 1
        continue
    if char in "'\"":
        quote = char
        result.append(char)
        i += 1
        continue
    if char.isspace():
        j = i + 1
        while j < len(css) and css[j].isspace():
            j += 1
        previous = result[-1][-1] if result else ""
        following = css[j] if j < len(css) else ""
        if previous not in "{:;,(" and following not in "}:;,)":
            result.append(" ")
        i = j
        continue
    if char in "{}:;,()":
        if result and result[-1] == " ":
            result.pop()
        result.append(char)
        i += 1
        while i < len(css) and css[i].isspace():
            i += 1
        continue
    result.append(char)
    i += 1
css = "".join(result).strip()
js = (out / "app.js").read_text()

html = f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0d0b09"><title>Quiet Checklists</title><style>{css}</style><script src="webxdc.js"></script></head><body><div id="app" class="app-shell" aria-live="polite"></div><div id="modalBackdrop" class="modal-backdrop" hidden><section id="modal" class="modal family-panel" role="dialog" aria-modal="true" aria-labelledby="modalTitle"></section></div><div id="actionBackdrop" class="action-backdrop" hidden><section id="actionSheet" class="action-sheet family-panel" role="dialog" aria-modal="true" aria-labelledby="actionTitle"></section></div><div id="snackbar" class="snackbar" hidden><span id="snackbarText"></span><button id="snackbarUndo" type="button">Undo</button></div><input id="fileFallback" type="file" accept="application/json,.json" hidden><script>{js}</script></body></html>'''

alphabet = string.ascii_lowercase + string.ascii_uppercase
def short_names():
    yield from alphabet
    for a in alphabet:
        for b in alphabet:
            yield a + b

def replace_exact(text, mapping):
    if not mapping:
        return text
    pattern = re.compile(r'(?<![A-Za-z0-9_-])(' + '|'.join(re.escape(key) for key in sorted(mapping, key=len, reverse=True)) + r')(?![A-Za-z0-9_-])')
    return pattern.sub(lambda match: mapping[match.group(1)], text)

# Production-only shortening. User/storage/synchronization schemas are excluded.
properties = sorted(set(re.findall(r'--[A-Za-z][\w-]*', css)), key=lambda value: (-len(value), value))
names = short_names()
property_map = {value: '--' + next(names) for value in properties}
if property_map:
    pattern = re.compile('|'.join(re.escape(key) for key in sorted(property_map, key=len, reverse=True)))
    html = pattern.sub(lambda match: property_map[match.group(0)], html)

source_css = family + app_css
classes = set(re.findall(r'\.([A-Za-z_][\w-]*)', source_css))
protected = {'priority-high','priority-medium','priority-low','priority-none','completed','compact','comfortable','dragging','drag-placeholder','shared','archived','pinned','overdue','active'}
classes = sorted((value for value in classes if '-' in value and len(value) >= 6 and value not in protected), key=lambda value: (-len(value), value))
names = short_names()
html = replace_exact(html, {value: '_' + next(names) for value in classes})

ids = ['modalBackdrop','actionBackdrop','actionSheet','snackbarText','snackbarUndo','fileFallback','modalTitle','actionTitle']
names = short_names()
html = replace_exact(html, {value: 'x' + next(names) for value in ids})

attributes = {
    'data-action':'data-a','data-list-id':'data-l','data-item-id':'data-i',
    'data-section-id':'data-s','data-input':'data-n','data-change':'data-c',
    'data-setting':'data-g','data-tab':'data-t','data-drag-item':'data-d',
    'data-drag-scope':'data-r'
}
for old, new in attributes.items():
    html = html.replace(old, new)
for old, new in {'action':'a','listId':'l','itemId':'i','sectionId':'s','input':'n','change':'c','setting':'g','tab':'t','dragScope':'r'}.items():
    html = re.sub(r'\.dataset\.' + re.escape(old) + r'\b', '.dataset.' + new, html)

(out / "index.html").write_text(html)
PY

cp "$ROOT/manifest.toml" "$ROOT/icon.png" "$TMP/"

python3 - "$TMP" "$ROOT/$NAME" <<'PY'
from pathlib import Path
import binascii
import struct
import sys
import zlib

root = Path(sys.argv[1])
destination = Path(sys.argv[2])
files = [('manifest.toml', False), ('index.html', True), ('icon.png', False)]
try:
    import zopfli.zlib as zopfli_zlib
except Exception:
    zopfli_zlib = None

def raw_deflate(data):
    if zopfli_zlib is not None:
        wrapped = zopfli_zlib.compress(data, numiterations=30)
        raw = wrapped[2:-4]
    else:
        compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
        raw = compressor.compress(data) + compressor.flush()
    if zlib.decompress(raw, -15) != data:
        raise RuntimeError('DEFLATE verification failed')
    return raw

year, month, day, hour, minute, second = 2026, 8, 29, 0, 0, 0
dos_time = (hour << 11) | (minute << 5) | (second // 2)
dos_date = ((year - 1980) << 9) | (month << 5) | day
local_parts = []
central_parts = []
offset = 0
for name, compress in files:
    data = (root / name).read_bytes()
    payload = raw_deflate(data) if compress else data
    method = 8 if compress else 0
    crc = binascii.crc32(data) & 0xffffffff
    encoded = name.encode('utf-8')
    local = struct.pack('<IHHHHHIIIHH', 0x04034B50, 20, 0, method, dos_time, dos_date, crc, len(payload), len(data), len(encoded), 0) + encoded + payload
    local_parts.append(local)
    central = struct.pack('<IHHHHHHIIIHHHHHII', 0x02014B50, 20, 20, 0, method, dos_time, dos_date, crc, len(payload), len(data), len(encoded), 0, 0, 0, 0, 0, offset) + encoded
    central_parts.append(central)
    offset += len(local)
central = b''.join(central_parts)
eocd = struct.pack('<IHHHHIIH', 0x06054B50, 0, 0, len(files), len(files), len(central), offset, 0)
destination.write_bytes(b''.join(local_parts) + central + eocd)
PY

unzip -tqq "$ROOT/$NAME"
echo "Built $ROOT/$NAME ($(wc -c < "$ROOT/$NAME") bytes)"
