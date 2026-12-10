# SharePoint and OneDrive sources

A graph-backed base mirrors one SharePoint document library or OneDrive drive
through Microsoft Graph. Files are downloaded and ingested through the same
parser → OCR → chunk → embedding pipeline as panel uploads; deletion in the
drive removes the local document on the next delta sync.

## App registration

Create an Entra ID app registration with an **application** permission:

- `Sites.Read.All` for every site the app may read, or
- `Sites.Selected` scoped to the exact sites/OneDrive accounts you need.

Grant admin consent. The sync uses the app-only client-credentials flow; it
never stores or forwards a user token. Record the tenant id, client id and
client secret as deployment configuration (or admin panel settings).

## Configuration keys

```yaml
- id: knowledge
  name: dsh-knowledge/knowledge
  config:
    sharepointTenantId: ''      # Entra tenant id
    sharepointClientId: ''      # app registration client id
    sharepointClientSecret: ''  # app registration secret (never returned to readers)
    sharepointBaseUrl: ''       # empty = https://graph.microsoft.com/v1.0
    sharepointTokenUrl: ''      # empty = public-cloud login host
```

`sharepointBaseUrl` and `sharepointTokenUrl` also make sovereign clouds and
test proxies possible, e.g. `https://graph.microsoft.us/v1.0`. The token scope
is derived from the origin of `sharepointBaseUrl` (`<origin>/.default`).

The same five values can be set at runtime from the panel by an administrator
(`settings` permission). Readers without that permission receive an empty
`sharepointClientSecret` from `GET /knowledge/config`; no other reader-facing
route exposes the secret.

## Creating a base

Panel → **New base** → **Source type: SharePoint / OneDrive** → paste one of:

- a SharePoint site URL, e.g. `https://contoso.sharepoint.com/sites/HR`;
- a OneDrive account (UPN), e.g. `alice@contoso.com`;
- a OneDrive personal-site URL, e.g.
  `https://contoso-my.sharepoint.com/personal/alice_contoso_com`;
- an explicit Graph drive id (`b!...` or `drive:b!...`).

The service resolves the site and default drive through Graph before the base
row is written, then stores `config.sharepoint = { target, siteId, driveId,
oneDrive }`. Press **Sync** in the base header to run the first delta sync.
The header shows the drive target, last sync time and created/updated/deleted/
failed counts; administrators get a gear button for the Graph connection.

HTTP surface:

- `POST /knowledge/bases` with `{ name, sharepoint: { target } }` (settings)
- `POST /knowledge/bases/:id/sharepoint/sync` (sync permission plus `settings` or base ownership)
- `GET  /knowledge/bases/:id/sharepoint/status` (read)
- `GET/PUT /knowledge/config` (`sharepoint*` keys; PUT requires settings)

## Sync behavior

- `/drives/{driveId}/root/delta` is paged until a delta link is returned;
  `@odata.nextLink`/`@odata.deltaLink` are accepted alongside the SDK-style
  `nextLink`/`deltaLink` names.
- The opaque delta cursor is persisted in `config.sharepoint.deltaToken` and is
  only committed after a complete run with **zero** item failures. A failed or
  truncated run keeps the previous cursor so the next sync re-reads that delta
  window and retries.
- Downloads are bounded (50 MiB per file) and each sync is bounded (100 pages /
  2,000 delta items). Reaching either ceiling returns `status: "partial"` and
  `truncated: true` without committing the cursor.
- Files are matched case-insensitively by extension against the knowledge
  parser set: `txt, md, markdown, mdx, csv, html, htm, json, log, pdf, docx,
  doc, pptx, ppt, xlsx, xls, epub`.
- A changed drive item reuses its existing document id; identical bytes only
  refresh the permission snapshot. A deleted delta item removes chunks, the raw
  copy and the document row.
- Parsing/OCR/embedding failures are reported per item and counted in
  `failed`; the document is not published.

## Per-item permissions

Before a new/changed item is ingested, the sync fetches
`/drives/{driveId}/items/{itemId}/permissions` and stores the resulting entries
on the document:

```json
{ "kind": "user",  "principal": "<entra user object id>",  "permission": "read" }
{ "kind": "group", "principal": "<entra group object id>", "permission": "write" }
```

Graph roles `read`, `write`, `owner`/`fullControl` map to `read`, `write`,
`full`. A signed-in reader may read the document when the ACL contains a user
entry whose principal equals their account id, or a group entry whose principal
equals one of their group ids (case-insensitive). All roles grant read access.

The existing ACL layer applies this snapshot to search hits (prefilter), base/document lists, document details, chunk/evidence access and the raw citation download. A base marked **Available to everyone** (`shared:
true`) bypasses the graph check entirely. An absent or empty snapshot on a
non-shared graph base is denied for every reader (fail closed), and the
ticketless model-facing service context cannot read non-shared graph bases.

### Identity limitation

Session identities come from the deployment's auth backend. In AD mode the
`SessionUser.id` is the AD account and `groups` are AD group names/SIDs. Graph
permission entries contain **Entra object ids**. Matching is exact id-to-id; a
deployment whose AD account/group names differ from Entra object ids needs a
mapping layer (for example, store the Entra object id as the session id, or
populate `groups` with Entra group ids). On-premises AD SIDs are not translated
to Entra ids automatically.

## Not covered

- No live tenant is available in the test environment. The integration test
  (`tests/sharepoint.spec.ts`) runs the real service and delta loop against a
  local HTTP fixture for token, site/drive resolution, delta paging, content
  download, permission snapshots, deletion and ACL filtering.
- Sharing links, sensitivity labels, conditional-access policies, site-level
  permission inheritance edge cases and Graph throttling/backoff are not
  evaluated. Only the item role assignments returned by `/permissions` are.
- The delta cursor is stored as `?token=`; a drive that only accepts a
  `$deltatoken` link form would need the cursor form adjusted.
