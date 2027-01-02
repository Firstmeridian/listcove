"""Drive three isolated loopback hosts. Only counts and verdicts leave the test."""
import json
import subprocess

MODES = ("invite-text", "invite-item", "invite-selection", "invite-expired", "invite-replaced",
         "invite-denied", "invite-denied-replaced", "invite-item-refresh", "invite-denied-refresh")


def command(host, op, *, desktop=False, **fields):
    host.stdin.write(json.dumps(dict(op=op, input=fields, desktop=desktop)).encode() + b"\n")
    host.stdin.flush()
    return json.loads(host.stdout.readline())


def join(host, ticket):
    workspace = command(host, "workspace_meta")["ok"]["workspace_id"]
    return command(host, "sync_join", expected_workspace_id=workspace, invitation=ticket)


class Pairing:
    def __init__(self, stack, host, driver, directory):
        def device(name):
            return stack.enter_context(subprocess.Popen(
                [driver, directory / name], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL))

        self.a, self.b, self.c = host, device("B"), device("C")
        for peer in (self.a, self.b, self.c):
            if "ok" not in command(peer, "sync_auto", enabled=False):
                raise RuntimeError("Could not isolate pairing fixture")
        self.facts = {"issued": 0, "confirmed": 0}

    def invite(self, result):
        self.ticket = result["ok"]["invitation"]
        self.facts["pending"] = join(self.b, self.ticket).get("ok", {}).get("status") == "pending"

    def dispatch(self, request):
        op = request["op"]
        if op == "sync_status" and request.get("replace"):
            old = self.ticket
            self.invite(command(self.a, "sync_invite"))
            self.facts["oldRejected"] = "request not accepted" in join(self.c, old).get("error", "")
        result = command(self.a, op, desktop=request["desktop"], **request.get("input", {}))
        if op == "sync_invite":
            self.facts["issued"] += 1
            self.invite(result)
        if op == "sync_confirm":
            self.facts["confirmed"] += 1
            self.facts["paired"] = join(self.b, self.ticket).get("ok", {}).get("status") == "paired"
            self.facts["rejected"] = "request not accepted" in join(self.c, self.ticket).get("error", "")
        return json.dumps(result if "ok" in result else {"error": "Pairing failed"}).encode()


def verify(mode, trace):
    success = mode in ("invite-text", "invite-item", "invite-selection", "invite-item-refresh")
    expected = dict(issued=1, confirmed=1, pending=True, paired=True, rejected=True, hidden=True,
                    attempts=int(mode != "invite-expired"), trusted=True, focused=True,
                    copies=int(success), match=success, success=success, alert=mode in ("invite-denied", "invite-denied-refresh"))
    if mode.endswith("-refresh"):
        expected["sameInvitation"] = True
    if mode.endswith("-replaced"):
        expected["oldRejected"] = True
    if trace["errors"] or trace["submits"] or any(trace.get(k) != v for k, v in expected.items()):
        raise RuntimeError(f"Unexpected invitation result at {mode}")
