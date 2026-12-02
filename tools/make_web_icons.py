"""Builds the bundled Material Symbols subset for the web UI.

Collects every icon name the frontend asks for, then writes
src/assets/icons.woff2, src/styles/icons.css with a matching @font-face and
src/lib/icons.ts with the names the font can draw.
Run from the repo root:  python tools/make_web_icons.py
"""

import re
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
SRC = Path(__import__("os").environ["TEMP"]) / "msr.ttf"
CODEPOINTS = Path(__import__("os").environ["TEMP"]) / "msr.codepoints"
OUT_FONT = ROOT / "src" / "assets" / "icons.woff2"
OUT_CSS = ROOT / "src" / "styles" / "icons.css"
OUT_NAMES = ROOT / "src" / "lib" / "icons.ts"

# What Icon draws when a name is empty or unknown. It ships with the font, so
# ui.tsx can never fall back to a glyph the subset does not have.
FALLBACK = "help"

# Only an icon prop or an icon field names a glyph. Every quoted word in the UI
# also matches labels and API names, so a typo looked exactly like a translated
# string and was reported but never failed the build.
PROP_NAME = re.compile(r'\b(?:name|icon)\s*=\s*"([a-z][a-z0-9_]{2,})"')
PROP_EXPR = re.compile(r"\b(?:name|icon)\s*=\s*\{([^}]*)\}")
FIELD_NAME = re.compile(r'\bicon\s*:\s*"([a-z][a-z0-9_]{2,})"')
QUOTED_NAME = re.compile(r'"([a-z][a-z0-9_]{2,})"')


def collect() -> list[str]:
    """Every glyph name the frontend can ask Icon to draw."""
    names: set[str] = {FALLBACK}
    for pattern in ("*.tsx", "*.ts"):
        for path in (ROOT / "src").rglob(pattern):
            text = path.read_text(encoding="utf-8")
            names |= set(PROP_NAME.findall(text)) | set(FIELD_NAME.findall(text))
            # A ternary holds both names: icon={paused ? "play_arrow" : "pause"}.
            # An object literal inside one would end the match early and hide the
            # names after it; the fallback icon covers that until it exists.
            for expr in PROP_EXPR.findall(text):
                names |= set(QUOTED_NAME.findall(expr))
    return sorted(names)


def main() -> None:
    mapping = {}
    for line in CODEPOINTS.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) == 2:
            mapping[parts[0]] = int(parts[1], 16)

    names = collect()
    # A name with no glyph in the source font can never reach the subset and the
    # screen would show its letters instead of the icon. Stop instead of shipping.
    unknown = [name for name in names if name not in mapping]
    if unknown:
        raise SystemExit(f"icon names with no glyph in {CODEPOINTS.name}: {', '.join(unknown)}")

    font = TTFont(SRC)
    options = subset.Options()
    # Material Symbols ships its icons as required ligatures ("home" -> one
    # glyph), so the GSUB lookups must survive. Their input is the plain Latin
    # letters of the icon name: without those glyphs fontTools prunes every
    # ligature rule and the UI shows the name as text.
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    options.glyph_names = True
    # Layout closure would pull in every icon glyph reachable from the ligature
    # rules, turning a 17 KB subset into a 1.2 MB full font.
    options.layout_closure = False
    subsetter = subset.Subsetter(options=options)
    letters = {ord(char) for name in names for char in name}
    subsetter.populate(unicodes=[mapping[name] for name in names] + sorted(letters))
    subsetter.subset(font)
    font = instancer.instantiateVariableFont(font, {"wght": 400, "opsz": 24}, inplace=True)

    OUT_FONT.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = "woff2"
    font.save(OUT_FONT)

    # The font is inlined into the stylesheet rather than fetched beside it: an
    # 18 KB file is cheap to carry, and a webview that renders its first frame
    # before the font arrives shows empty boxes instead of icons. Inlined, the
    # glyphs are there on the first paint and can never flash.
    import base64

    encoded = base64.b64encode(OUT_FONT.read_bytes()).decode("ascii")
    OUT_CSS.write_text(
        "@font-face {\n"
        '  font-family: "Material Symbols Rounded";\n'
        "  font-style: normal;\n"
        "  font-weight: 100 700;\n"
        "  font-display: block;\n"
        f'  src: url("data:font/woff2;base64,{encoded}") format("woff2");\n'
        "}\n\n"
        ".material-symbols-rounded {\n"
        '  font-family: "Material Symbols Rounded";\n'
        "  font-weight: normal;\n"
        "  font-style: normal;\n"
        "  font-size: 24px;\n"
        "  line-height: 1;\n"
        "  letter-spacing: normal;\n"
        "  text-transform: none;\n"
        "  display: inline-block;\n"
        "  white-space: nowrap;\n"
        "  word-wrap: normal;\n"
        "  direction: ltr;\n"
        "  -webkit-font-feature-settings: 'rlig';\n  font-feature-settings: 'rlig';\n"
        "  -webkit-font-smoothing: antialiased;\n"
        "  font-variation-settings: 'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 24;\n"
        "  user-select: none;\n"
        "}\n",
        encoding="utf-8",
    )
    OUT_NAMES.write_text(
        "// Generated by tools/make_web_icons.py - do not edit.\n"
        "// Every name the bundled icons.woff2 can draw; Icon falls back otherwise.\n"
        f'export const ICON_FALLBACK = "{FALLBACK}";\n'
        "export const ICON_NAMES: ReadonlySet<string> = new Set([\n"
        + "".join(f'  "{name}",\n' for name in names)
        + "]);\n",
        encoding="utf-8",
    )

    print(f"{len(names)} icons -> {OUT_FONT.relative_to(ROOT)} ({OUT_FONT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
