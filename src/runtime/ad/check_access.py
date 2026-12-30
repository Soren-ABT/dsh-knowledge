#!/usr/bin/env python3
"""Kerberos/LDAP/SMB access checks for the knowledge reader.

Reads one JSON request on stdin and prints one JSON response:

  {"action": "groups", "dc": "dc01.corp.example",
   "groups": ["KB-Readers", ...], "principal": "alice@CORP.EXAMPLE"}
  {"action": "access", "items": [{"server", "share", "parts",
                                  "directory", "digest"}]}

The signing-in user's Kerberos ticket is taken from KRB5CCNAME. Requires the
Samba Python bindings (Debian/Ubuntu: python3-samba) and a working krb5.conf.
Access checks use SMB3 with signing and encryption required; file probes
verify SEC_FILE_READ_DATA open access and, when a digest is provided, also
verify the SHA-256 of the bytes actually read.

Group membership supports both Samba 4 (RootDSE tokenGroups extension) and
Windows Server AD DS (falling back cleanly to looking up the caller's user
object by userPrincipalName/sAMAccountName and reading its constructed
tokenGroups attribute via a SCOPE_BASE search).
"""

import hashlib
import json
import os
import sys


DENIED_NAMES = (
    "ACCESS_DENIED", "OBJECT_NAME_NOT_FOUND", "OBJECT_PATH_NOT_FOUND",
    "NOT_A_DIRECTORY", "FILE_IS_A_DIRECTORY", "SHARING_VIOLATION",
    "DELETE_PENDING", "BAD_NETWORK_NAME", "OBJECT_NAME_INVALID",
    "STOPPED_ON_SYMLINK", "NO_SUCH_FILE",
)

MAX_ITEMS = 64
MAX_PARTS = 64
MAX_DIGEST = 64


def credentials():
    from samba import credentials
    creds = credentials.Credentials()
    creds.set_named_ccache(os.environ["KRB5CCNAME"])
    creds.set_kerberos_state(credentials.MUST_USE_KERBEROS)
    creds.set_smb_signing(credentials.SMB_SIGNING_REQUIRED)
    creds.set_smb_encryption(credentials.SMB_ENCRYPTION_REQUIRED)
    return creds


def permitted(connection, parts, directory, digest=None):
    from samba.dcerpc import security
    from samba.samba3 import libsmb_samba_internal as smb
    path = "\\".join(parts)
    handle, info, _ = connection.create_ex(
        path,
        DesiredAccess=security.SEC_DIR_LIST if directory else security.SEC_FILE_READ_DATA,
        CreateDisposition=smb.FILE_OPEN,
        ShareAccess=smb.FILE_SHARE_READ if digest else (
            smb.FILE_SHARE_READ | smb.FILE_SHARE_WRITE | smb.FILE_SHARE_DELETE),
        CreateOptions=smb.FILE_DIRECTORY_FILE if directory else smb.FILE_NON_DIRECTORY_FILE,
    )
    try:
        if not digest:
            return True
        hasher = hashlib.sha256()
        offset = 0
        size = info["end_of_file"]
        while offset < size:
            data = connection.read(handle, offset, min(65536, size - offset))
            if not data:
                return False
            hasher.update(data)
            offset += len(data)
        return hasher.hexdigest() == digest
    finally:
        connection.close(handle)


def validate(item):
    if not isinstance(item, dict):
        return None
    server = item.get("server")
    share = item.get("share")
    parts = item.get("parts")
    if not isinstance(server, str) or not server or len(server) > 253:
        return None
    if not isinstance(share, str) or not share or len(share) > 255:
        return None
    if not isinstance(parts, list) or len(parts) > MAX_PARTS:
        return None
    clean = []
    for part in parts:
        if not isinstance(part, str) or not part or len(part) > 255:
            return None
        if part in (".", "..") or "\\" in part or "/" in part or "\x00" in part:
            return None
        clean.append(part)
    digest = item.get("digest")
    if digest is not None and (
            not isinstance(digest, str) or len(digest) != MAX_DIGEST
            or any(ch not in "0123456789abcdef" for ch in digest)):
        return None
    return {
        "server": server, "share": share, "parts": clean,
        "directory": item.get("directory") is True, "digest": digest,
    }


def check_access(items):
    from samba import NTSTATUSError
    from samba import ntstatus
    from samba.samba3 import libsmb_samba_internal as smb
    from samba.samba3 import param
    settings = param.get_context()
    settings.set("client min protocol", "SMB3")
    creds = credentials()
    denied = {getattr(ntstatus, "NT_STATUS_" + name) for name in DENIED_NAMES}
    connections, folders, results = {}, {}, []
    for raw in items[:MAX_ITEMS]:
        item = validate(raw)
        if item is None:
            results.append(False)
            continue
        target = (item["server"], item["share"])
        parts = tuple(item["parts"])
        try:
            if target not in connections:
                connections[target] = smb.Conn(*target, lp=settings, creds=creds)
            connection = connections[target]
            allowed = True
            # Every ancestor directory must be listable, and the target itself
            # must be openable. This rejects a document inside a directory the
            # user cannot traverse even when the file's own ACL would allow it.
            for n in range(len(parts) + (1 if item.get("directory") else 0)):
                key = (target, parts[:n])
                if key not in folders:
                    try:
                        folders[key] = permitted(connection, parts[:n], True)
                    except NTSTATUSError as error:
                        if error.args[0] not in denied:
                            raise
                        folders[key] = False
                if not folders[key]:
                    allowed = False
                    break
            if allowed and not item.get("directory"):
                allowed = permitted(connection, parts, False, item.get("digest"))
            results.append(bool(allowed))
        except NTSTATUSError as error:
            if error.args[0] not in denied:
                raise
            results.append(False)
    # A malformed request must never silently drop results: answer one deny per
    # input item so the caller's index alignment is preserved.
    while len(results) < len(items):
        results.append(False)
    return results


def _decode_sids(values, ndr_unpack, security):
    return [str(ndr_unpack(security.dom_sid, bytes(value))) for value in values]


def _object_classes(entry):
    classes = []
    for value in entry.get("objectClass", []):
        classes.append(value.decode("utf-8").lower() if isinstance(value, (bytes, bytearray)) else str(value).lower())
    return classes


def _resolve_caller_principal(creds, principal):
    if isinstance(principal, str) and principal.strip():
        return principal.strip()
    for getter in ("get_principal", "get_username"):
        fn = getattr(creds, getter, None)
        if callable(fn):
            value = fn()
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _resolve_user_identity(db, creds, principal, ldb, ndr_unpack, security):
    """Resolve (user_sid, effective_sids) on both Samba 4 and Windows Server AD DS.

    Samba 4 exposes the caller's PAC SIDs directly on RootDSE (`tokenGroups`).
    Windows Server AD DS does not expose `tokenGroups` on RootDSE, so we fall
    back to locating the caller's user object by `userPrincipalName` /
    `sAMAccountName` and querying its constructed `tokenGroups` attribute with
    `SCOPE_BASE`.
    """
    root_rows = db.search(base="", scope=ldb.SCOPE_BASE, attrs=["tokenGroups"])
    root = root_rows[0] if root_rows else {}
    root_tokens = root.get("tokenGroups") if hasattr(root, "get") else (root["tokenGroups"] if "tokenGroups" in root else None)

    if root_tokens:
        token = _decode_sids(root_tokens, ndr_unpack, security)
        user = db.search(
            base="<SID=" + token[0] + ">",
            scope=ldb.SCOPE_BASE,
            attrs=["tokenGroups", "objectClass", "objectSid"],
        )[0]
        current = set(_decode_sids(user["tokenGroups"], ndr_unpack, security))
        user_sid = str(ndr_unpack(security.dom_sid, bytes(user["objectSid"][0])))
        if user_sid != token[0] or "user" not in _object_classes(user):
            raise ValueError("Kerberos identity did not resolve to an AD user")
        effective = (set(token) & current) | {user_sid}
        return user_sid, effective

    # Windows Server AD DS fallback: look up caller by UPN or sAMAccountName,
    # then read constructed `tokenGroups` via SCOPE_BASE on the user DN.
    caller = _resolve_caller_principal(creds, principal)
    if not caller:
        raise ValueError("Cannot resolve caller principal for Windows AD DS tokenGroups fallback")
    sam = caller.split("@", 1)[0]
    filters = []
    if "@" in caller:
        filters.append("(userPrincipalName=" + ldb.binary_encode(caller) + ")")
    if sam:
        filters.append("(sAMAccountName=" + ldb.binary_encode(sam) + ")")
    if not filters:
        raise ValueError("Caller principal is empty")
    expression = "(&(objectClass=user)(|" + "".join(filters) + "))"
    matches = db.search(
        base=db.domain_dn(),
        scope=ldb.SCOPE_SUBTREE,
        expression=expression,
        attrs=["objectSid", "userPrincipalName", "sAMAccountName"],
    )
    if not matches:
        raise ValueError("Kerberos principal did not match any AD user object")
    chosen = matches[0]
    if len(matches) > 1:
        lower_caller = caller.lower()
        exact = [
            row for row in matches
            if "userPrincipalName" in row
            and (
                row["userPrincipalName"][0].decode("utf-8")
                if isinstance(row["userPrincipalName"][0], (bytes, bytearray))
                else str(row["userPrincipalName"][0])
            ).lower() == lower_caller
        ]
        if len(exact) != 1:
            raise ValueError("Kerberos principal matched multiple AD user objects")
        chosen = exact[0]
    user = db.search(
        base=str(chosen.dn),
        scope=ldb.SCOPE_BASE,
        attrs=["tokenGroups", "objectClass", "objectSid"],
    )[0]
    if "user" not in _object_classes(user):
        raise ValueError("Kerberos identity did not resolve to an AD user")
    user_sid = str(ndr_unpack(security.dom_sid, bytes(user["objectSid"][0])))
    token_values = user.get("tokenGroups") if hasattr(user, "get") else (user["tokenGroups"] if "tokenGroups" in user else [])
    effective = set(_decode_sids(token_values or [], ndr_unpack, security)) | {user_sid}
    return user_sid, effective


def group_membership(dc, wanted, principal=None):
    """Return the wanted groups the signed-in user is a transitive member of.

    Resolves the user's expanded tokenGroups SIDs (via RootDSE on Samba 4 or
    SCOPE_BASE on the user object on Windows Server AD DS), then maps the
    configured group names/SIDs against the domain. Nested membership is
    included because tokenGroups is already expanded.
    """
    import ldb
    from samba import gensec
    from samba.dcerpc import security
    from samba.ndr import ndr_unpack
    from samba.param import LoadParm
    from samba.samdb import SamDB

    settings = LoadParm()
    settings.set("client ldap sasl wrapping", "seal")
    creds = credentials()
    creds.set_gensec_features(creds.get_gensec_features() | gensec.FEATURE_SEAL)
    db = SamDB(url="ldap://" + dc, credentials=creds, lp=settings)

    user_sid, effective = _resolve_user_identity(db, creds, principal, ldb, ndr_unpack, security)
    identity = {"userSid": user_sid, "groupSids": sorted(effective - {user_sid}), "groups": []}

    clauses = []
    for name in wanted:
        attribute = "objectSid" if name.upper().startswith("S-1-") else "sAMAccountName"
        clauses.append("(" + attribute + "=" + ldb.binary_encode(name) + ")")
    if not clauses:
        return identity
    rows = db.search(
        base=db.domain_dn(), scope=ldb.SCOPE_SUBTREE,
        expression="(&(objectClass=group)(|" + "".join(clauses) + "))",
        attrs=["objectSid", "sAMAccountName"],
    )
    found_sids = set()
    found_names = set()
    for row in rows:
        if "objectSid" not in row or not row["objectSid"]:
            continue
        sid = str(ndr_unpack(security.dom_sid, bytes(row["objectSid"][0])))
        if sid in effective:
            found_sids.add(sid.lower())
            raw_sam = row.get("sAMAccountName") if hasattr(row, "get") else (row["sAMAccountName"] if "sAMAccountName" in row else None)
            if raw_sam is not None:
                if not isinstance(raw_sam, (str, bytes, bytearray)):
                    val = raw_sam[0] if len(raw_sam) > 0 else None
                else:
                    val = raw_sam
                if isinstance(val, (bytes, bytearray)):
                    val = val.decode("utf-8", errors="replace")
                if isinstance(val, str) and val:
                    found_names.add(val.lower())
    # sAMAccountName is not an identity namespace. A group can be named
    # after another group's SID without conferring that group's privileges.
    identity["groups"] = [group for group in wanted
                          if group.lower() in (found_sids if group.upper().startswith("S-1-") else found_names)]
    return identity


def main():
    try:
        request = json.load(sys.stdin)
    except (ValueError, OSError):
        print(json.dumps({"error": "invalid request"}), file=sys.stderr)
        sys.exit(2)
    action = request.get("action")
    if action == "access":
        items = request.get("items", [])
        if not isinstance(items, list):
            items = []
        print(json.dumps({"allowed": check_access(items)}))
    elif action == "groups":
        wanted = request.get("groups", [])
        if not isinstance(wanted, list):
            wanted = []
        principal = request.get("principal")
        print(json.dumps(group_membership(request["dc"], wanted, principal)))
    else:
        print(json.dumps({"error": "unknown action"}), file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
