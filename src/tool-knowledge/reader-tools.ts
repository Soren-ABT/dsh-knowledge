/** Reader-safe Knowledge tools that both deployment modes register.
 *
 * The combined plugin and the split bridge share this contract. Research-only
 * allow-lists and tool hints derive from it so a tool cannot be advertised in
 * a profile that does not register it.
 */
export const SHARED_READER_TOOLS = [
  'knowledge_search',
  'knowledge_read_document',
  'knowledge_list_bases',
  'knowledge_list_documents',
  'knowledge_research',
] as const

/** Tools only the combined plugin provides (the split bridge cannot serve
 * evidence reads through its index channel). */
export const COMBINED_ONLY_READER_TOOLS = ['knowledge_read_evidence'] as const
