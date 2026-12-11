#!/usr/bin/env bash
# Prepare the managed local-embedding runtime used by the OpenVINO worker.
#
# Creates a private virtual environment, installs the OpenVINO runtime, and
# exports Qwen3-Embedding-0.6B to OpenVINO IR when the model directory is
# missing. The plugin then discovers the runtime and model automatically:
#
#   <DSH_HOME>/storages/knowledge-igpu/venv/bin/python
#   <DSH_HOME>/storages/knowledge-igpu/model/openvino_model.xml
#
# Usage:
#   scripts/setup-local-embeddings.sh [--npu-driver] [--model-dir DIR]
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

while [ $# -gt 0 ]; do
  case "$1" in
    --npu-driver) install_npu=1; shift ;;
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
"$venv/bin/pip" install --upgrade pip >/dev/null
"$venv/bin/pip" install --progress-bar off openvino transformers numpy

if [ ! -f "$model/openvino_model.xml" ]; then
  echo "exporting Qwen3-Embedding-0.6B to OpenVINO IR at $model"
  echo "the model is about 1.2 GB; the first run downloads it from Hugging Face"
  "$venv/bin/pip" install --progress-bar off "optimum[openvino]"
  mkdir -p "$model"
  "$venv/bin/optimum-cli" export openvino \
    --model Qwen/Qwen3-Embedding-0.6B \
    --task feature-extraction \
    "$model"
fi

echo
echo "runtime: $venv/bin/python"
echo "model:   $model"
echo
echo "The worker tries NPU, then the Intel iGPU, then CPU; the discrete GPU is never used."
echo "Set these in the plugin config if auto-discovery does not find the runtime:"
echo "  localEmbeddingDevice: auto"
echo "  ovPython: $venv/bin/python"
echo "  ovModelDir: $model"
