"""Dedicated, offline Qwen3-Embedding CUDA worker. Same JSONL protocol as ov_embed."""
import base64
from itertools import accumulate, chain
import json
import os
import sys

if os.environ.get("DSH_KNOWLEDGE_ALLOW_MAIN_GPU") != "1" or sys.argv[2] != "main":
    raise SystemExit("The discrete GPU worker requires explicit main-lane admission")

# Only this dedicated process tokenizes in parallel. Bound the Rayon pool
# independently of the OpenVINO CPU inference workers.
os.environ["TOKENIZERS_PARALLELISM"] = "true"
os.environ["RAYON_NUM_THREADS"] = "3"

import torch
from transformers import AutoModel, AutoTokenizer

torch.set_num_threads(1)
if not torch.cuda.is_available():
    raise SystemExit("CUDA is unavailable")
directory = sys.argv[1]
tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, padding_side="right", trust_remote_code=False)
# Load only local, non-executable weights. Never use the text generation head.
model = AutoModel.from_pretrained(
    directory, local_files_only=True, trust_remote_code=False, use_safetensors=True, dtype=torch.float16,
    attn_implementation="sdpa",
).eval().to("cuda:0")
if model.config.model_type != "qwen3" or model.config.hidden_size != 1024:
    raise SystemExit("Expected Qwen3-Embedding-0.6B with 1024 dimensions")


@torch.inference_mode()
def padded(texts):
    inputs = tokenizer(texts, padding=True, truncation=True, max_length=512,
                       return_tensors="pt").to("cuda:0")
    last = inputs["attention_mask"].sum(dim=1) - 1
    # With right padding and causal attention no valid token can attend to a
    # pad to its right. Omitting the dense mask lets SDPA use fused kernels.
    hidden = model(input_ids=inputs["input_ids"], use_cache=False).last_hidden_state
    rows = hidden[torch.arange(len(texts), device=hidden.device), last]
    return torch.nn.functional.normalize(rows.float(), dim=-1).cpu().numpy()


def packed_attention(module, query, key, value, attention_mask, scaling, offsets, longest, **kwargs):
    # One causal sequence per passage. No token in one document may attend
    # to tokens in another, even when they share a single projection pass.
    output = varlen_attn(
        query[0].transpose(0, 1), key[0].transpose(0, 1), value[0].transpose(0, 1),
        offsets, offsets, longest, longest, scale=scaling, window_size=(-1, 0),
    )
    return output.unsqueeze(0), None


fused = None


def forward_packed(ids, positions, offsets, longest, dummy=False):
    ends = offsets[1:-1] if dummy else offsets[1:]
    if fused is not None:
        rows = fused(ids, positions, offsets, longest, ends)
    else:
        hidden = model(
            input_ids=ids, position_ids=positions, attention_mask={"full_attention": None},
            offsets=offsets, longest=longest, use_cache=False,
        ).last_hidden_state
        rows = hidden[0, ends - 1]
    return torch.nn.functional.normalize(rows.float(), dim=-1)


class GraphCache:
    """Bounded CUDA replay for one serial worker, with shared scratch storage."""

    def __init__(self):
        self.graphs = {}
        self.stream = torch.cuda.Stream()
        self.pool = torch.cuda.graph_pool_handle()
        self.stream.wait_stream(torch.cuda.current_stream())

    def run(self, items, lengths, size):
        # One independent dummy passage rounds the token count up to the
        # next bucket. Its rows are never returned or attended to by real text.
        padding = size - sum(lengths)
        spans = [*lengths, padding]
        values = [
            torch.tensor([list(chain.from_iterable(items)) + [0] * padding], dtype=torch.int64),
            torch.tensor([list(chain.from_iterable(map(range, spans)))], dtype=torch.int64),
            torch.tensor(list(accumulate(spans, initial=0)), dtype=torch.int32),
        ]
        with torch.cuda.stream(self.stream):
            if size not in self.graphs:
                static = [value.to("cuda:0") for value in values]
                reference = forward_packed(*static, 512, True).cpu()
                graph = torch.cuda.CUDAGraph()
                with torch.cuda.graph(graph, pool=self.pool, stream=self.stream):
                    output = forward_packed(*static, 512, True)
                graph.replay()
                if not torch.allclose(output.cpu(), reference, rtol=1e-3, atol=1e-4):
                    raise ValueError("CUDA graph capture changed output")
                self.graphs[size] = graph, static, output
            graph, static, output = self.graphs[size]
            for target, source in zip(static, values):
                target.copy_(source)
            graph.replay()
            # Finish the copy before any graph reuses the shared memory pool.
            return output.cpu().numpy()


# One width per worker keeps capture memory bounded. Smaller batches during
# OCR and other explicit widths run eagerly without additional graph caches.
graph_width = 16 if os.environ.get("DSH_KNOWLEDGE_CUDA_BATCH") == "16" else 32
graph_step = 16 * graph_width  # Padding always fits the 512-token limit.
replayed_texts = 0
graph_cache = None
graph_enabled = os.environ.get("DSH_KNOWLEDGE_CUDA_GRAPHS", "1") == "1"


@torch.inference_mode()
def packed(texts):
    global graph_cache, graph_enabled, replayed_texts
    items = tokenizer(texts, truncation=True, max_length=512, return_attention_mask=False)["input_ids"]
    lengths = [len(item) for item in items]
    if not all(lengths):
        raise ValueError("Empty token sequence")
    # Limit replay to the common batch and at most sixteen graph shapes.
    tokens = sum(lengths)
    if graph_enabled and len(items) == graph_width and tokens < 16 * graph_step:
        try:
            if graph_cache is None:
                graph_cache = GraphCache()
            result = graph_cache.run(items, lengths, (tokens // graph_step + 1) * graph_step)
            replayed_texts += len(texts)
            return result
        except Exception as error:
            graph_enabled = False
            graph_cache = None
            print(f"CUDA replay unavailable ({type(error).__name__})", file=sys.stderr, flush=True)
    # Restart RoPE at zero for every passage and pool its last real token.
    offsets = torch.tensor(list(accumulate(lengths, initial=0)), dtype=torch.int32, device="cuda:0")
    ids = torch.tensor([list(chain.from_iterable(items))], device="cuda:0")
    positions = torch.tensor([list(chain.from_iterable(map(range, lengths)))], device="cuda:0")
    return forward_packed(ids, positions, offsets, max(lengths)).cpu().numpy()


# Keep older PyTorch/Transformers installations on SDPA. A CPU calibration
# with one passage cannot detect cross-passage leakage. Test the packed
# kernel against isolated attention before it can see any user input.
embed = padded
try:
    from torch.nn.attention.varlen import varlen_attn
    from transformers import AttentionInterface
    probes = ["Blue.", "The river crosses the forest before reaching the sea. " * 8,
              "独立的段落", "Blue.", "long input with numbers 123 " * 150, "Blue."]
    reference = padded(probes)
    AttentionInterface.register("kb_packed", packed_attention)
    model.set_attn_implementation("kb_packed")
    candidate = packed(probes)
    if not ((candidate * reference).sum(axis=1) >= 0.9999).all():
        raise ValueError("Packed attention failed isolation check")
    embed = packed
except Exception as error:
    if model.config._attn_implementation != "sdpa":
        model.set_attn_implementation("sdpa")
    print(f"Using padded SDPA ({type(error).__name__})", file=sys.stderr, flush=True)


def disable_fusion(error):
    global fused, graph_cache
    # A recorded graph must never outlive the weights it captured.
    graph_cache = None
    fused = None
    print(f"Using standard model projections ({type(error).__name__})", file=sys.stderr, flush=True)


if embed is packed and os.environ.get("DSH_KNOWLEDGE_CUDA_FUSED", "1") == "1":
    try:
        from cuda_qwen import PackedQwen
        with torch.inference_mode():
            fused = PackedQwen(model, varlen_attn)
            # Compare against ordinary isolated attention, including truncation
            # at the model limit and repeated text next to unrelated passages.
            candidate = packed(probes)
            if not ((candidate * reference).sum(axis=1) >= 0.9999).all():
                raise ValueError("Fused projection failed isolation check")
    except Exception as error:
        disable_fusion(error)
    torch.cuda.empty_cache()


def infer(texts):
    try:
        return embed(texts)
    except Exception as error:
        if fused is None:
            raise
        disable_fusion(error)
    torch.cuda.empty_cache()
    return embed(texts)


# Only the disposable hardware gate requests runtime provenance. Collect
# actual affinity inside the worker, including when taskset is unavailable.
benchmark_runtime = None
if os.environ.get('DSH_KNOWLEDGE_BENCHMARK_NONCE'):
    import transformers
    from importlib.metadata import version, PackageNotFoundError
    try:
        triton_version = version('triton')
    except PackageNotFoundError:
        triton_version = ''
    benchmark_runtime = {
        'versions': {'python': sys.version.split()[0], 'transformers': transformers.__version__, 'torch': str(torch.__version__), 'cuda': str(torch.version.cuda), 'device': torch.cuda.get_device_name(0), 'capability': '.'.join(map(str, torch.cuda.get_device_capability(0))), 'triton': triton_version},
        'affinity': sorted(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else [],
    }


for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        texts = request["texts"]
        vectors = infer(texts) if texts else []
        reply = {"id": request["id"], "dims": 1024, "device": "GPU.1"}
        if benchmark_runtime is not None:
            reply['runtime'] = {**benchmark_runtime, 'execution': {
                'attention': 'packed' if embed is packed else 'sdpa', 'fused': fused is not None,
                'graphs': graph_enabled, 'replayedTexts': replayed_texts,
            }}
        if texts and request.get("format") == "f32le":
            reply["vectorsF32"] = base64.b64encode(vectors.astype("<f4", copy=False).tobytes()).decode("ascii")
        else:
            reply["vectors"] = vectors.tolist() if texts else []
        reply = json.dumps(reply, allow_nan=False)
    except Exception as error:
        reply = json.dumps({"id": request.get("id"), "error": str(error)})
    print(reply, flush=True)
