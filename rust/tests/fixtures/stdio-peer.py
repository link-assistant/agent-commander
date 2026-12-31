#!/usr/bin/env python3
"""Single-turn protocol peer shared by the Rust and JavaScript tests."""
import json
import sys
from pathlib import Path


def receive():
    line = sys.stdin.buffer.readline()
    with open("requests", "ab") as out:
        out.write(line)
    return json.loads(line)


def send(**event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


scenario = Path("scenario").read_text()
Path("argv").write_text(json.dumps(sys.argv[1:]))
first = receive()
if scenario == "eof":
    sys.exit(0)
if scenario == "malformed":
    print("invalid JSON", flush=True)
    assert sys.stdin.buffer.read() == b""
    sys.exit(0)
if scenario == "reject":
    send(type="response", id=first["id"], command="prompt", success=False, error="rejected")
    assert sys.stdin.buffer.read() == b""
    sys.exit(0)
if scenario in ("stall", "cancel"):
    sys.stdin.buffer.read()
    sys.exit(0)

if sys.argv[1] == "app-server":
    assert first["method"] == "initialize"
    send(id=first["id"], result={"userAgent": "test"})
    assert receive()["method"] == "initialized"
    start = receive()
    assert start["method"] in ["thread/start", "thread/resume"]
    send(id=start["id"], result={
        "thread": {"id": "thread"},
        "sandbox": {"type": "workspaceWrite" if scenario == "unsafe" else "readOnly"},
        "approvalPolicy": "never",
    })
    if scenario != "unsafe":
        turn = receive()
        assert turn["method"] == "turn/start"
        assert turn["params"]["threadId"] == "thread"
        send(method="turn/completed", params={
            "threadId": "subagent", "turn": {"id": "other", "status": "failed"},
        })
        for thread_id, turn_id in [("subagent", "turn"), ("thread", "old")]:
            send(method="item/completed", params={
                "threadId": thread_id, "turnId": turn_id,
                "item": {"type": "reasoning", "summary": ["other"]},
            })
        send(method="item/reasoning/summaryTextDelta", params={
            "threadId": "thread", "turnId": "turn", "itemId": "r", "delta": "Check",
        })
        send(method="item/completed", params={
            "threadId": "thread", "turnId": "turn",
            "item": {"type": "reasoning", "id": "r", "summary": ["Check."], "content": ["Ready."]},
        })
        send(method="item/reasoning/summaryTextDelta", params={
            "threadId": "thread", "turnId": "turn", "itemId": "s", "summaryIndex": 0, "delta": "Su",
        })
        send(method="item/reasoning/textDelta", params={
            "threadId": "thread", "turnId": "turn", "itemId": "s", "contentIndex": 0, "delta": "Detail.",
        })
        send(method="item/completed", params={
            "threadId": "thread", "turnId": "turn",
            "item": {"type": "reasoning", "id": "s", "summary": ["Summary."], "content": []},
        })
        send(id=1, method="item/commandExecution/requestApproval", params={})
        assert receive() == {"id": 1, "result": {"decision": "decline"}}
        send(method="item/completed", params={
            "threadId": "thread", "turnId": "turn",
            "item": {"id": "shell", "type": "commandExecution", "command": "echo ok",
                     "aggregatedOutput": "ok", "exitCode": 0, "status": "completed"},
        })
        send(method="item/completed", params={
            "threadId": "thread", "turnId": "turn",
            "item": {"type": "agentMessage", "text": '{"ok":true}'},
        })
        send(method="turn/completed", params={
            "threadId": "thread", "turn": {"id": "turn", "status": "completed"},
        })
        send(id=turn["id"], result={"turn": {"id": "turn"}})
else:
    assert sys.argv[1:3] == ["--mode", "rpc"]
    assert first["type"] == "prompt"
    send(type="response", command="prompt", id=first["id"], success=True,
         data={"disposition": "started"})
    send(type="agent_start")
    send(type="agent_end", willRetry=True)
    send(type="auto_retry_start")
    send(type="message_update", text="first\u2028second")
    for delta in ["Check", "."]:
        send(type="message_update", assistantMessageEvent={"type": "thinking_delta", "delta": delta})
    send(type="tool_execution_start", toolCallId="call", toolName="test", args={})
    send(type="tool_execution_end", toolCallId="call", result="ok", isError=False)
    send(type="message_end", message={
        "role": "assistant", "content": [{"type": "text", "text": "answer"}],
    })
    send(type="agent_end", messages=[{"role": "assistant", "stopReason": "stop"}])
    send(type="extension_ui_request", method="confirm", id="confirm")
    assert receive() == {"type": "extension_ui_response", "id": "confirm", "cancelled": True}
    send(type="agent_settled", aborted=scenario == "aborted")

assert sys.stdin.buffer.read() == b""
