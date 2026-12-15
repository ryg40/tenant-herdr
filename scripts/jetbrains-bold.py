"""Regenerate the Linux bold faces from the bundled JetBrains Mono 2.304 (OFL-JetBrainsMono.txt).

Run `python3 scripts/jetbrains-bold.py` offline with hb-subset 14.1.0 and fontTools 4.68.0.
"""

from io import BytesIO
from pathlib import Path
import subprocess

from fontTools.ttLib import TTFont


fonts = Path(__file__).resolve().parents[1] / "assets/fonts"
for source, style in [("Variable", "Bold"), ("Italic-Variable", "Bold Italic")]:
    data = subprocess.check_output([
        "hb-subset", fonts / f"JetBrainsMono-{source}.ttf", "--keep-everything",
        "--variations=wght=700", "--set-overlaps-flag", "--drop-tables+=STAT", "--output-file=-",
    ])
    face = TTFont(BytesIO(data), recalcTimestamp=False)
    # HarfBuzz sets the weight but keeps the source's style bits and names.
    face["head"].macStyle |= 1  # bold
    os2 = face["OS/2"]
    os2.fsSelection = (os2.fsSelection & ~0x40) | 0x20  # clear regular, set bold
    names = face["name"]
    names.removeNames(25)  # variation PostScript prefix
    names.removeUnusedNames(face)
    ps = "JetBrainsMono-" + style.replace(" ", "")
    unique = names.getDebugName(3).rsplit(";", 1)[0] + ";" + ps
    for key, value in {2: style, 3: unique, 4: f"JetBrains Mono {style}", 6: ps}.items():
        names.setName(value, key, 3, 1, 0x409)  # source's Windows English records
    face.save(fonts / f"{ps}.ttf")
