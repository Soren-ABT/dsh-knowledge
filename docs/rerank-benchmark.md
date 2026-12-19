# Reranker device benchmark

The local reranker is `Xenova/bge-reranker-base`, a cross-encoder that scores
each query/passage pair. The scheduler contract allows CPU or NPU, never the
discrete GPU.

## Measured numbers

| Device | Model form | Per pair | Notes |
|---|---|---|---|
| CPU (plugin worker) | ONNX int8 | 57–100 ms | Live `/knowledge/search`, 38–39 candidates, `rerank.elapsedMs` 2153–3904 ms. |
| NPU | OpenVINO IR, static 1x512 | 272 ms | Converted from the same ONNX file; first compile ~10 s. |
| Intel iGPU | OpenVINO IR, dynamic | failed | Converted int8 graph rejects dynamic input memory on GPU.0. |
| CPU (OpenVINO IR) | OpenVINO IR, dynamic | failed | Converted int8 graph fails shape inference in CPU plugin. |

The NPU is roughly 3–5x slower per pair than the ONNX CPU worker. Two reasons:
the NPU requires a fixed 1x512 shape, so every pair is padded to 512 tokens, and
it scores one pair at a time instead of the CPU worker's batched 16.

## Decision

Reranking stays on the CPU. The current CPU worker is faster, does not consume
the NPU that search queries use, and needs no model conversion. The benchmark
also shows the converted int8 graph is only reliable on the NPU plugin, so
routing rerank through OpenVINO would add a fragile dependency for a slower
result.

## Reproducing

The OpenVINO worker environment is at `<DSH_HOME>/storages/knowledge-igpu/venv`.
Convert the cached ONNX file with `ov.convert_model` and `ov.save_model`, then
reshape the graph to `{'input_ids': [1, 512], 'attention_mask': [1, 512]}` for
the NPU. Live CPU numbers come from the `rerank` object in any hybrid search
response.
