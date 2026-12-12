# Retrieval controls

## Automatic retrieval mode

`autoRetrieveMode` decides when the plugin injects background evidence:

| mode | behavior |
|---|---|
| `every` (default) | search automatically on each user message (throttled by topic/interval) |
| `first` | only until the first successful evidence injection in the session |
| `manual` | never automatic — the model must call `knowledge_search` |

Configure per profile/base in the RAG settings panel or `cordis.patch.yml`
(`autoRetrieveMode: every|first|manual`). `autoRetrieve: false` still disables
the feature entirely. A base can narrow the profile policy. With a profile
set to `every`, a base set to `manual` stays out of automatic retrieval,
and a base set to `first` is eligible until the first committed injection.
Naming an excluded base does not silently fall back to a different one.

## Tool schema

Use `knowledge_list_bases` to discover visible base IDs. The
`knowledge_search` tool accepts the following parameters.

- `query` — a model-written search string, **or**
- `userMessage` — the user's latest message verbatim (used for the vector query),
- `keywords[]` — a few extra terms added as variants (max 3),
- `baseIds[]` — search a subset of the enabled, visible bases.

The tool recommends checking relevant internal sources first. The optional
usage prompt reads the current profile each time it is assembled. In `manual`
mode it reminds the model to call `knowledge_search` for internal evidence.

## Adaptive passage count

Automatic retrieval compares the scores. A clear winner can supply a single
passage. Several close scores can bring in up to six. For five minutes after a
result, each follow-up on the same topic can add at most one new passage.
After that window or on a new topic, the usual score-based limits apply.

## Omitting irrelevant results (optional second step)

After a search the model may call `knowledge_omit_results` with the `chunkIds`
it judged irrelevant (or `confirmNone: true` to keep everything). Omitted
chunks are excluded from future `knowledge_search` results and auto-retrieval
for that agent. Omitting passages requires an active agent ID. Closing the
agent clears its exclusions, even if a later conversation reuses the ID.

Cost and limits:

- one extra tool round-trip (small prefill penalty);
- DSH 0.2.2-rc.4 has no API to rewrite already-rendered context, so the
  previously returned text remains until normal compaction — only future
  retrieval is filtered. The tool description states this explicitly.
- thinking cannot be toggled per tool call by the plugin; that remains a
  model/session setting.
