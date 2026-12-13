# SharePoint and OneDrive sources

A graph-backed base mirrors one SharePoint document library or OneDrive drive
through Microsoft Graph. Files are downloaded and ingested through the same
parser → OCR → chunk → embedding pipeline as panel uploads; deletion in the
drive removes the local document on the next delta sync.

Make changes in the connected drive, then run a sync. Direct file uploads,
pasted text and URL imports require a local base. A drive-backed base needs
the item identity and permissions supplied by Graph. Attach a drive to a
new or empty base after local imports finish. Even an empty folder counts
as a local item.

Sync skips confirmed zero-byte files and text files containing only whitespace.
Sync withdraws the previous revision if a file becomes blank. A short or failed download remains
a retryable error. An interrupted full listing that could not save its next
checkpoint restarts from the beginning, so unconfirmed permissions stay hidden.

## App registration

Create an Entra ID app registration with an **application** permission:

- `Sites.Read.All` for every site the app may read, or
- `Sites.Selected` scoped to the exact sites/OneDrive accounts you need.

For restricted Samba AD access the app also needs directory permission to
read `onPremisesSecurityIdentifier` for the users and groups in grants.
Verify the permissions and consent with the target tenant before syncing.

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
(`settings` permission). For readers without that permission, `GET /knowledge/config`
omits all five Graph connection fields, including `sharepointClientSecret`.

## Creating a base

Creating a connected library requires both `read` and `settings`. Edits to
the Graph connection apply to every connected library in this profile.
**Create** saves those edits before looking up the drive. If the dialog
reports that the settings were saved but the drive lookup failed, the edits
are still active. Check the connection before retrying. To reverse an edit,
enter the earlier value and save it again. A blank secret keeps the latest
saved secret.

Panel → **New base** → **Source type: SharePoint / OneDrive** → paste one of:

- a SharePoint site URL, e.g. `https://contoso.sharepoint.com/sites/HR`;
- a OneDrive account (UPN), e.g. `alice@contoso.com`;
- a OneDrive personal-site URL, e.g.
  `https://contoso-my.sharepoint.com/personal/alice_contoso_com`;
- an explicit Graph drive id (`b!...` or `drive:b!...`). The returned ID must match exactly.

The service resolves the site and default drive through Graph before the base
row is written, then stores `config.sharepoint = { target, siteId, driveId,
oneDrive }`. Press **Sync** in the base header to run the first delta sync.
Only users with `settings` see the drive target, last sync time, counts for
created, updated, deleted and failed items, and the connection settings
button. Other readers can check `configured` and the number of files
visible to them (`documentCount`) through the status API.

HTTP surface:

- `POST /knowledge/bases` with `{ name, sharepoint: { target } }` (`read` and `settings`)
- `POST /knowledge/bases/:id/sharepoint/sync` (sync permission plus `settings` or base ownership)
- `GET  /knowledge/bases/:id/sharepoint/status` (read)
- `GET /knowledge/config` requires `read`. `PUT /knowledge/config` requires `settings`.

## Sync behavior

When a Graph read or download returns HTTP 429, the indexer retries once
within the same request deadline. It honors a `Retry-After` of up to 15
seconds, or waits one second if the header is absent. For a longer delay
or another failure, the item stays unresolved for the next sync. The
indexer keeps the last successful delta cursor until reconciliation succeeds.

- `/drives/{driveId}/root/delta` is paged until a delta link is returned;
  `@odata.nextLink`/`@odata.deltaLink` are accepted alongside the SDK-style
  `nextLink`/`deltaLink` names. A repeating page fails the sync without
  committing a new cursor. Check the drive or proxy response before retrying.
- The saved cursor is the complete URL in `config.sharepoint.deltaLink`.
  Graph can return a valid URL without a separate token. The optional
  `deltaToken` field supports compatibility with earlier versions.
  The new cursor commits after a complete pass with no unresolved items.
  Bounded runs save a page URL and offset separately. Sync again to continue.
  If the already processed portion of that page changed, the plugin discards
  the enumeration and starts a full pass within the remaining sync budget.
  Unresolved failures keep the last committed cursor for a retry.
- Downloads are bounded (50 MiB per file) and each sync is bounded (100 pages /
  2,000 delta items). A cursor reset within a sync uses the remaining budget.
  If more data remains at either limit, the sync returns `status: "partial"` and
  `truncated: true` without committing the cursor.
- If a download exceeds the reported size or the 50 MiB ceiling, sync hides
  the previous copy and retries the change on the next run. It removes the
  old copy for an oversized file only when current metadata confirms its size.
- Files are matched case-insensitively by extension against the knowledge
  parser set: `txt, md, markdown, mdx, csv, html, htm, json, log, pdf, docx,
  doc, pptx, ppt, xlsx, xls, epub`.
- The drive ID and item ID identify each document. Separate items can have
  identical bytes and independent permissions. An update keeps the document ID.
  Matching bytes, filename and MIME type permit reuse of a complete index.
  A rename or MIME change triggers processing again. A deletion removes the
  document, its chunks and its saved original.
- If a folder change or expired cursor restarts a sync, the report includes
  completed actions from both passes. One item may appear twice, for example
  once when created and again when verified unchanged.
- `failed` counts failed items in this run’s report. `pendingRetries` counts
  unresolved items across the current set of delta pages. A later change
  can resolve an earlier failure. Even when this run has zero failures,
  earlier items can keep the sync partial. The plugin saves up to 2,048
  unresolved IDs. If the list cannot be retained, `pendingRetriesLowerBound`
  is true. The count then covers known items only and can be zero. Finish
  the remaining pages. If the retry list overflowed, the next sync starts
  a full drive listing to reconcile current files and deletions. The
  mirror stays hidden between the last incomplete page and a successful
  full listing, including while waiting for the next sync. Check
  persistent item failures before retrying a full listing.
- When parsing, OCR or embedding fails, the plugin withholds the previous revision from readers and model tools, including in a shared base. It restores access after it verifies the bytes and permissions and publishes the replacement. A failed update remains withheld until a successful sync. Restoring a base also requires access to every source revision, including in local authentication modes. A paused sync waits before publishing an item or saving its cursor and renews a permission check interrupted by the pause.
  File bytes, passages and permissions become visible together on success.
- If a MinerU submission loses its response, check the provider before
  retrying. The plugin blocks automatic resubmission of the same bytes for
  that drive item. A new item may have no local document to reparse. To
  recover without another MinerU call, an administrator can set
  `documentProcessorProvider` to `builtin` in the base configuration and run
  sync again. Check the resulting text and citations before restoring the
  previous processor. The built-in parser can produce different text and
  layout. Restoring the setting does not reparse unchanged items.
- Reader status reports only configuration availability and visible document
  count. Paging links and delta tokens stay in the private store.
- Link-scoped, invitation and time-limited permissions do not become
  searchable directory grants. Use a direct user or group grant.

## Per-item permissions

Before ingesting a new or changed item, sync reads
`/drives/{driveId}/items/{itemId}/permissions`. Named roles in that response
can be direct or inherited. Sync does not filter on `inheritedFrom` or walk
parent sites to infer missing grants. Test with a representative reader
after changes to site inheritance. Without SID resolution, the
document stores Entra object IDs. When Graph provides a user's principal
name (UPN), the snapshot includes it as a separate user entry. Group display
names do not grant access. The Samba configuration uses verified directory
SIDs as described below.

```json
[
  { "kind": "user",  "principal": "<entra user object id>",  "permission": "read" },
  { "kind": "user",  "principal": "alice@corp.example",     "permission": "read" },
  { "kind": "group", "principal": "<entra group object id>", "permission": "write" }
]
```

Graph roles `read`, `write` and `owner`/`fullControl` map to read, write
and full access. Each includes read access. A missing or empty ACL denies
access to a restricted item. A shared base deliberately bypasses item-level
filtering. A model tool without a ticket cannot search a restricted drive.

Every managed item keeps the drive ID it was imported from. If the active
binding is missing or names a different drive, the item stays hidden. To
switch drives, create another base or remove the old drive’s documents after
its sync finishes. Deleting a local copy leaves the remote item intact.
The next sync starts a full listing and restores items still on the drive.
For a permanent removal, delete the item in the drive and sync the base.
During a drive sync, wait for completion before deleting local copies.
A sync from the previous drive cannot publish a cursor or
content into the new binding. A private owner sees a completion
acknowledgment when requesting sync. Only a settings administrator can see
the drive-wide report and paths.

### Identity matching

In Samba AD mode the sync resolves Entra object IDs through the Graph
[user](https://learn.microsoft.com/en-us/graph/api/resources/user?view=graph-rest-1.0)
and [group](https://learn.microsoft.com/en-us/graph/api/resources/group?view=graph-rest-1.0)
endpoints. The stored snapshot contains only resolved `sid:` grants.
For example, if the user above has a synchronized SID and the group is
cloud-only, only the user grant remains, with a principal such as
`sid:S-1-5-21-100-200-300-1101`. A user SID must match a verified user grant. A group SID must
match a verified group grant. A display name, a login string or a cloud-only
account with no synchronized SID cannot substitute for one. The mock backend
supports exact object-ID fixtures.

Lookups are cached within one sync. The first SID-aware pass re-reads old
snapshots without using the old delta cursor. A failed permission refresh
clears the stale grant and prevents cursor advancement. Sync after source
permission changes and sign in again after an AD group change. Test an
allowed and denied reader before making a restricted drive available.

## Not covered

- No live tenant is available in the test environment. The integration test
  (`tests/sharepoint.spec.ts`) runs the real service and delta loop against a
  local HTTP fixture for token, site/drive resolution, delta paging, content
  download, permission snapshots, deletion and ACL filtering.
- Sharing links, sensitivity labels, conditional-access policies, site-level
  permission inheritance edge cases and real-tenant throttling still need
  site validation. Only the item role assignments returned by `/permissions`
  are evaluated. Tests simulate rate limits on Graph reads and downloads.
  Token requests do not retry automatically.
- The reader accepts `token` and `$deltatoken` when extracting the cursor.
  Check compatibility with the drive’s delta API before scheduling sync.

### When a saved delta cursor expires

A 410 response on a delta page starts a fresh drive enumeration. The plugin
withholds access to managed drive documents while it rebuilds the snapshot.
It saves the new cursor after verifying all pages and permissions and
removing formerly indexed items that are absent from the drive.

An incremental folder change also triggers a full scan because Graph can
omit changes to descendants. The same applies to an untracked deletion
when the item might have been a folder. If the event identifies a file or
the plugin already knows it was a file, it removes any local copy and
continues the current scan.

When a folder event follows files in a full scan, the plugin rechecks their
paths, versions (eTags), reported sizes and permissions before publishing.
This check can span several sync runs without downloading the files again.
A mismatch requires a fresh scan.

For a change to a live item with no type, the plugin checks the current drive
item. An unresolved type leaves the sync partial and prevents both cursor
advancement and removal of unseen documents. Unsupported and oversized
files are excluded. A previous searchable copy must be removed before those
items can advance the cursor. Sync is read-only on the drive.

Microsoft describes full enumeration after cursor expiration in its [drive delta documentation](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0).
