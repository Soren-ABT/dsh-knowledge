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
sets the password (minimum 10 characters) and signs the operator in. The scrypt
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
each session's credential cache is removed on logout/expiry.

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

Group values may be sAMAccountName values or SIDs. Membership is resolved at
sign-in from the user's own ticket (nested groups included). A user with no
matching group cannot sign in. `read` is required for retrieval, document
lists, citation/raw downloads; `settings` gates base/content administration;
`sync` gates directory imports/rescans; `models` gates local model/processor
management; `policy` gates the read-only policy endpoint.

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

By default each file is authorized by probing its **containing folder** with
the signed-in user's ticket over SMB3 (signing and encryption required). Set
`"verifyFiles": true` to additionally open and SHA-256 each file, which
enforces per-file ACLs and catches changed bytes at the cost of a much slower
probe. Decisions are cached for about 60 seconds; every failure (missing
ticket, SMB error, unmappable path, missing digest when verifying files)
hides the document.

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

Tool calls have no browser session and therefore no Kerberos ticket. In
`authMode: ad`, model tools only see shared bases and bases without SMB
coordinates; SMB-backed bases are hidden from tools and must be searched from
the signed-in panel. `authMode: none`/`local` keep the previous trusted-local
behaviour.

## Samba worker requirements

The Python worker (`src/runtime/ad/check_access.py`, copied to
`lib/runtime/ad/` by the build) needs `python3-samba` and a working
`krb5.conf`. A disposable Samba AD lab recipe is available in the sibling
kb-v2 reference checkout at `docs/ad-lab.md`; the mock backend
(`adBackend: mock` + `adMockFile`) exercises the same authentication, policy
and ACL paths without a domain controller:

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
