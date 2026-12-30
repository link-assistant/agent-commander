"""Read one offline session into the JSON export shape used by both adapters."""
import contextlib
import json
from pathlib import Path
import sqlite3
import sys


def select(ids, requested):
    if requested:
        if requested not in ids:
            raise ValueError("Unknown session ID")
        return requested
    if len(ids) != 1:
        raise ValueError("Select one session with --session ID")
    return next(iter(ids))


def sqlite_session(path, requested):
    if Path(str(path) + "-wal").exists() or Path(str(path) + "-journal").exists():
        raise ValueError("Use a consistent SQLite backup without a pending WAL or journal")
    uri = path.as_uri() + "?mode=ro&immutable=1"
    with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.row_factory = sqlite3.Row
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        sessions = {}
        for schema in [("session_v2", "session_message", "session_part"),
                       ("session", "message", "part")]:
            session, message, part = schema
            if {session, message} <= tables:
                for row in db.execute(f"SELECT id FROM {session}"):
                    sessions.setdefault(row["id"], schema)
        sid = select(sessions, requested)
        session, message, part = sessions[sid]
        info = dict(db.execute(f"SELECT * FROM {session} WHERE id=?", (sid,)).fetchone())
        order, by = ("seq", "ordinal") if session == "session_v2" else ("rowid", "rowid")
        messages = []
        for row in db.execute(f"SELECT * FROM {message} WHERE session_id=? ORDER BY {order}", (sid,)):
            msg = dict(json.loads(row["data"]), id=row["id"], sessionID=sid)
            if "type" in row.keys():
                msg["type"] = row["type"]
            raw, parts = [], []
            if part in tables:
                for item in db.execute(f"SELECT * FROM {part} WHERE message_id=? ORDER BY {by}", (row["id"],)):
                    block = json.loads(item["data"])
                    for key in ("id", "type", "call_id"):
                        if key in item.keys() and item[key] is not None:
                            block[key] = item[key]
                    parts.append(block)
                    raw.append(dict(item))
            entry = dict(info=msg, database=dict(message=dict(row), parts=raw))
            if parts:
                entry["parts"] = parts
            messages.append(entry)
        return dict(info=info, messages=messages)


def reference(token):
    if token.startswith("~1{") and token.endswith("}"):
        return bytes.fromhex(token[3:-1]).decode()
    if token[:1] in ('"', "'", chr(96)):
        size = len(token) - len(token.lstrip(token[0]))
        if not token.endswith(token[:size]):
            raise ValueError("Invalid Agent reference")
        return token[size:-size]
    return token


def duplets(text):
    # Agent's formatDuplets encodes spaces only in scalar targets and property names.
    links = {}
    for line in text.split("\n"):
        if not line:
            continue
        key, pair = line.split(": ", 1)
        if key in links:
            raise ValueError("Duplicate Agent link")
        a, b = pair.split(" ", 1) if pair.startswith("agent.value.") else pair.rsplit(" ", 1)
        links[key] = (reference(a), reference(b))

    def read(key):
        # Each payload is a tree. Consuming each link once also rejects cycles.
        kind, target = links.pop(key)
        if kind not in ("agent.value.array", "agent.value.object"):
            return json.loads(target)
        result = [] if kind.endswith("array") else {}
        while target != "agent.end":
            entry, target = links.pop(target)
            if isinstance(result, list):
                result.append(read(entry))
            else:
                name, child = links.pop(entry)
                result[json.loads(name)] = read(child)
        return result

    rid, = [value for kind, value in links.values() if kind == "agent.session-record.v1"]
    kind, owner = links[rid]
    field = {"agent.session": "projectID", "agent.message": "sessionID", "agent.part": "messageID"}[kind]
    value = read(rid + ".fields")
    value.update(id=rid, **{field: owner})
    for key in ("parentID", "sessionID"):
        if rid + "." + key in links:
            value[key] = links[rid + "." + key][1]
    if rid + ".sessionRefs" in links:
        count = int(links[rid + ".sessionRefs"][1])
        if not 0 <= count <= len(links):
            raise ValueError("Invalid session reference count")
        value["sessionRefs"] = [links[f"{rid}.sessionRef.{i}"][1] for i in range(count)]
    return links[rid + ".order"][1], value


def directory_session(path, requested):
    def records(kind, owner=None):
        items = []
        folder = path / kind
        if folder.is_symlink() or not folder.is_dir():
            return []
        for group in folder.iterdir():
            if group.is_symlink() or not group.is_dir() or owner is not None and group.name != owner:
                continue
            for file in sorted(group.iterdir()):
                if file.is_symlink() or file.suffix not in (".lino", ".json"):
                    continue
                text = file.read_text(encoding="utf-8")
                order, item = duplets(text) if file.suffix == ".lino" else (file.stem, json.loads(text))
                if item["id"] != file.stem:
                    raise ValueError("Agent record identity mismatch")
                items.append((order, item))
        return [v for _, v in sorted(items, key=lambda pair: pair[0])]

    sessions = {s["id"]: s for s in records("session")}
    sid = select(sessions, requested)
    messages = [dict(info=msg, parts=records("part", msg["id"])) for msg in records("message", sid)]
    return dict(info=sessions[sid], messages=messages)


if __name__ == "__main__":
    path = Path(sys.argv[1]).resolve(strict=True)
    reader = directory_session if path.is_dir() else sqlite_session
    print(json.dumps(reader(path, sys.argv[2]), allow_nan=False))
