"""Run a question in a new, watchable DSH chat through an authenticated session client.

The caller supplies the existing session RPC client and any profile-specific
reader refresh or research confirmation. No inference or headless fallback.
"""

import re
from time import sleep
from uuid import uuid4


def listed(rpc, session_id, title):
    """Check the projected sidebar title, ignoring the contents of other chats."""
    items = rpc("list", {})["items"]
    row = next((item for item in items if item["sessionId"] == session_id), None)
    if row is None:
        return False
    return row.get("projections", {}).get("values", {}).get("title") == title


def visible_session(rpc, workspace, case, topic, mode, *, attempts=8):
    if mode not in ("Chat", "Deep") or not re.fullmatch(r"[A-Za-z0-9_-]{1,24}", case):
        raise ValueError("Expected a case ID and Chat or Deep mode")
    if not topic.strip() or len(topic) > 65 or not topic.isprintable():
        raise ValueError("Use a short, single-line topic without the answer")
    title = f"KB {case} · {mode} · {topic}"
    session_id = rpc("create", {"cwd": workspace})["sessionId"]
    rpc("rename", {"sessionId": session_id, "title": title})
    # The title projection can trail the rename on a busy server. Never retry
    # the create or prompt, which could duplicate a turn or a research credit.
    for attempt in range(attempts):
        if attempt:
            sleep(0.25)
        if listed(rpc, session_id, title):
            print(f"Listed in Harness: {title} ({session_id})", flush=True)
            return session_id
    raise RuntimeError(f"Chat {session_id} did not appear in Harness. No question submitted.")


def submit(rpc, session_id, prompt, time_zone):
    request_id = str(uuid4())
    response = rpc("prompt", {
        "sessionId": session_id,
        "requestId": request_id,
        "mode": "queue",
        "content": [{"type": "text", "text": prompt}],
        "clientTimeZone": time_zone,
    })
    if not response.get("accepted"):
        raise RuntimeError(f"Harness did not accept {request_id} for {session_id}")
    return request_id
