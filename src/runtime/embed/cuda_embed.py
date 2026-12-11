"""Dedicated, offline Qwen3-Embedding CUDA worker. Same JSONL protocol as ov_embed."""
import base64
import json
import os
import sys

if os.environ.get("DSH_KNOWLEDGE_ALLOW_MAIN_GPU") != "1" or sys.argv[2] != "main":
    raise SystemExit("The discrete GPU worker requires explicit main-lane admission")

import torch
from transformers import AutoModel, AutoTokenizer

torch.set_num_threads(1)
if not torch.cuda.is_available():
    raise SystemExit("CUDA is unavailable")
directory = sys.argv[1]
tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, padding_side="right")
# Load only local, non-executable weights. Never use the text generation head.
model = AutoModel.from_pretrained(
    directory, local_files_only=True, use_safetensors=True, dtype=torch.float16,
    attn_implementation="sdpa",
).eval().to("cuda:0")
if model.config.model_type != "qwen3" or model.config.hidden_size != 1024:
    raise SystemExit("Expected Qwen3-Embedding-0.6B with 1024 dimensions")


@torch.inference_mode()
def embed(texts):
    inputs = tokenizer(texts, padding=True, truncation=True, max_length=512,
                       return_tensors="pt").to("cuda:0")
    last = inputs["attention_mask"].sum(dim=1) - 1
    # With right padding and causal attention no valid token can attend to a
    # pad to its right. Omitting the dense mask lets SDPA use fused kernels.
    hidden = model(input_ids=inputs["input_ids"], use_cache=False).last_hidden_state
    rows = hidden[torch.arange(len(texts), device=hidden.device), last]
    return torch.nn.functional.normalize(rows.float(), dim=-1).cpu().numpy()


for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        texts = request["texts"]
        vectors = embed(texts) if texts else []
        reply = {"id": request["id"], "dims": 1024, "device": "GPU.1"}
        if texts and request.get("format") == "f32le":
            reply["vectorsF32"] = base64.b64encode(vectors.astype("<f4", copy=False).tobytes()).decode("ascii")
        else:
            reply["vectors"] = vectors.tolist() if texts else []
        reply = json.dumps(reply, allow_nan=False)
    except Exception as error:
        reply = json.dumps({"id": request.get("id"), "error": str(error)})
    print(reply, flush=True)
