"""Local preview server — development only, never deployed.

Cloudflare Pages Functions need `wrangler`, which needs Node. This stands in
for both functions using nothing but the Python standard library, so the app
can be run end to end on a machine with no JavaScript runtime installed.

    python scripts/devserve.py            # serves public/ on 8787
    python scripts/devserve.py public 8080

It also sends the same Content-Security-Policy as public/_headers, so a policy
mistake shows up here rather than after deploying.

Not a substitute for `npx wrangler pages dev public` where Node is available:
that runs the real functions/ code. This only imitates their responses.
"""
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.join(os.path.dirname(HERE), "public")

ROOT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_ROOT
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8787

# Keep in step with public/_headers.
CSP = (
    "default-src 'none'; script-src 'self' https://unpkg.com; "
    "style-src 'self' https://unpkg.com; img-src 'self' data: https://tile.openstreetmap.org; "
    "connect-src 'self' https://photon.komoot.io https://nominatim.openstreetmap.org; font-src 'self'; "
    "form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
)

STATUS_BY_ICON = {
    "panui": "available",
    "meat": "few",
    "male": "full",
    "sagur": "closed",
    "pail": "open",
}


# Matches LOT_TIMEOUT_MS in functions/api/status.js. Upstream usually answers
# in 100-500ms; the occasional request hangs far longer and used to hold up
# every other lot in the same batch.
LOT_TIMEOUT = 6


def get(url, timeout=LOT_TIMEOUT):
    req = urllib.request.Request(url, headers={
        "accept-language": "he",
        "user-agent": "panui-tlv/1.0 (local development)",
    })
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read().decode("utf-8", "replace")


def lot_status(lot_id):
    """One lot, never raising — mirrors what the real function returns."""
    try:
        return parse_status(
            get("https://www.ahuzot.co.il/Parking/ParkingDetails/?ID=%d" % lot_id))
    except Exception as err:
        # Could not read the page. Says nothing about whether the lot reports,
        # so the client must not count this as "this lot has no sensor".
        return {"status": "unknown", "at": None, "reason": "unreachable", "err": str(err)}


def parse_status(html):
    """Mirrors parseStatus in functions/api/status.js, `reason` included."""
    i = html.find("lblAhuzotIDStat")
    if i < 0:
        return {"status": "unknown", "at": None, "reason": "no-icon"}
    block = html[i:i + 900]
    icon = re.search(r"ParkingIcons/([A-Za-z0-9_]+)\.png", block)
    at = re.search(r'dir="ltr">\s*([^<]+?)\s*<', block)
    status = STATUS_BY_ICON.get(icon.group(1) if icon else "", "unknown")
    out = {"status": status, "at": at.group(1) if at else None}
    if status == "unknown":
        out["reason"] = "no-icon"
    return out


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.command, self.path))

    def end_headers(self):
        self.send_header("content-security-policy", CSP)
        super().end_headers()

    def send_json(self, body, code=200):
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(raw)))
        self.send_header("access-control-allow-origin", "*")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)

        # Stands in for functions/api/status.js
        if parsed.path == "/api/status":
            ids = [int(v) for v in (query.get("ids", [""])[0]).split(",") if v.strip().isdigit()][:20]
            if not ids:
                return self.send_json({"lots": {}})
            # In parallel, like the real function's Promise.all. Upstream can
            # take 15s for one lot, so doing these in sequence made a poll
            # outlast the poll interval and misrepresented production badly.
            with ThreadPoolExecutor(max_workers=min(8, len(ids))) as pool:
                results = list(pool.map(lot_status, ids))
            return self.send_json({"lots": dict(zip((str(i) for i in ids), results))})

        # Stands in for functions/api/geocode.js
        if parsed.path == "/api/geocode":
            q = (query.get("q", [""])[0]).strip()[:120]
            if len(q) < 2:
                return self.send_json({"error": "pass ?q="}, 400)
            url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode({
                "q": q, "format": "jsonv2", "limit": "5", "accept-language": "he",
                "countrycodes": "il", "viewbox": "34.70,32.17,34.88,32.00", "bounded": "1",
            })
            try:
                rows = json.loads(get(url))
            except Exception as err:
                print("geocode failed:", err, file=sys.stderr)
                return self.send_json({"results": []}, 502)
            return self.send_json({"results": [
                {"lat": float(r["lat"]), "lon": float(r["lon"]), "display_name": r["display_name"]}
                for r in rows
            ]})

        # Stands in for functions/api/suggest.js. No caching here on purpose:
        # the edge cache is the whole point of that function in production,
        # and pretending to have one locally would hide how often we actually
        # reach Photon.
        if parsed.path == "/api/suggest":
            q = " ".join((query.get("q", [""])[0]).split())[:120]
            if len(q) < 2:
                return self.send_json({"features": []}, 400)
            url = "https://photon.komoot.io/api/?" + urllib.parse.urlencode({
                "q": q, "lang": "default", "limit": "12",
                "bbox": "34.70,32.00,34.88,32.17", "lat": "32.0775", "lon": "34.7820",
            })
            try:
                return self.send_json(json.loads(get(url)))
            except Exception as err:
                print("suggest failed:", err, file=sys.stderr)
                return self.send_json({"features": []}, 502)

        return super().do_GET()


if __name__ == "__main__":
    print("serving %s on http://127.0.0.1:%d" % (ROOT, PORT), file=sys.stderr)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
