#!/usr/bin/env python3
"""
INGEST  -  turns an architect's vector PDF into "live-able" floor plans.

For every page that contains unit labels (e.g. "OFFICE 03 ... Carpet Area : 517 sq. ft."):
  1. read the unit labels + positions from the PDF text layer
  2. find the filled shape that encloses each label  -> that is the unit's outline
  3. crop + render the page to a PNG (the background picture)
  4. save geometry as NORMALISED coordinates (0..1) so it works at any zoom/screen size

Output: data/floors.json  +  data/plans/<floor>.png

Usage:  python ingest.py [path/to/plans.pdf]
Units whose outline cannot be found get geometry = null -> the viewer lets you draw them by hand.
"""
import json, re, sys, pathlib

try:
    import pymupdf as fitz
except ImportError:                      # older PyMuPDF
    import fitz

ROOT = pathlib.Path(__file__).parent
PDF = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "samples" / "sample_plans.pdf"
OUT = ROOT / "data"
(OUT / "plans").mkdir(parents=True, exist_ok=True)

LABEL = re.compile(r"^\s*(OFFICE|SHOWROOM|SHOP)\s*(\d+[a-z]?)\b", re.I)
AREA = re.compile(r"Carpet\s*Area\s*:?\s*([\d,]+)\s*sq", re.I)
DIMS = re.compile(r"(\d+'-\d+\")\s*x\s*(\d+'-\d+\")", re.I)
TITLE = re.compile(r"(BASEMENT|GROUND|FIRST & SECOND|FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|SEVENTH|EIGHTH|NINTH|TENTH|ELEVENTH|TWELFTH)\s*(?:FLOOR\s*)?PLAN", re.I)
ORDER = {"BASEMENT": -1, "GROUND": 0, "FIRST & SECOND": 1, "FIRST": 1, "SECOND": 2, "THIRD": 3, "FOURTH": 4, "FIFTH": 5,
         "SIXTH": 6, "SEVENTH": 7, "EIGHTH": 8, "NINTH": 9, "TENTH": 10, "ELEVENTH": 11, "TWELFTH": 12}


def find_labels(page):
    """Unit labels from the text layer. A label = first line 'OFFICE 03' + following lines up to 'sq. ft.'"""
    labels = []
    for b in page.get_text("dict")["blocks"]:
        if b.get("type") != 0:
            continue
        cur = None
        for ln in b["lines"]:
            text = "".join(s["text"] for s in ln["spans"]).strip()
            m = LABEL.match(text)
            if m:
                cur = {"kind": m.group(1).title(), "no": m.group(2), "rect": fitz.Rect(ln["bbox"]), "text": text, "done": False}
                labels.append(cur)
            elif cur is not None and not cur["done"]:
                cur["rect"] |= fitz.Rect(ln["bbox"])
                cur["text"] += " " + text
            if cur is not None and re.search(r"sq\.?\s*ft", cur["text"], re.I):
                cur["done"] = True
    return labels


def enclosing_shape(drawings, lab, page_area):
    """Smallest filled shape that contains the label centre = the unit's room/shop outline."""
    c = fitz.Point((lab["rect"].x0 + lab["rect"].x1) / 2, (lab["rect"].y0 + lab["rect"].y1) / 2)
    best = None
    for d in drawings:
        if not d.get("fill"):
            continue
        r = d["rect"]
        if r.width < 15 or r.height < 10 or r.get_area() > page_area * 0.25:
            continue
        # the outline must contain the WHOLE label (small tolerance), not just its centre point,
        # otherwise thin wall/lift strips that touch the label can win by being "smaller"
        tol = fitz.Rect(r.x0 - 1.5, r.y0 - 1.5, r.x1 + 1.5, r.y1 + 1.5)
        if r.get_area() < lab["rect"].get_area() * 1.1 or not tol.contains(lab["rect"]):
            continue
        if best is None or r.get_area() < best.get_area():
            best = r
    return best


def main():
    doc = fitz.open(PDF)
    floors = []
    for pno, page in enumerate(doc):
        labels = find_labels(page)
        if not labels:
            continue
        t = TITLE.search(page.get_text())
        title = t.group(1).upper() if t else f"PAGE {pno + 1}"
        floor_name = f"{title.title()} Floor"
        fid = "f" + re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
        draws = page.get_drawings()
        parea = page.rect.get_area()

        seen, units = {}, []
        for lab in labels:
            shape = enclosing_shape(draws, lab, parea)
            area = AREA.search(lab["text"])
            dims = DIMS.search(lab["text"])
            base = f"{lab['kind']} {lab['no']}".upper()
            seen[base] = seen.get(base, 0) + 1
            dup = seen[base] > 1
            units.append({
                "key": f"{fid}-{lab['kind'].lower()}-{lab['no'].lower()}" + (f"-{seen[base]}" if dup else ""),
                "kind": lab["kind"],
                "number": f"{lab['kind']} {lab['no']}" + (f" ({seen[base]})" if dup else ""),
                "carpet_area": int(area.group(1).replace(",", "")) if area else None,
                "dims": f"{dims.group(1)} x {dims.group(2)}" if dims else None,
                "duplicate_label": dup,
                "_shape": shape,
            })

        # crop the page to the area that holds the units (+margin) so the viewer opens zoomed in
        shapes = [u["_shape"] for u in units if u["_shape"] is not None]
        if not shapes:
            print(f"  page {pno + 1}: labels found but no outlines -> skipped")
            continue
        clip = fitz.Rect(shapes[0])
        for s in shapes[1:]:
            clip |= s
        clip = fitz.Rect(clip.x0 - 28, clip.y0 - 28, clip.x1 + 28, clip.y1 + 28) & page.rect
        zoom = max(2.0, min(5.0, 1100 / clip.width))
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
        img_name = f"{fid}.png"
        pix.save(OUT / "plans" / img_name)

        mapped = 0
        for u in units:
            s = u.pop("_shape")
            if s is None:
                u["geometry"] = None
                continue
            mapped += 1
            u["geometry"] = {"type": "rect",
                             "x": round((s.x0 - clip.x0) / clip.width, 5), "y": round((s.y0 - clip.y0) / clip.height, 5),
                             "w": round(s.width / clip.width, 5), "h": round(s.height / clip.height, 5)}
        floors.append({"id": fid, "name": floor_name, "order": ORDER.get(title, 99), "page": pno + 1,
                       "image": f"/plans/{img_name}", "width": pix.width, "height": pix.height, "units": units})
        dups = sum(u["duplicate_label"] for u in units)
        print(f"  page {pno + 1:>2} {floor_name:<24} labels={len(units):>2} outlines found={mapped:>2}"
              f"{'  duplicate labels=' + str(dups) if dups else ''}  image {pix.width}x{pix.height}")

    floors.sort(key=lambda f: f["order"])
    (OUT / "floors.json").write_text(json.dumps({"source": PDF.name, "floors": floors}, indent=1))
    print(f"\n{len(floors)} floors, {sum(len(f['units']) for f in floors)} units -> data/floors.json")


if __name__ == "__main__":
    main()
