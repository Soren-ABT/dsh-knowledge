# Retrieval controls

## Automatic retrieval mode

`autoRetrieveMode` decides when the plugin injects background evidence:

| mode | behavior |
|---|---|
| `every` (default) | search automatically on each user message (throttled by topic/interval) |
| `first` | only until the first successful evidence injection for that agent |
| `manual` | never automatic — the model must explicitly call a retrieval tool |

Configure per profile/base in the RAG settings panel or `cordis.patch.yml`
(`autoRetrieveMode: every|first|manual`). `autoRetrieve: false` still disables
the feature entirely. A base can narrow the profile policy. With a profile
set to `every`, a base set to `manual` stays out of automatic retrieval,
and a base set to `first` is eligible until that agent's first committed injection.
In split mode the indexer counts a delivery when the bridge acknowledges
adding the evidence to the turn. Canceling before that step leaves the first
delivery available. Temporarily disabling automatic retrieval or selecting
manual mode keeps the existing delivery history for that agent.
Naming an excluded base does not silently fall back to a different one.

## Tool schema

Use `knowledge_list_bases` to discover visible base IDs. For the full
`knowledge_search` contract, see [tool behavior](FEATURES.md#83-tool-behaviour-details).

- A nonblank `query` takes precedence in every mode. Otherwise the tool uses
  `userMessage`. The selected text is trimmed and must contain 1–2,000 characters.
- `extraQueries` and `keywords` share three additional phrasings. The tool
  takes nonblank entries from `extraQueries` first and then `keywords`.
- Select one `baseId` or a subset with `baseIds`. The two options are
  mutually exclusive. An empty list returns no results.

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
chunks are excluded from future `knowledge_search` and `knowledge_research` results and auto-retrieval
for that agent. Omitting passages requires an active agent ID. Closing the
agent clears its exclusions, even if a later conversation reuses the ID.

Cost and limits:

- one extra tool round-trip (small prefill penalty);
- DSH 0.2.2-rc.4 has no API to rewrite already-rendered context, so the
  previously returned text remains until normal compaction — only future
  retrieval is filtered. The tool description states this explicitly.
- thinking cannot be toggled per tool call by the plugin; that remains a
  model/session setting.
