"""Optional inference-only kernels for the exact Qwen3-Embedding-0.6B layout.

The regular Transformers model stays intact for validation and fallback.
Only the Q/K heads of one token are updated, in place in a fresh projection.
The shared varlen attention operator still enforces passage boundaries.
"""
import torch
import torch.nn.functional as F
import triton
import triton.language as tl


@triton.jit
def _normalize_rotate(projection, qw, kw, cosine, sine, epsilon: tl.constexpr):
    # A token has 16 query heads followed by 8 key and 8 value heads.
    # Only launch 24 programs per token, leaving the values unchanged.
    token = tl.program_id(0)
    head = tl.program_id(1)
    i = tl.arange(0, 64)
    offset = token * 4096 + head * 128 + i
    a = tl.load(projection + offset).to(tl.float32)
    b = tl.load(projection + offset + 64).to(tl.float32)
    inv = tl.rsqrt(tl.sum(a * a + b * b, axis=0) / 128.0 + epsilon)
    # Match Qwen's FP32 reduction and cast before multiplying the weights.
    w0 = tl.where(head < 16, tl.load(qw + i), tl.load(kw + i))
    w1 = tl.where(head < 16, tl.load(qw + i + 64), tl.load(kw + i + 64))
    x = (a * inv).to(tl.float16) * w0
    y = (b * inv).to(tl.float16) * w1
    pos = token * 128 + i
    tl.store(projection + offset, x * tl.load(cosine + pos) - y * tl.load(sine + pos))
    tl.store(projection + offset + 64, y * tl.load(cosine + pos + 64) + x * tl.load(sine + pos + 64))


def _norm(layer, hidden):
    return F.rms_norm(hidden, layer.weight.shape, layer.weight, layer.variance_epsilon)


class PackedQwen:
    """A serial worker owns one immutable stack of concatenated projections."""

    def __init__(self, model, attention):
        config = model.config
        if ((config.model_type, config.hidden_size, config.head_dim, config.num_attention_heads,
             config.num_key_value_heads, config.num_hidden_layers) != ("qwen3", 1024, 128, 16, 8, 28)
                or config.rope_scaling or config.sliding_window or len(model.layers) != 28):
            raise ValueError("Unsupported model layout")
        self.model = model
        self.attention = attention
        self.weights = []
        for layer in model.layers:
            att = layer.self_attn
            projections = (att.q_proj, att.k_proj, att.v_proj)
            if (any(p.bias is not None or p.weight.shape != (width, 1024)
                    for p, width in zip(projections, (2048, 1024, 1024)))
                    or att.q_norm.variance_epsilon != att.k_norm.variance_epsilon):
                raise ValueError("Unsupported projection")
            weight = torch.cat([p.weight for p in projections])
            for value, shape in ((weight, (4096, 1024)), (att.q_norm.weight, (128,)),
                                 (att.k_norm.weight, (128,))):
                if (value.shape != shape or value.dtype != torch.float16 or not value.is_contiguous()
                        or value.device != torch.device("cuda:0")):
                    raise ValueError("Unsupported CUDA tensor")
            self.weights.append(weight)

    def __call__(self, ids, positions, offsets, longest, ends):
        hidden = self.model.embed_tokens(ids)
        tokens = ids.shape[1]
        if hidden.shape != (1, tokens, 1024) or hidden.device != self.weights[0].device:
            raise ValueError("Unexpected token embedding layout")
        cosine, sine = self.model.rotary_emb(hidden, positions)
        for value in (cosine, sine):
            if (value.shape != (1, tokens, 128) or not value.is_contiguous()
                    or value.dtype != torch.float16 or value.device != hidden.device):
                raise ValueError("Unexpected rotary table")
        for layer, weight in zip(self.model.layers, self.weights):
            att = layer.self_attn
            projected = F.linear(_norm(layer.input_layernorm, hidden)[0], weight)
            if not projected.is_contiguous() or projected.dtype != torch.float16:
                raise ValueError("Unexpected projection layout")
            _normalize_rotate[(tokens, 24)](
                projected, att.q_norm.weight, att.k_norm.weight, cosine, sine,
                att.q_norm.variance_epsilon, num_warps=1,
            )
            q, k, v = projected.view(tokens, 32, 128).split((16, 8, 8), dim=1)
            output = self.attention(q, k, v, offsets, offsets, longest, longest,
                                    scale=att.scaling, window_size=(-1, 0))
            hidden = hidden + att.o_proj(output.reshape(1, tokens, 2048))
            hidden = hidden + layer.mlp(_norm(layer.post_attention_layernorm, hidden))
        # The final RMS normalization is independent for each token.
        return _norm(self.model.norm, hidden[0, ends - 1])
