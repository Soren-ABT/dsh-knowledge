#!/usr/bin/env python3
"""Kerberos/LDAP/SMB access checks for the knowledge reader.

Reads one JSON request on stdin and prints one JSON response:

  {"action": "groups", "dc": "dc01.corp.example",
   "groups": ["KB-Readers", ...]}
  {"action": "access", "items": [{"server", "share", "parts",
                                  "directory", "digest"}]}

The signing-in user's Kerberos ticket is taken from KRB5CCNAME. Requires the
Samba Python bindings (Debian/Ubuntu: python3-samba) and a working krb5.conf.
Access checks use SMB3 with signing and encryption required; file probes also
verify the SHA-256 of the bytes actually read, so a re-imported/changed file
never inherits an older document's permission decision.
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


def group_membership(dc, wanted):
    """Return the wanted groups the signed-in user is a transitive member of.

    Uses the user's PAC token groups from their own Kerberos ticket, then
    resolves the configured group names/SIDs against the domain. Nested
    membership is included because tokenGroups is already expanded.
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

    root = db.search(base="", scope=ldb.SCOPE_BASE, attrs=["tokenGroups"])[0]
    token = [str(ndr_unpack(security.dom_sid, value)) for value in root["tokenGroups"]]
    user = db.search(base="<SID=" + token[0] + ">", scope=ldb.SCOPE_BASE,
                     attrs=["tokenGroups", "objectClass"])[0]
    current = {str(ndr_unpack(security.dom_sid, value)) for value in user["tokenGroups"]}
    effective = set(token) & current

    clauses = []
    for name in wanted:
        attribute = "objectSid" if name.upper().startswith("S-1-") else "sAMAccountName"
        clauses.append("(" + attribute + "=" + ldb.binary_encode(name) + ")")
    if not clauses:
        return []
    rows = db.search(
        base=db.domain_dn(), scope=ldb.SCOPE_SUBTREE,
        expression="(&(objectClass=group)(|" + "".join(clauses) + "))",
        attrs=["objectSid", "sAMAccountName"],
    )
    found = set()
    for row in rows:
        sid = str(ndr_unpack(security.dom_sid, bytes(row["objectSid"][0])))
        if sid in effective:
            found.add(sid.lower())
            found.add(str(row["sAMAccountName"]).lower())
    return [group for group in wanted if group.lower() in found]


def member_group_names(dc):
    """Return every domain group the signed-in user belongs to."""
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
    root = db.search(base="", scope=ldb.SCOPE_BASE, attrs=["tokenGroups"])[0]
    token = [str(ndr_unpack(security.dom_sid, value)) for value in root["tokenGroups"]]
    user = db.search(base="<SID=" + token[0] + ">", scope=ldb.SCOPE_BASE,
                     attrs=["tokenGroups", "objectClass"])[0]
    current = {str(ndr_unpack(security.dom_sid, value)) for value in user["tokenGroups"]}
    effective = set(token) & current
    # Resolve each effective SID directly. A subtree scan of every group is
    # slow on large directories and can hit the login timeout.
    names = []
    for sid in sorted(effective):
        if sid == token[0]:
            continue
        try:
            row = db.search(base="<SID=" + sid + ">", scope=ldb.SCOPE_BASE,
                            attrs=["objectSid", "sAMAccountName"])
        except ldb.LdbError:
            continue
        if len(row) == 0:
            continue
        name = row[0].get("sAMAccountName")
        if name is not None:
            names.append(str(name[0]))
    return names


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
    elif action == "member-groups":
        print(json.dumps({"groups": member_group_names(request["dc"])}))
    elif action == "groups":
        wanted = request.get("groups", [])
        if not isinstance(wanted, list):
            wanted = []
        print(json.dumps({"groups": group_membership(request["dc"], wanted)}))
    else:
        print(json.dumps({"error": "unknown action"}), file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
