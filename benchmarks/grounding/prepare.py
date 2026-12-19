"""Download fixed public editions and typeset reference PDFs outside the repository."""
import hashlib
import re
import sys
from html import escape
from pathlib import Path
from urllib.request import urlopen

from reportlab.lib import colors
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate


root = Path(sys.argv[1]).resolve()
root.mkdir(exist_ok=True, parents=True)
out = root / "output" / "pdf"
out.mkdir(exist_ok=True, parents=True)
sources = {
    "alice": (11, "01b38ea4c710a84bc18d0bd41271a5a1a92b94e97b2812f4dece97d4a694725e"),
    "oz": (55, "969bffab7740d4d8a0bac332d78bd0152ad4a40a2efc52f06c74a9bb6120be75"),
    "pinocchio": (500, "072a84b3da860036ebf81dbd305149ef0d908064c30d513c7f640599fabeb99b"),
}
census = {
    "01": "7775e3533e03f914af2ddffc63615194a2cdaf71d01336959743c47a9e8150bc",
    "02": "1c0a064ee8350f50ba82a3e84d56bb1e04f93a8dc67bb62d51b8fdce9c91384d",
    "03": "dec44323378e745ffa40deb674c04c5da71f283d795f8943d0612fb24d173279",
    "A": "cbd388adab880d6456ab4b620f10374a190a38fb85af4aca3404717ea4d4ea12",
}


def verify(name, url, digest):
    path = root / name
    if path.exists():
        data = path.read_bytes()
    else:
        with urlopen(url, timeout=60) as response:
            data = response.read(8 * 1024 * 1024)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"{name} changed. Review the edition before setting a new baseline.")
    if not path.exists():
        with path.open("xb") as dest:
            dest.write(data)


for key, (n, digest) in sources.items():
    verify(key + ".src", f"https://www.gutenberg.org/cache/epub/{n}/pg{n}.txt", digest)
for key, digest in census.items():
    verify("census-" + key + ".pdf",
           f"https://www2.census.gov/programs-surveys/decennial/2020/data/apportionment/apportionment-2020-table{key}.pdf",
           digest)

pdfmetrics.registerFont(TTFont("Book", "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"))
pdfmetrics.registerFont(TTFont("Label", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
body = ParagraphStyle(
    "Book", fontName="Book", fontSize=11.7, leading=17, spaceAfter=8,
    allowOrphans=0, allowWidows=0, textColor=colors.HexColor("#181b20"),
)
head = ParagraphStyle(
    "Title", fontName="Book", fontSize=21, leading=29, spaceAfter=19,
    keepWithNext=True, textColor=colors.HexColor("#203956"),
)
chapter = re.compile(r"^(?:Chapter|CHAPTER) [0-9IVXL]+[.]?$", re.MULTILINE)


def typeset(key, name, author):
    number, _ = sources[key]
    raw = (root / (key + ".src")).read_text(encoding="utf-8-sig")
    text = raw.split("*** END OF")[0]
    text = text[chapter.search(text).start():]
    page = SimpleDocTemplate(
        str(out / (name + ".pdf")), invariant=1, pagesize=(540, 756),
        leftMargin=54, rightMargin=54, topMargin=61, bottomMargin=59,
        title=name, author=author,
        subject=f"Local reference edition from https://www.gutenberg.org/ebooks/{number}",
    )

    def decorate(canvas, _doc):
        canvas.setFillColor(colors.HexColor("#536979"))
        canvas.setFont("Label", 9)
        canvas.drawString(60, 716, name)
        canvas.drawRightString(480, 716, author)
        canvas.setStrokeColor(colors.HexColor("#C6D0D7"))
        canvas.line(60, 704, 480, 704)
        canvas.drawString(60, 36, f"gutenberg.org/ebooks/{number}")
        canvas.drawRightString(480, 36, str(canvas.getPageNumber()))

    blocks = []
    for paragraph in re.split(r"\n\s*\n", text):
        paragraph = paragraph.strip()
        if not paragraph or paragraph == "[Illustration]":
            continue
        is_heading = chapter.match(paragraph)
        if is_heading and blocks:
            blocks.append(PageBreak())
        content = " ".join(paragraph.replace("_", "").split())
        blocks.append(Paragraph(escape(content), head if is_heading else body))
    page.build(blocks, onFirstPage=decorate, onLaterPages=decorate)
    print(name, page.page)


typeset("alice", "Alice’s Adventures in Wonderland", "Lewis Carroll")
typeset("oz", "The Wonderful Wizard of Oz", "L. Frank Baum")
typeset("pinocchio", "The Adventures of Pinocchio", "Carlo Collodi")
