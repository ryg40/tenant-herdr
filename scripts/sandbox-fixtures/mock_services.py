#!/usr/bin/env python3
"""The mock services of a sandbox fixture (`scripts/sandbox`): made-up data, loopback only.

    python3 -I mock_services.py serve ROOT [--layouts SRC --into DEST]
    python3 -I mock_services.py artifacts ROOT ARGS...

`serve` binds two listeners on 127.0.0.1, each on a port that the system picks (port 0):

  rail       an A2UI v1.0 WebSocket at /a2ui for `owner-rail`: made-up owner tasks
  artifacts  HTTP for the `artifacts` panel: /api/state, /artifacts and made-up pages /v/<slug>

Then each SRC/layout-<look>.json becomes DEST/fixture-<look>.json, with @RAIL_PORT@ and
@ARTIFACTS_PORT@ replaced by the ports. A layout is refused, and `serve` ends
with exit 1, when a block of a mod that opens a network address (NETWORKED) lacks the exact
address of its mock service, or when it names an address on any other port or host. Last, ROOT/ports.json gets the ports and
the pid: the sign that every listener is open. Each connection, message and request is one JSON
line in ROOT/mock.log. SIGTERM ends it.

`artifacts` is the `artifacts` program of the fixture (the sandbox links a stub to it): `--json
status` and `--here list` (also with `--json` before it) answer from ROOT/ports.json, `start` and `off` do nothing. It never
starts, stops or reads a real artifacts server.

Python standard library only.
"""
import argparse, base64, hashlib, json, os, re, signal, struct, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
LOOPBACK = ("127.0.0.1", "localhost", "[::1]")
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
BASIC = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"
FRAME_LIMIT = 64 * 1024
PLACEHOLDERS = {"@RAIL_PORT@": "rail", "@ARTIFACTS_PORT@": "artifacts"}
ADDRESS = re.compile(r"(?i)\b(?:wss?|https?)://(\[[^\]]*\]|[^/:\s\"]+)(?::(\d+))?")
# Made-up pages of the artifacts stand-in: slug (32 characters), title, expiry.
PAGES = [
    ("fixturepage000000000000000000001", "Fixture: plan of the week", "never"),
    ("fixturepage000000000000000000002", "Fixture: review notes", "2026-12-31T00:00:00Z"),
    ("fixturepage000000000000000000003", "Fixture: a mockup with a long title that wraps in a narrow panel", "never"),
]
STATE_TOKEN = "fixture-1"
# The mods of mods-local that open a network address from the props of their block, and the mock
# service each must name: owner-rail (props.address; its default is a live port of this computer).
# artifacts and walkr take no address: their programs (the `artifacts` stub, walkr_read.py in
# the scratch HOME) give it.
NETWORKED = {"owner-rail": "rail"}

log_lock = threading.Lock()
log_path = None


def log(service, event, **fields):
    line = json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%S"), "service": service, "event": event, **fields}, ensure_ascii=False)
    with log_lock:
        with open(log_path, "a", encoding="utf-8") as out:
            out.write(line + "\n")


def message(kind, surface, **body):
    return {"version": "1.0", kind: {"surfaceId": surface, **body}}


def text(id, value, variant=None):
    node = {"id": id, "component": "Text", "text": value}
    if variant:
        node["variant"] = variant
    return node


def button(id, label, name, context=None, variant=None, extensions=None):
    node = {"id": id, "component": "Button", "child": f"{id}_label", "action": {"event": {"name": name, "context": context or {}}}}
    if variant:
        node["variant"] = variant
    if extensions:
        node["@metadata"] = {"extensions": extensions}
    return [node, text(f"{id}_label", label)]


def rail_stream():
    """Made-up owner tasks in the two-column form of owner-rail. The surface ID has no terminal
    part, so the task shows in every space."""
    tasks = [("A", "Pick the look of the fixture layout for the next screenshot."),
             ("B", "Approve a made-up restart of a made-up service, or wait."),
             ("C", "Read the notes of a made-up review and answer one question.")]
    rows, parts = [], []
    for label, line in tasks:
        rows.append(f"row_{label}")
        parts.append({"id": f"row_{label}", "component": "Row", "children": [f"toggle_{label}", f"focus_{label}", f"chip_{label}"],
                      **({"@metadata": {"extensions": {"owner_rail_focused": True}}} if label == "A" else {})})
        parts += button(f"toggle_{label}", "[ ]", "toggle", {"targetLabel": label}, None, {"owner_rail_role": "check", "owner_rail_checked": False})
        parts += button(f"focus_{label}", f"[{label}] {line}", "focus", {"targetLabel": label}, "borderless", {"owner_rail_role": "row-text"})
        parts.append(text(f"chip_{label}", "", "caption"))
    return [message("createSurface", "owner-tasks", catalogId=BASIC, components=[
        {"id": "root", "component": "Column", "@metadata": {"extensions": {"owner_rail_layout": "two-column"}}, "children": ["header", "status_line", "body"]},
        {"id": "header", "component": "Row", "justify": "spaceBetween", "align": "center", "children": ["header_left", "header_right"]},
        {"id": "header_left", "component": "Row", "align": "center", "children": ["hdr_title", "hdr_coord"]},
        text("hdr_title", "Owner tasks", "h5"),
        text("hdr_coord", "fixture coordinator", "caption"),
        {"id": "header_right", "component": "Row", "align": "center", "children": ["hdr_progress", "btn_close"]},
        text("hdr_progress", "0 of 3 answered", "caption"),
        *button("btn_close", "Close", "close"),
        {"id": "status_line", "component": "Text", "variant": "caption", "text": {"@path": "/status"}},
        {"id": "body", "component": "Row", "children": ["left", "right"]},
        {"id": "left", "component": "Column", "children": ["focused_text", "answers", "focused_other"]},
        text("focused_text", f"[A] {tasks[0][1]}"),
        {"id": "answers", "component": "Row", "children": ["answer_pill", "answer_hairline"]},
        *button("answer_pill", "Pill", "choose", {"targetLabel": "A", "optionId": "pill"}, "primary"),
        *button("answer_hairline", "Hairline", "choose", {"targetLabel": "A", "optionId": "hairline"}),
        {"id": "focused_other", "component": "TextField", "label": "Other answer", "placeholder": "Other answer", "value": {"@path": "/other"}},
        {"id": "right", "component": "Column", "children": rows},
        *parts,
    ], dataModel={"status": "", "other": ""})]


def answer(surfaces, action):
    """The reply to a valid action: a deleteSurface for `close`, else a status line."""
    surface, name = action["surfaceId"], action["name"]
    if name == "close":
        return [message("deleteSurface", surface)]
    note = f"The fixture got {name} from {action['sourceComponentId']}."
    path = "/status" if surface == "owner-tasks" else "/result"
    return [message("updateDataModel", surface, path=path, value=note)]


class Socket:
    """One WebSocket client: text frames out, masked whole frames in (no fragments)."""

    def __init__(self, conn, rfile):
        self.conn, self.rfile, self.lock, self.open = conn, rfile, threading.Lock(), True

    def frame(self, opcode, payload):
        size = len(payload)
        head = bytes([0x80 | opcode]) + (bytes([size]) if size < 126 else bytes([126]) + struct.pack("!H", size) if size < 65536 else bytes([127]) + struct.pack("!Q", size))
        with self.lock:
            if self.open:
                self.conn.sendall(head + payload)

    def send(self, msg):
        self.frame(0x1, json.dumps(msg, separators=(",", ":"), ensure_ascii=False).encode())

    def exact(self, size):
        # The request's buffered reader: it may already hold the bytes after the handshake.
        data = self.rfile.read(size)
        if len(data) != size:
            raise ConnectionError("the client closed the socket")
        return data

    def read(self):
        first, second = self.exact(2)
        opcode, size = first & 0x0F, second & 0x7F
        if size == 126:
            size = struct.unpack("!H", self.exact(2))[0]
        elif size == 127:
            size = struct.unpack("!Q", self.exact(8))[0]
        if not first & 0x80 or not second & 0x80 or size > FRAME_LIMIT:
            raise ConnectionError("a fragmented, unmasked or too large frame")
        mask = self.exact(4)
        return opcode, bytes(b ^ mask[i % 4] for i, b in enumerate(self.exact(size)))


def loopback_request(handler, port):
    """Refuses a request whose Host is not this listener on a loopback name, or whose Origin is
    not on loopback: a web page in a browser must not reach the fixture."""
    host = handler.headers.get("Host", "")
    origin = handler.headers.get("Origin")
    ok = host in {f"{name}:{port}" for name in LOOPBACK}
    if origin is not None:
        ok = ok and re.fullmatch(r"https?://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?", origin) is not None
    if not ok:
        log(handler.service, "refused", path=handler.path[:200], host=host[:200], origin=(origin or "")[:200])
        handler.send_error(403, "the fixture answers loopback requests only")
    return ok


class Handler(BaseHTTPRequestHandler):
    service = "?"
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def port(self):
        return self.server.server_address[1]


class WebSocketHandler(Handler):
    stream = staticmethod(lambda: [])

    def do_GET(self):
        if not loopback_request(self, self.port()):
            return
        key = self.headers.get("Sec-WebSocket-Key", "")
        if self.path != "/a2ui" or self.headers.get("Upgrade", "").lower() != "websocket" or self.headers.get("Sec-WebSocket-Version") != "13" or len(key) != 24:
            log(self.service, "refused", path=self.path[:200])
            self.send_error(400, "a WebSocket upgrade of /a2ui only")
            return
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        ws, surfaces = Socket(self.connection, self.rfile), set()
        log(self.service, "connect")
        try:
            for msg in self.stream():
                surfaces.add(msg.get("createSurface", {}).get("surfaceId"))
                ws.send(msg)
            log(self.service, "sent", surfaces=sorted(s for s in surfaces if s))
            while True:
                opcode, payload = ws.read()
                if opcode == 0x8:
                    ws.frame(0x8, payload[:2])
                    break
                if opcode == 0x9:
                    ws.frame(0xA, payload)
                elif opcode == 0x1:
                    self.action(ws, surfaces, payload.decode("utf-8", "replace"))
        except (ConnectionError, OSError, ValueError) as error:
            log(self.service, "closed", why=str(error)[:200])
        finally:
            ws.open = False
        log(self.service, "gone")

    def action(self, ws, surfaces, raw):
        try:
            msg = json.loads(raw)
        except (ValueError, RecursionError):
            msg = None
        act = msg.get("action") if isinstance(msg, dict) else None
        valid = isinstance(act, dict) and msg.get("version") == "1.0" and isinstance(act.get("context"), dict) \
            and all(isinstance(act.get(k), str) for k in ("name", "surfaceId", "sourceComponentId", "timestamp")) \
            and act["surfaceId"] in surfaces
        if not valid:
            log(self.service, "refused-message", text=raw[:200])
            return
        log(self.service, "action", name=act["name"], surface=act["surfaceId"], source=act["sourceComponentId"])
        for reply in answer(surfaces, act):
            if "deleteSurface" in reply:
                surfaces.discard(act["surfaceId"])
            ws.send(reply)


class RailHandler(WebSocketHandler):
    service = "rail"
    stream = staticmethod(rail_stream)


class ArtifactsHandler(Handler):
    service = "artifacts"

    def reply(self, status, kind, body):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not loopback_request(self, self.port()):
            return
        log(self.service, "GET", path=self.path[:200])
        slugs = {slug: title for slug, title, _ in PAGES}
        if self.path == "/api/state":
            self.reply(200, "application/json", json.dumps({"state": STATE_TOKEN, "count": len(PAGES)}))
        elif self.path == "/artifacts":
            items = "".join(f'<li><a href="/v/{s}">{t}</a></li>' for s, t, _ in PAGES)
            self.reply(200, "text/html; charset=utf-8", f"<h1>Fixture artifacts</h1><ul>{items}</ul>")
        elif self.path.startswith("/v/") and self.path[3:] in slugs:
            self.reply(200, "text/html; charset=utf-8", f"<h1>{slugs[self.path[3:]]}</h1><p>A made-up page.</p>")
        else:
            self.reply(404, "text/plain", "not a page of the fixture")


def check_blocks(name, node, ports):
    """Raises ValueError for a block of a NETWORKED mod, anywhere in the decoded layout, whose
    props lack the exact address of its mock service, or name a source."""
    if isinstance(node, dict):
        mod = node.get("mod")
        if isinstance(mod, str) and mod in NETWORKED:
            props = node.get("props")
            want = f"ws://{HOST}:{ports[NETWORKED[mod]]}/a2ui"
            if not isinstance(props, dict) or props.get("address") != want:
                raise ValueError(f"{name}: a block of {mod} has not the address {want} of the mock services")
            if "source" in props:
                raise ValueError(f"{name}: a block of {mod} names a source: only the mock address is taken")
        for value in node.values():
            check_blocks(name, value, ports)
    elif isinstance(node, list):
        for value in node:
            check_blocks(name, value, ports)


def render_layouts(src, dest, ports):
    """Writes DEST/fixture-<look>.json from SRC/layout-<look>.json. Raises ValueError for a
    networked block without its mock address, or an address that is not a mock port on
    loopback, and writes nothing then."""
    rendered = {}
    for path in sorted(Path(src).glob("layout-*.json")):
        body = path.read_text(encoding="utf-8")
        for mark, key in PLACEHOLDERS.items():
            body = body.replace(mark, str(ports[key]))
        check_blocks(path.name, json.loads(body), ports)
        for match in ADDRESS.finditer(body):
            host, port = match.group(1), match.group(2)
            if host not in LOOPBACK or port is None or int(port) not in ports.values():
                raise ValueError(f"{path.name}: {match.group(0)} is not an address of the mock services")
        left = re.findall(r"@[A-Z_]+@", body)
        if left:
            raise ValueError(f"{path.name}: the placeholder {left[0]} is not known")
        rendered[dest / ("fixture-" + path.name[len("layout-"):])] = body
    dest.mkdir(parents=True, exist_ok=True)
    for target, body in rendered.items():
        part = target.with_suffix(".part")
        part.write_text(body, encoding="utf-8")
        os.replace(part, target)
    return sorted(p.name for p in rendered)


def serve(root, src, dest):
    global log_path
    log_path = root / "mock.log"
    servers = {"rail": ThreadingHTTPServer((HOST, 0), RailHandler),
               "artifacts": ThreadingHTTPServer((HOST, 0), ArtifactsHandler)}
    for server in servers.values():
        server.daemon_threads = True
    ports = {name: server.server_address[1] for name, server in servers.items()}
    if src is not None:
        try:
            names = render_layouts(Path(src), Path(dest), ports)
        except (OSError, ValueError) as error:
            print(f"mock_services: {error}", file=sys.stderr)
            return 1
        log("layouts", "written", files=names, ports=ports)
    for server in servers.values():
        threading.Thread(target=server.serve_forever, daemon=True).start()
    part = root / "ports.json.part"
    part.write_text(json.dumps({**ports, "host": HOST, "pid": os.getpid()}), encoding="utf-8")
    os.replace(part, root / "ports.json")
    log("mock", "listening", **ports)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    while not stop.wait(1):
        pass
    log("mock", "stopped")
    return 0


def artifacts_cli(root, args):
    """The `artifacts` program of the fixture."""
    global log_path
    log_path = root / "mock.log"
    log("artifacts-cli", "run", args=args[:8])
    try:
        ports = json.loads((root / "ports.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        print("artifacts: the mock services of the sandbox fixture do not run", file=sys.stderr)
        return 1
    origin = f"http://{HOST}:{ports['artifacts']}"
    if args == ["--json", "status"]:
        print(json.dumps({"state": "running", "url": f"{origin}/artifacts", "schema": 2, "pid": ports["pid"],
                          "port": ports["artifacts"], "host": HOST, "pages": {"artifacts": f"{origin}/artifacts"}}))
        return 0
    if args in (["--here", "list"], ["--json", "--here", "list"]):  # the panel asks for the JSON form; this stub answers the text form, as an older CLI does
        for slug, title, expires in PAGES:
            print(f"{slug}\t{title}\t{expires}")
        return 0
    if args in (["start"], ["off"]):
        print(f"artifacts: the sandbox fixture has no real server; '{args[0]}' does nothing")
        return 0
    print(f"artifacts: the sandbox fixture does not know: {' '.join(args)[:200]}", file=sys.stderr)
    return 2


def main():
    # The artifacts program takes its own arguments (`--json status`): no parser for them.
    if len(sys.argv) >= 3 and sys.argv[1] == "artifacts":
        return artifacts_cli(Path(sys.argv[2]), sys.argv[3:])
    parser = argparse.ArgumentParser(description="The mock services of a sandbox fixture.")
    sub = parser.add_subparsers(dest="command", required=True)
    s = sub.add_parser("serve")
    s.add_argument("root", type=Path)
    s.add_argument("--layouts", help="the folder of layout-<look>.json")
    s.add_argument("--into", help="the layouts folder of the sandbox home")
    sub.add_parser("artifacts", help="ROOT ARGS...: the artifacts program of the fixture")
    args = parser.parse_args()
    if args.command == "serve":
        if (args.layouts is None) != (args.into is None):
            parser.error("--layouts and --into go together")
        return serve(args.root, args.layouts, args.into)
    parser.error("artifacts needs ROOT")


if __name__ == "__main__":
    sys.exit(main())
