#!/usr/bin/env python3
"""
Lease ERP - live floor plan POC (backend)

  * premises + leases live in SQLite (a tiny stand-in for the ERP's MySQL tables)
  * a unit's status is DERIVED from lease dates on every read (same rule as the ERP's occupancy sync)
  * unit shapes come from data/floors.json (made by ingest.py) and are stored per unit in the DB
  * every write bumps a version counter; /api/stream pushes it to browsers (Server-Sent Events)

Run:  python app.py      ->  http://localhost:5000
"""
import json, random, sqlite3, time, pathlib
from datetime import date, timedelta
from flask import Flask, Response, abort, jsonify, request, send_from_directory

ROOT = pathlib.Path(__file__).parent
DB = ROOT / "data" / "poc.db"
app = Flask(__name__, static_folder="static", static_url_path="")

TENANTS = ["Horizon Travel LLP", "Bluepeak Consulting", "Anaya Dental Care", "Kriya Software", "Sunrise Insurance",
           "Veda Architects", "Nimbus Cloud Pvt Ltd", "Patel & Shah Associates", "Lotus Wellness", "Orbit Logistics",
           "Meera Boutique", "Zenith Realty", "Pixel Studio", "Mehta Chartered Accountants", "Urban Brew Cafe",
           "Trident Diagnostics", "Aarav Legal", "Greenleaf Pharma", "Skyline Education", "Nova Fitness"]
RATE = {"Office": 55, "Showroom": 120, "Shop": 90}          # Rs per sq ft per month (demo numbers)


# --------------------------------------------------------------------------- db helpers
def db():
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    return con


def bump(con):
    con.execute("UPDATE meta SET v = v + 1 WHERE k = 'version'")


def get_version():
    with db() as con:
        return con.execute("SELECT v FROM meta WHERE k='version'").fetchone()[0]


def init_db():
    if DB.exists():
        return
    floors = json.loads((ROOT / "data" / "floors.json").read_text())["floors"]
    con = db()
    con.executescript("""
        CREATE TABLE floors   (id TEXT PRIMARY KEY, name TEXT, ord INT, image TEXT, width INT, height INT);
        CREATE TABLE premises (id TEXT PRIMARY KEY, floor_id TEXT, unit_number TEXT, kind TEXT, carpet_area INT,
                               dims TEXT, geom TEXT, geom_source TEXT);
        CREATE TABLE leases   (id INTEGER PRIMARY KEY AUTOINCREMENT, premises_id TEXT, tenant TEXT, start_date TEXT,
                               expiry_date TEXT, monthly_rent INT, status TEXT DEFAULT 'ACTIVE', closed_on TEXT);
        CREATE TABLE meta     (k TEXT PRIMARY KEY, v INT);
        INSERT INTO meta VALUES ('version', 1);
    """)
    rnd, today = random.Random(42), date.today()
    for f in floors:
        con.execute("INSERT INTO floors VALUES (?,?,?,?,?,?)", (f["id"], f["name"], f["order"], f["image"], f["width"], f["height"]))
        for u in f["units"]:
            con.execute("INSERT INTO premises VALUES (?,?,?,?,?,?,?,?)",
                        (u["key"], f["id"], u["number"], u["kind"], u["carpet_area"], u["dims"],
                         json.dumps(u["geometry"]) if u["geometry"] else None, "AUTO_PDF" if u["geometry"] else None))
            roll = rnd.random()
            if roll < 0.58:            # running lease; expiry spread so some units are "expiring soon"
                start = today - timedelta(days=rnd.randint(30, 700))
                expiry = today + timedelta(days=rnd.choice([20, 45, 75, 130, 170, 260, 400, 600, 900]))
            elif roll < 0.72:          # signed, starts in the future
                start = today + timedelta(days=rnd.randint(10, 60))
                expiry = start + timedelta(days=365 * 3)
            else:
                continue               # vacant
            area = u["carpet_area"] or 400
            con.execute("INSERT INTO leases (premises_id,tenant,start_date,expiry_date,monthly_rent) VALUES (?,?,?,?,?)",
                        (u["key"], rnd.choice(TENANTS), start.isoformat(), expiry.isoformat(), area * RATE.get(u["kind"], 60)))
    con.commit()
    con.close()


# --------------------------------------------------------------------------- the "live" rule
def unit_state(lease_rows, as_of):
    """Same idea as the ERP's occupancy sync: active lease covering the date => OCCUPIED,
    signed lease starting later => TO_BE_LEASED, otherwise VACANT."""
    cur = nxt = None
    for l in lease_rows:
        if l["status"] != "ACTIVE":
            continue
        s, e = date.fromisoformat(l["start_date"]), date.fromisoformat(l["expiry_date"])
        if s <= as_of <= e:
            cur = l
        elif s > as_of and (nxt is None or s < date.fromisoformat(nxt["start_date"])):
            nxt = l
    if cur:
        return "OCCUPIED", cur
    if nxt:
        return "TO_BE_LEASED", nxt
    return "VACANT", None


def parse_as_of():
    raw = request.args.get("as_of")
    try:
        return date.fromisoformat(raw) if raw else date.today()
    except ValueError:
        abort(400, "as_of must be YYYY-MM-DD")


def floor_payload(con, floor_id, as_of):
    f = con.execute("SELECT * FROM floors WHERE id=?", (floor_id,)).fetchone()
    if not f:
        abort(404)
    leases = {}
    for l in con.execute("SELECT * FROM leases WHERE premises_id IN (SELECT id FROM premises WHERE floor_id=?)", (floor_id,)):
        leases.setdefault(l["premises_id"], []).append(l)
    units, counts = [], {"OCCUPIED": 0, "VACANT": 0, "TO_BE_LEASED": 0}
    for p in con.execute("SELECT * FROM premises WHERE floor_id=? ORDER BY rowid", (floor_id,)):
        status, l = unit_state(leases.get(p["id"], []), as_of)
        counts[status] += 1
        units.append({
            "id": p["id"], "unit": p["unit_number"], "kind": p["kind"], "carpet_area": p["carpet_area"], "dims": p["dims"],
            "geometry": json.loads(p["geom"]) if p["geom"] else None, "geom_source": p["geom_source"],
            "status": status,
            "lease_id": l["id"] if l else None, "tenant": l["tenant"] if l else None,
            "rent": l["monthly_rent"] if l else None,
            "start": l["start_date"] if l else None, "expiry": l["expiry_date"] if l else None,
            "days_to_expiry": (date.fromisoformat(l["expiry_date"]) - as_of).days if l and status == "OCCUPIED" else None,
        })
    n = len(units) or 1
    return {"floor": {"id": f["id"], "name": f["name"]}, "image": f["image"], "width": f["width"], "height": f["height"],
            "version": get_version(), "as_of": as_of.isoformat(), "units": units,
            "summary": {**counts, "total": len(units), "occupancy_pct": round(100 * counts["OCCUPIED"] / n)}}


# --------------------------------------------------------------------------- API
@app.get("/api/floors")
def floors():
    as_of = parse_as_of()
    with db() as con:
        out = []
        for f in con.execute("SELECT id FROM floors ORDER BY ord"):
            p = floor_payload(con, f["id"], as_of)
            out.append({"id": p["floor"]["id"], "name": p["floor"]["name"], **p["summary"]})
    return jsonify({"version": get_version(), "floors": out})


@app.get("/api/floors/<fid>/live")
def live(fid):
    with db() as con:
        return jsonify(floor_payload(con, fid, parse_as_of()))


@app.post("/api/units/<uid>/lease")
def create_lease(uid):
    b = request.get_json(force=True)
    tenant = (b.get("tenant") or "").strip()
    try:
        start = date.fromisoformat(b.get("start") or date.today().isoformat())
        months = int(b.get("months", 12))
    except (ValueError, TypeError):
        abort(400, "bad start date or months")
    if not tenant or not 1 <= months <= 120:
        abort(400, "tenant required, months 1-120")
    expiry = start + timedelta(days=round(months * 30.4375)) - timedelta(days=1)
    with db() as con:
        p = con.execute("SELECT * FROM premises WHERE id=?", (uid,)).fetchone()
        if not p:
            abort(404)
        for l in con.execute("SELECT * FROM leases WHERE premises_id=? AND status='ACTIVE'", (uid,)):
            if start <= date.fromisoformat(l["expiry_date"]) and expiry >= date.fromisoformat(l["start_date"]):
                abort(409, "overlaps an existing lease on this unit")
        rent = int(b.get("rent") or (p["carpet_area"] or 400) * RATE.get(p["kind"], 60))
        con.execute("INSERT INTO leases (premises_id,tenant,start_date,expiry_date,monthly_rent) VALUES (?,?,?,?,?)",
                    (uid, tenant, start.isoformat(), expiry.isoformat(), rent))
        bump(con)
    return jsonify(ok=True)


@app.post("/api/leases/<int:lid>/terminate")
def terminate(lid):
    with db() as con:
        l = con.execute("SELECT * FROM leases WHERE id=?", (lid,)).fetchone()
        if not l:
            abort(404)
        con.execute("UPDATE leases SET status='TERMINATED', closed_on=? WHERE id=?", (date.today().isoformat(), lid))
        bump(con)
    return jsonify(ok=True)


@app.post("/api/units/<uid>/geometry")
def set_geometry(uid):
    """Manual mapping (option A-i): the admin drew a rectangle over the uploaded plan."""
    b = request.get_json(force=True)
    try:
        x, y, w, h = (float(b[k]) for k in ("x", "y", "w", "h"))
    except (KeyError, TypeError, ValueError):
        abort(400, "x,y,w,h required")
    if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 and 0 < h <= 1):
        abort(400, "coordinates must be normalised 0..1")
    with db() as con:
        if not con.execute("SELECT 1 FROM premises WHERE id=?", (uid,)).fetchone():
            abort(404)
        con.execute("UPDATE premises SET geom=?, geom_source='MANUAL' WHERE id=?",
                    (json.dumps({"type": "rect", "x": x, "y": y, "w": w, "h": h}), uid))
        bump(con)
    return jsonify(ok=True)


@app.delete("/api/units/<uid>/geometry")
def clear_geometry(uid):
    with db() as con:
        con.execute("UPDATE premises SET geom=NULL, geom_source=NULL WHERE id=?", (uid,))
        bump(con)
    return jsonify(ok=True)


@app.get("/api/stream")
def stream():
    """Server-Sent Events: the browser keeps this open; we send a message whenever the version changes."""
    def gen():
        last, idle = None, 0
        yield "retry: 2000\n\n"
        while True:
            v = get_version()
            if v != last:
                last, idle = v, 0
                yield f"data: {json.dumps({'version': v})}\n\n"
            else:
                idle += 1
                if idle % 20 == 0:
                    yield ": keepalive\n\n"
            time.sleep(0.5)
    return Response(gen(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/plans/<path:name>")
def plan_image(name):
    return send_from_directory(ROOT / "data" / "plans", name)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.errorhandler(400)
@app.errorhandler(404)
@app.errorhandler(409)
def err(e):
    return jsonify(error=e.description), e.code


if __name__ == "__main__":
    init_db()
    print("Lease ERP floor plan POC -> http://localhost:5000")
    app.run(host="0.0.0.0", port=5000, threaded=True)
