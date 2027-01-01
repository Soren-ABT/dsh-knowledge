/** A standalone tokenizer has no ONNX or Transformers dependency. */
export const LOCAL_TOKENIZER_RUNTIME = '0.2.0'

/** Cached embeddings and rerankers need a new probe if either engine changes.
 * OCR resolves the same native runtime in a separate process. */
export const LOCAL_MODEL_RUNTIME = Object.freeze({
  transformers: '4.3.1',
  onnxruntime: '1.30.0',
} as const)
