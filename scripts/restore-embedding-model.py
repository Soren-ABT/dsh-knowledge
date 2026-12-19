"""Verify or materialize the exact embedding artifacts used by this release."""
import argparse
import hashlib
import json
import pathlib
import shutil

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('action', choices=['verify', 'restore'])
parser.add_argument('directory', type=pathlib.Path)
parser.add_argument('--from-directory', type=pathlib.Path)
args = parser.parse_args()
manifest = json.loads(pathlib.Path(__file__).with_name('embedding-generation.json').read_text())
if manifest['version'] != 1:
    raise SystemExit('Unsupported embedding manifest')
names = {name for group in manifest['artifacts'] for name in group['files']}
if args.action == 'verify':
    if (args.directory.is_symlink() or not args.directory.is_dir()
            or {item.name for item in args.directory.iterdir()} != names):
        raise SystemExit('Model directory inventory does not match the release manifest')
if args.action == 'restore':
    args.directory.mkdir(mode=0o700, parents=True, exist_ok=False)

def verify(path, entry):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != entry['bytes']:
        raise SystemExit('Missing or incorrect artifact size for ' + path.name)
    checksum = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(4 * 1024 * 1024), b''):
            checksum.update(block)
    if checksum.hexdigest() != entry['sha256']:
        raise SystemExit('Incorrect artifact digest for ' + path.name)

for group in manifest['artifacts']:
    for name, entry in group['files'].items():
        if pathlib.Path(name).name != name:
            raise SystemExit('Invalid artifact name')
        dest = args.directory / name
        if args.action == 'restore':
            if args.from_directory:
                source = args.from_directory / name
            else:
                from huggingface_hub import hf_hub_download
                source = pathlib.Path(hf_hub_download(group['repo'], name, revision=group['revision'], token=False))
            with source.open('rb') as src, dest.open('xb') as out:
                shutil.copyfileobj(src, out, length=4 * 1024 * 1024)
        verify(dest, entry)
print('Verified every pinned embedding model and tokenizer file.')
