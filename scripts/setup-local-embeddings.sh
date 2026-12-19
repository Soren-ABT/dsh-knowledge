#!/usr/bin/env bash
# Prepare the managed local-embedding runtime used by the OpenVINO worker.
#
# Creates a private virtual environment, installs the OpenVINO runtime, and
# restores the pinned Qwen3-Embedding-0.6B OpenVINO IR when the model directory is
# missing. The plugin then discovers the runtime and model automatically:
#
#   <DSH_HOME>/storages/knowledge-igpu/venv/bin/python
#   <DSH_HOME>/storages/knowledge-igpu/model/openvino_model.xml
#
# Usage:
#   scripts/setup-local-embeddings.sh [--npu-driver] [--model-dir DIR] [--artifact-dir DIR]
#
# --npu-driver also installs the bundled Intel NPU packages (needs sudo).
# Optional environment: HF_ENDPOINT, PIP_INDEX_URL.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
dsh_home="${DSH_HOME:-$HOME/.dsh}"
managed="$dsh_home/storages/knowledge-igpu"
venv="$managed/venv"
model="$managed/model"
install_npu=0
artifact_dir=""

while [ $# -gt 0 ]; do
  case "$1" in
    --npu-driver) install_npu=1; shift ;;
    --artifact-dir) artifact_dir="$2"; shift 2 ;;
    --model-dir) model="$2"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

if [ "$install_npu" -eq 1 ]; then
  bash "$root/scripts/npu-driver/install.sh" --verify
  if (( EUID == 0 )); then
    echo 'Run embedding setup as the profile user. Install drivers separately as root.' >&2
    exit 1
  fi
  sudo -- /bin/bash "$root/scripts/npu-driver/install.sh"
fi

mkdir -p "$managed"
if [ ! -x "$venv/bin/python" ]; then
  echo "creating virtual environment at $venv"
  python3 -m venv "$venv"
fi
"$venv/bin/python" -m pip --disable-pip-version-check install --progress-bar off -r "$root/scripts/embedding-runtime-requirements.txt"
"$venv/bin/python" -m pip check

validate_model() {
  "$venv/bin/python" -B - "$1" "$root" <<'MODEL_CHECK'
import pathlib, sys
from openvino import Core
from transformers import AutoTokenizer
package = pathlib.Path(sys.argv[2])
sys.path[:0] = [str(package / tree / 'runtime/embed') for tree in ('src', 'lib')]
from ov_adapter import validate_embedding_output
root = pathlib.Path(sys.argv[1])
for name in ('openvino_model.xml', 'openvino_model.bin', 'tokenizer_config.json'):
    if not (root / name).is_file() or not (root / name).stat().st_size:
        sys.exit(1)
if not ((root / 'tokenizer.json').is_file() or all((root / n).is_file() for n in ('vocab.json', 'merges.txt'))):
    sys.exit(1)
validate_embedding_output(Core().read_model(str(root / 'openvino_model.xml')))
AutoTokenizer.from_pretrained(str(root), local_files_only=True, trust_remote_code=False)
MODEL_CHECK
}

if { [ -n "$artifact_dir" ] && ! "$venv/bin/python" "$root/scripts/restore-embedding-model.py" verify "$model"; } || ! validate_model "$model"; then
  mkdir -p -- "$(dirname -- "$model")"
  stage="$(mktemp -d -- "$(dirname -- "$model")/.kb-model.XXXXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  echo "restoring pinned model and tokenizer files to a staging directory"
  inputs=()
  if [ -n "$artifact_dir" ]; then inputs+=(--from-directory "$artifact_dir"); fi
  "$venv/bin/python" "$root/scripts/restore-embedding-model.py" restore "$stage/model" "${inputs[@]}"
  validate_model "$stage/model"
  "$venv/bin/python" - "$stage" "$model" <<'PUBLISH_MODEL'
import fcntl, os, pathlib, sys, tempfile
stage, target = map(pathlib.Path, sys.argv[1:])
# Reject a destination containing unrelated files. Never move the profile,
# a symlink, a home directory, or another application out of the way.
with (stage.parent / '.kb-model-install.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    backup = None
    if target.exists() or target.is_symlink():
        known = ('openvino_', 'tokenizer', 'config.', 'special_tokens_', 'merges.', 'vocab.', 'added_tokens.', 'generation_config.')
        if target.is_symlink() or not target.is_dir() or any(not f.is_file() or not f.name.startswith(known) for f in target.iterdir()):
            sys.exit('The model destination contains other data. Select an empty directory with --model-dir.')
        backup = pathlib.Path(tempfile.mkdtemp(prefix=target.name+'.previous-', dir=stage.parent)) / 'model'
        os.rename(target, backup)
    try:
        os.rename(stage / 'model', target)
    except BaseException:
        if backup is not None: os.rename(backup, target)
        raise
    if backup is not None: print('Preserved the previous model at', backup)
PUBLISH_MODEL
fi

echo
echo "runtime: $venv/bin/python"
echo "model:   $model"
echo
echo "Auto scheduling can use the CPU, Intel GPU, NPU and a qualified discrete GPU in parallel."
echo "Set localEmbeddingMainGpu to false to keep the discrete GPU out of embedding work."
echo "Set these in the plugin config if auto-discovery does not find the runtime:"
echo "  localEmbeddingDevice: auto"
echo "  ovPython: $venv/bin/python"
echo "  ovModelDir: $model"
