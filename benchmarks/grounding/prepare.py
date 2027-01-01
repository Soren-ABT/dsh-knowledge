"""Download fixed public editions and typeset reference PDFs outside the repository."""
import hashlib
import os
import re
import sys
import tempfile
from html import escape
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import urlopen

MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024

SOURCES = {
    "alice": (11, "01b38ea4c710a84bc18d0bd41271a5a1a92b94e97b2812f4dece97d4a694725e"),
    "oz": (55, "969bffab7740d4d8a0bac332d78bd0152ad4a40a2efc52f06c74a9bb6120be75"),
    "pinocchio": (500, "072a84b3da860036ebf81dbd305149ef0d908064c30d513c7f640599fabeb99b"),
}
CENSUS = {
    "01": "7775e3533e03f914af2ddffc63615194a2cdaf71d01336959743c47a9e8150bc",
    "02": "1c0a064ee8350f50ba82a3e84d56bb1e04f93a8dc67bb62d51b8fdce9c91384d",
    "03": "dec44323378e745ffa40deb674c04c5da71f283d795f8943d0612fb24d173279",
    "A": "cbd388adab880d6456ab4b620f10374a190a38fb85af4aca3404717ea4d4ea12",
}
CHAPTER = re.compile(r"^(?:Chapter|CHAPTER) [0-9IVXL]+[.]?$", re.MULTILINE)


def font_search_dirs(platform=None, env=None):
    """Return candidate font directories across Linux, macOS, and Windows."""
    plat = sys.platform if platform is None else platform
    environ = os.environ if env is None else env
    dirs = []
    if environ.get("KB_GROUNDING_FONT_DIR"):
        dirs.append(Path(environ["KB_GROUNDING_FONT_DIR"]).expanduser())
    home = Path.home()
    if plat == "darwin":
        dirs.extend([
            Path("/Library/Fonts"),
            Path("/System/Library/Fonts"),
            Path("/System/Library/Fonts/Supplemental"),
            home / "Library" / "Fonts",
            Path("/opt/homebrew/share/fonts"),
            Path("/usr/local/share/fonts"),
        ])
    elif plat.startswith("win"):
        windir = Path(environ.get("WINDIR", r"C:\Windows"))
        dirs.append(windir / "Fonts")
        if environ.get("LOCALAPPDATA"):
            dirs.append(Path(environ["LOCALAPPDATA"]) / "Microsoft" / "Windows" / "Fonts")
    else:
        dirs.extend([
            Path("/usr/share/fonts/truetype/dejavu"),
            Path("/usr/share/fonts/dejavu"),
            Path("/usr/share/fonts/dejavu-serif-fonts"),
            Path("/usr/share/fonts/dejavu-sans-fonts"),
            Path("/usr/share/fonts/TTF"),
            Path("/usr/share/fonts"),
            Path("/usr/local/share/fonts"),
            home / ".local" / "share" / "fonts",
            home / ".fonts",
        ])
    return dirs


def find_font(filename, env_var, search_dirs=None, env=None):
    """Locate a TrueType font via explicit env override or cross-platform search paths."""
    environ = os.environ if env is None else env
    override = environ.get(env_var)
    if override:
        candidate = Path(override).expanduser()
        if candidate.is_file():
            return str(candidate)
        raise FileNotFoundError(
            f"Font override {env_var}={override!r} does not point to an existing file."
        )
    dirs = font_search_dirs(env=environ) if search_dirs is None else list(search_dirs)
    for directory in dirs:
        direct = Path(directory) / filename
        if direct.is_file():
            return str(direct)
        nested = Path(directory) / "dejavu" / filename
        if nested.is_file():
            return str(nested)
    searched = ", ".join(str(d) for d in dirs)
    raise FileNotFoundError(
        f"Could not find required font {filename!r} in [{searched}]. "
        f"Install DejaVu fonts or set {env_var} (or KB_GROUNDING_FONT_DIR) to its path."
    )


def download_bytes(url, max_bytes=MAX_DOWNLOAD_BYTES, timeout=60, opener=urlopen):
    """Download up to max_bytes from an HTTPS URL, refusing silent truncation."""
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"Refusing non-HTTPS download URL: {url!r}")
    with opener(url, timeout=timeout) as response:
        data = response.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(
            f"Download from {url} exceeded {max_bytes} bytes; refusing truncated response."
        )
    return data


def atomic_write_bytes(path, data):
    """Write bytes to a sibling temp file and atomically replace the destination."""
    fd, temp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as dest:
            dest.write(data)
            dest.flush()
            os.fsync(dest.fileno())
        os.replace(temp_path, path)
    except BaseException:
        temp_path.unlink(missing_ok=True)
        raise


def verify(root, name, url, digest, max_bytes=MAX_DOWNLOAD_BYTES, opener=urlopen):
    path = root / name
    if path.exists():
        data = path.read_bytes()
    else:
        data = download_bytes(url, max_bytes=max_bytes, timeout=60, opener=opener)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"{name} changed. Review the edition before setting a new baseline.")
    if not path.exists():
        atomic_write_bytes(path, data)


def typeset(root, out, key, name, author, body, head):
    from reportlab.lib import colors
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate

    number, _ = SOURCES[key]
    raw = (root / (key + ".src")).read_text(encoding="utf-8-sig")
    text = raw.split("*** END OF")[0]
    text = text[CHAPTER.search(text).start():]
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
        is_heading = CHAPTER.match(paragraph)
        if is_heading and blocks:
            blocks.append(PageBreak())
        content = " ".join(paragraph.replace("_", "").split())
        blocks.append(Paragraph(escape(content), head if is_heading else body))
    page.build(blocks, onFirstPage=decorate, onLaterPages=decorate)
    print(name, page.page)


def main(target_dir):
    from reportlab.lib import colors
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    root = Path(target_dir).resolve()
    root.mkdir(exist_ok=True, parents=True)
    out = root / "output" / "pdf"
    out.mkdir(exist_ok=True, parents=True)

    for key, (n, digest) in SOURCES.items():
        verify(root, key + ".src", f"https://www.gutenberg.org/cache/epub/{n}/pg{n}.txt", digest)
    for key, digest in CENSUS.items():
        verify(
            root,
            "census-" + key + ".pdf",
            f"https://www2.census.gov/programs-surveys/decennial/2020/data/apportionment/apportionment-2020-table{key}.pdf",
            digest,
        )

    book_font = find_font("DejaVuSerif.ttf", "KB_GROUNDING_BOOK_FONT")
    label_font = find_font("DejaVuSans.ttf", "KB_GROUNDING_LABEL_FONT")
    pdfmetrics.registerFont(TTFont("Book", book_font))
    pdfmetrics.registerFont(TTFont("Label", label_font))
    body = ParagraphStyle(
        "Book", fontName="Book", fontSize=11.7, leading=17, spaceAfter=8,
        allowOrphans=0, allowWidows=0, textColor=colors.HexColor("#181b20"),
    )
    head = ParagraphStyle(
        "Title", fontName="Book", fontSize=21, leading=29, spaceAfter=19,
        keepWithNext=True, textColor=colors.HexColor("#203956"),
    )

    typeset(root, out, "alice", "Alice’s Adventures in Wonderland", "Lewis Carroll", body, head)
    typeset(root, out, "oz", "The Wonderful Wizard of Oz", "L. Frank Baum", body, head)
    typeset(root, out, "pinocchio", "The Adventures of Pinocchio", "Carlo Collodi", body, head)


if __name__ == "__main__":
    main(sys.argv[1])
