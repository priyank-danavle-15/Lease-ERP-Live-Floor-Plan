# Live Floor Plan POC (Lease ERP)

Standalone proof of concept: **a real architect's PDF turned into a live, colour-coded floor plan**,
plus a **generated schematic** fallback (options A and C from the discussion).

## Run it
```bash
pip install -r requirements.txt
python app.py            # -> http://localhost:5000   (demo data is created on first run)
```
Optional - rebuild the plan images/shapes from the PDF (already done, results are in `data/`):
```bash
python ingest.py samples/sample_plans.pdf
rm data/poc.db           # re-seed demo leases
```

## Things to try (30 seconds each)
1. **Live push** - open the app in two tabs. Click a blue (vacant) unit, create a lease in tab 1: the unit turns orange in tab 2 with no reload.
2. **End a lease** - select an orange unit, "End lease today": it flips to vacant everywhere.
3. **Date simulator** - drag the slider forward: leases run out, units go vacant, "signed" units turn occupied. This is the "status is derived from dates" rule at work.
4. **Expiry rings** - red dashed = lease ends within 90 days, amber dashed = within 180 days.
5. **Generated view** - same data, no PDF involved. Switch Corridor / Grid.
6. **Manual mapping** - tick "Map units by hand", pick a unit, "Clear its current shape", then drag a rectangle over it on the plan.

## How it works
```
PDF (vector, from CAD)
  |  ingest.py (PyMuPDF)
  |    1. read text labels + positions   "OFFICE 03 ... Carpet Area : 517 sq. ft."
  |    2. smallest filled shape that fully contains a label = that unit's outline
  |    3. crop + render page to PNG; store outline as 0..1 coordinates
  v
data/floors.json + data/plans/*.png
  |  app.py first run: premises (+ geometry) and demo leases into SQLite
  v
GET /api/floors/<id>/live   -> shapes + status derived from lease dates, computed on every read
GET /api/stream (SSE)       -> pushes a version number whenever any lease/geometry changes
  v
static/app.js : one <svg>  =  <image> of the plan  +  coloured <rect>s  (generated view: rects only)
```

| File | Role |
|---|---|
| `ingest.py` | PDF -> images + unit shapes (the "auto-detect" step) |
| `app.py` | API, SQLite, status rule, SSE push, manual-geometry endpoints |
| `static/app.js` | SVG viewer, pan/zoom, tooltips, live updates, generated layouts, mapping tool |

## Findings from the sample PDF (R4 Presentation Drawings)
* It is a **vector** export with a text layer, so auto-detection worked: **190 of 190** unit outlines on 11 floors (checked visually on ground, third and eleventh floors).
* Unit names repeat on every floor ("Office 01" exists on floors 3 to 11). In the real ERP the unit identity must include the floor.
* Ninth floor has two labels that repeat on one page (`Office 09`, `Office 10`) - a drafting inconsistency. The POC keeps both and suffixes `(2)`; the ERP needs a human to resolve this at import.
* Page 3 is a combined "First & Second Floor" drawing - one drawing, two floors. The data model needs a plan -> floors relation.

## Limits of this POC (on purpose)
* Auto-detect depends on **vector PDFs with text**. A scanned/raster plan has no labels or outlines to read; that path would need OCR + manual mapping.
* Shapes are rectangles (the schema also accepts polygons; the viewer already draws them).
* No auth, no multi-tenancy, SQLite instead of MySQL, SSE polling a DB counter instead of Redis pub/sub.
* Generated layout is computed in the browser and not saved.

## Mapping to the real ERP (Django/DRF + Angular)
* `premises` table = existing `Premises`; add a floor link (to `BuildingFloorPlan`) and a `FloorPlanUnitPlacement(geometry JSON, source)`.
* `unit_state()` in `app.py` = the occupancy rule already in the ERP (`sync_occupancy_status`); run it on read or via a daily Celery beat task.
* `ingest.py` = a Celery task triggered on floor-plan PDF upload.
* `/live` = one DRF view; `static/app.js` = one Angular standalone component with an SVG template.
