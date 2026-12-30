"""Build an isolated mixed search corpus from a Wikipedia export and PDF trials."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory


def copy_verified(source, dest, expected=None):
    if source.is_symlink() or not source.is_file():
        raise ValueError(f"Expected a regular file: {source}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    digest = sha256()
    with source.open("rb") as src, dest.open("xb") as dst:
        for block in iter(lambda: src.read(1 << 20), b""):
            digest.update(block)
            dst.write(block)
    if expected is not None and expected != digest.hexdigest():
        raise ValueError(f"PDF differs from scan manifest: {source.name}")
    return [dest.stat().st_size, digest.hexdigest()]


def build(wiki, trials, output, seed, expected_wiki=None):
    """Only library/ is indexable. Neither placement data nor answer keys go there."""
    if output.exists() or output.resolve().is_relative_to(wiki.resolve()):
        raise ValueError("Use a new output directory outside the Wikipedia tree")
    articles = sorted(p.relative_to(wiki) for p in wiki.rglob("*.md"))
    inputs = {}
    seen = set()
    for trial in trials:
        for row in json.loads((trial / "manifest.json").read_text(encoding="utf-8"))["files"]:
            name = row["file"]
            if Path(name).name != name or not name.lower().endswith(".pdf") or name.casefold() in seen:
                raise ValueError(f"Expected a unique PDF basename: {name}")
            seen.add(name.casefold())
            inputs[name] = (trial / "pdfs" / name, row["output_sha256"])
    if not articles or not inputs:
        raise ValueError("Both Wikipedia articles and research PDFs are required")
    output.parent.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(dir=output.parent) as tmp:
        root = Path(tmp) / "library"

        def copy_article(relative):
            return [relative.as_posix(), *copy_verified(wiki / relative, root / relative)]

        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = sorted(pool.map(copy_article, articles))
        raw = json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n"
        fingerprint = sha256(raw.encode()).hexdigest()
        if expected_wiki and fingerprint != expected_wiki:
            raise ValueError("Wikipedia manifest mismatch")

        def shuffle_key(path):
            return sha256(f"{seed}:{path.as_posix()}".encode()).digest()

        # Spread records among existing folders independently of relevance.
        folders = sorted({p.parent for p in articles}, key=shuffle_key)
        pdfs = []
        for i, name in enumerate(sorted(inputs)):
            source, checksum = inputs[name]
            relative = folders[i % len(folders)] / name
            pdfs.append([relative.as_posix(), *copy_verified(source, root / relative, checksum)])
        manifest = dict(seed=seed, articles=len(rows), wikipedia_sha256=fingerprint, pdfs=pdfs)
        ready = Path(tmp) / "manifest.json"
        ready.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        output.mkdir()
        root.rename(output / "library")
        ready.rename(output / "manifest.json")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wiki", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--expected-wiki", help="SHA-256 of the sorted article inventory")
    parser.add_argument("trials", type=Path, nargs="+", help="Output directories from prepare_scans.py")
    args = parser.parse_args()
    result = build(args.wiki, args.trials, args.output, args.seed, args.expected_wiki)
    print(result["articles"], "articles and", len(result["pdfs"]), "PDFs", result["wikipedia_sha256"])
