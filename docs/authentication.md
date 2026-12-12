# Authentication and per-user file ACLs

The knowledge panel and its JSON API can run in three modes. The mode is a
deployment setting (`cordis.patch.yml` / profile config); it is not editable
from the browser.

| `authMode` | Sign-in | Permissions |
| --- | --- | --- |
| `none` (default) | none — trusted local user | everything |
| `local` | local admin password (scrypt) | everything for the admin |
| `ad` | Kerberos `kinit` + Samba LDAP groups | from the group policy file |

## Configuration keys

```yaml
- id: knowledge
  name: dsh-knowledge/knowledge
  config:
    authMode: none            # none | local | ad
    adConfigPath: ''          # JSON: realm/DC/policy/session settings
    adBackend: samba          # samba | mock (development/tests)
    adMockFile: ''            # JSON principal map when adBackend: mock
    adGroupPolicyFile: ''     # optional override of the AD file's policy path
```

### Local admin password

`authMode: local` starts in setup mode. The first `POST /knowledge/auth/password`
requires the one-time setup token shown in the host log and a loopback connection. It sets the password (minimum 10 characters) and signs the operator in. The scrypt
hash is stored in the knowledge domain; the password itself is never stored or
sent to a model. Later changes require a signed-in administrator.

### AD configuration file (`adConfigPath`)

```json
{
  "realm": "KB.EXAMPLE",
  "domainController": "dc1.kb.example",
  "groupPolicyFile": "/etc/dsh-knowledge/groups.json",
  "sessionMinutes": 10,
  "kinitPath": "/usr/bin/kinit",
  "pythonPath": "/usr/bin/python3"
}
```

`sessionMinutes` also bounds the Kerberos ticket lifetime. Sessions and ticket
caches are process-local: restarting the server clears every AD session, and
each session's credential cache is removed on logout, expiry or eviction.
The registry holds at most 2,048 sessions and evicts the oldest first. Disabling
an account invalidates its sessions immediately. Changing the local password
requires a fresh login on each device.

### Existing domain accounts

Samba sign-in uses the verified object SID to derive a stable account ID
(`ad-` followed by the SHA-256 of the uppercase SID). A renamed user keeps
their bases and controls. A new user with a recycled sign-in name gets a
different account. The panel shows the principal as a display name.

Before upgrading a deployment that stored owners, usage or limits under UPNs,
verify the original object SID for **each** retained account with the directory
administrator. Add a permanent `legacyAccountIds` map to the protected AD
configuration file. For example, a verified mapping could look like this.

```json
{ "legacyAccountIds": { "S-1-5-21-111-222-333-1001": "reader@example.org" } }
```

The mapping retains the old storage key for that SID only. Duplicate bindings
fail closed. An unbound SID starts a new account without access to legacy
private bases or the legacy account's quota and controls. Review the mapping
and test disabled accounts before opening access. Remove mappings only after
migrating the corresponding ownership, usage and controls. The offline mock
backend continues to use fixture account names.

### Group policy file

```json
{
  "read":     ["KB-Readers"],
  "settings": ["KB-Settings-Admins"],
  "sync":     ["KB-Operators"],
  "models":   ["KB-Model-Admins"],
  "policy":   ["KB-Access-Admins"]
}
```

The Knowledge panel needs `read`. Permissions are independent. For example,
give a panel operator both `KB-Readers` and `KB-Operators` in this mapping.
An account with only `sync` can sign in and use authorized sync APIs but
cannot open the base list. Assign `read` only where that access is intended.

Group values may be sAMAccountName values or SIDs. At sign-in the Samba
worker checks the authenticated identity and intersects the ticket’s groups
with the current directory membership, including nested groups, over sealed
LDAP. The verified user and group SIDs can match [synchronized Graph
grants](sharepoint.md#identity-matching). New sign-ins pick up directory group membership changes. After editing the role mapping file, reload the plugin or restart the profile during a maintenance window so the service reads the new mapping and drops old sessions. Verify access with a fresh sign-in. A user with no
matching group cannot sign in. Use `read` for search, document lists, citations
and downloads. Use `sync` for directory imports, rescans and SharePoint sync.
Use `models` for model discovery, downloads, tests and processor checks.
Base and content administration, managed MinerU, OCR installation and
model cache selection or relocation require `settings`. Use `policy` to read
the group policy.

### Server paths and interrupted imports

Server path imports require `sync`. In Active Directory (AD) mode, you need
both `settings` and `sync` to bind or change a source path. With both
permissions you can import from any path the host can read, including
outside the configured SMB mount. Readers still need access to the files.

Other AD operators can import only within a restricted library’s configured
`smb.localRoot`. The service checks the target with the operator’s ticket
before scanning for quota. Use a trusted mount with stable paths. Delegated
imports reject symbolic links and paths outside the mount. In local and
trusted modes, a configured SMB root still limits server paths.
Rescans require access to the bound source.

After an interrupted path import, sign back in with the original account. An administrator’s host-path import
requires that account to retain both settings and sync permissions. This also
works with a root derived from a directory container. Delegated work still
requires the configured mount and a renewed file check, even if the operator
has since gained settings permission. Older directory jobs without a saved
access mode use the original account’s current role on their first restart.

If you change between AD and another sign-in mode, saved user imports and
reindexes that recorded their original mode are suspended. Check the pipeline
warning for the job ID. Restore the original mode and restart the service, or
cancel the saved job and start a new one. Use `POST /knowledge/reindex/:jobId/cancel`
for a rebuild and `POST /knowledge/import-directory/:jobId/cancel` for a folder.
Cancelling a job leaves already imported documents in place.

## Per-user document ACLs

A folder/directory base opts in by declaring SMB coordinates in its
`config.smb`:

```json
{
  "smb": {
    "server": "files01.corp.example",
    "share": "Data",
    "prefix": "Engineering",
    "localRoot": "/mnt/data/Engineering"
  }
}
```

`localRoot` is optional but recommended: it maps indexed files back to share
paths, and without it the root is derived from the top-level directory
container (uploads have no share identity and are allowed).

For a private SMB library, the service checks the configured share prefix
to decide whether the user can see the library. Directory entries have their
own check against the directory itself. For a file backed by a share path,
the choice of check depends on `verifyFiles`.

- By default the service probes the containing folder. Files in the same
  folder can share a cached decision.
- With `"verifyFiles": true` the service opens the file instead of probing
  its parent. It compares the file's SHA-256 digest with the imported digest.
  This enforces per-file access and detects changed bytes. Budget for reading
  each file when its cached decision expires.

The checks use the signed-in user's ticket over signed, encrypted SMB3.
Decisions are cached for about 60 seconds. Missing tickets, SMB errors,
unmappable paths or missing required digests hide the affected content.

- Retrieval always filters before ranking: the requested scope is resolved,
  every document is checked, and the request filter is intersected before the
  search runs, so a hidden document never consumes a retrieval seat.

The same filtering applies to `GET /bases/:id/documents`, document/chunk/
evidence endpoints, raw citation downloads and search. Global statistics stay
behind `settings` in AD mode, and reader config responses redact provider keys.

### Shared bases

A base with `config.shared: true` is searchable by every authenticated reader
and bypasses the per-file SMB probe. This is a deliberate publication action:
the SMB file server's ACLs are no longer consulted for that base. Only a user
with `settings` sees/saves the "Available to everyone" control in the base
settings panel.

### Model-facing tools

In AD mode, tools have no browser ticket. They can read explicitly shared
bases and unowned internal catalog bases. They cannot search private bases
or restricted SMB and Graph sources. Mutating tools are disabled in AD mode.
Use the signed-in panel for changes. An administrator can pause or resume
processing for the entire profile using the `settings` permission.

## Samba worker requirements

The Python worker (`src/runtime/ad/check_access.py`, copied to
`lib/runtime/ad/` by the build) needs `python3-samba` and a working
`krb5.conf`. The opt-in test in `tests/auth-http.spec.ts` needs a disposable
domain and share. See the [deployment checklist](GUIDE.md#79-deployment-checklist)
for site verification. For an offline unit test, use `adBackend: mock` and a
private temporary `adMockFile` with synthetic users.

```json
{
  "users": {
    "alice": {
      "password": "alice-Pw!2026",
      "groups": ["KB-Readers"],
      "paths": ["Engineering", "Engineering/**"]
    }
  }
}
```

`paths` are share-relative globs matched case-insensitively; `**` crosses path
separators, `*` does not.
