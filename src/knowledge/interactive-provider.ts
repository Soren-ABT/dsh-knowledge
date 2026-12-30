/** Providers that run the model on this machine and therefore need its GPU and cores. */
const LOCAL_INTERACTIVE_PROVIDERS = new Set(['ollama', 'local', 'llama.cpp', 'vllm', 'lmstudio'])

/**
 * Whether an interactive model request should park bulk embedding.
 * Remote providers (for example DeepSeek's API) leave the indexing pipeline running.
 */
export function shouldPreemptForProvider(provider: string | undefined): boolean {
  return LOCAL_INTERACTIVE_PROVIDERS.has(provider?.trim().toLowerCase() ?? '')
}
