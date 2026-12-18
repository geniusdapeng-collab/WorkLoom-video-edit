"""Offline, one-job entry. The Edit host owns selection, paths, grants and reviews."""

import base64
import hashlib
import io
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def digest(blob):
    return hashlib.sha256(blob).hexdigest()


def validate_install():
    manifest = json.loads((ROOT / "upstream.json").read_bytes())
    for path, expected in manifest["files"].items():
        if path.startswith("assets/") and digest((ROOT / path).read_bytes()) != expected:
            raise ValueError("ENGINE_CHANGED")
    return manifest["commit"]


def execute(request):
    commit = validate_install()
    sys.path.insert(0, str(ROOT))
    from assets import discovery, studio
    from assets.studio.common import ensure
    from assets.discovery.media import decode

    op, params = request["operation"], request["params"]
    ensure(type(params) is dict and type(request["inputs"]) is list, "INVALID")
    blobs = [base64.b64decode(b, validate=True) for b in request["inputs"]]
    ensure(len(blobs) <= 24 and sum(map(len, blobs)) <= 64 * 1024**2, "SIZE")
    allowed = {"scene", "character", "turntable", "derive", "composite", "inspect", "pose"}
    result = dict(upstream=commit, operation=op, inputSha256=list(map(digest, blobs)),
                  reviewRequired=True, files=[])
    if op == "self-check":
        ensure(not blobs and not params, "CHECK")
        return dict(result, operations=sorted(allowed | {"extract", "frames", "catalog-jpeg"}))
    if op == "extract":
        ensure(len(blobs) == 1 and set(params) <= {"mime", "ocr"} and type(params.get("ocr", False)) is bool, "INVALID")
        return dict(result, analysis=discovery.extract(blobs[0], params["mime"], ocr=params.get("ocr", False)))
    if op == "frames":
        ensure(len(blobs) == 1 and set(params) == {"count"}, "INVALID")
        outputs = discovery.keyframes(blobs[0], params["count"])
    elif op == "catalog-jpeg":
        ensure(len(blobs) == 1 and not params, "INVALID")
        # Orientation and alpha conversion only. Preserve the source resolution.
        image = decode(blobs[0])
        ensure(min(image.size) >= 240 and max(image.size) <= 8000, "RESOLUTION")
        buffer = io.BytesIO()
        image.save(buffer, "JPEG", quality=97, subsampling=0)
        outputs = [dict(data=buffer.getvalue(), role="catalog", mime="image/jpeg",
                        meta=dict(width=image.width, height=image.height, background="white",
                                  quality=97, subsampling=0, parentSha256=digest(blobs[0])))]
    else:
        ensure(op in allowed, "OPERATION")
        outputs = studio.run(op, params, blobs)
        if op == "scene" and not params.get("depth"):
            checks = studio.run("inspect", {
                "views": [o["role"] for o in outputs], "times": [o["meta"]["time"] for o in outputs],
                "requiredViews": sorted({o["role"] for o in outputs}),
            }, [o["data"] for o in outputs])
            result["continuity"] = studio.check_continuity(checks, [o["meta"] for o in outputs])[0]["meta"]
        if op == "character" and len(outputs) == 1 and outputs[0]["role"] == "front":
            # Supply a real crop of this exact generated frame, never re-label a rear view.
            front = outputs[0]
            if front["meta"]["width"] >= 640 and front["meta"]["height"] >= 800:
                close = studio.run("derive", {"mode": "crop", "box": [0.2, 0, 0.6, 0.48]}, [front["data"]])[0]
                close["role"] = "closeup"
                outputs.append(close)
    ensure(sum(len(row["data"]) for row in outputs) <= 64 * 1024**2, "RESULT_LIMIT")
    for row in outputs:
        blob = row.pop("data")
        result["files"].append(dict(row, sha256=digest(blob), encoded=base64.b64encode(blob).decode("ascii")))
    return result


if __name__ == "__main__":
    try:
        data = sys.stdin.buffer.read(96 * 1024**2 + 1)
        if len(data) > 96 * 1024**2:
            raise ValueError("INPUT_TOO_LARGE")
        print(json.dumps(execute(json.loads(data)), allow_nan=False))
    except ImportError:
        sys.exit("ASSET_ENGINE_INSTALL_REQUIRED")
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        sys.exit("ASSET_ENGINE_CHECK_INPUT_OR_INSTALL")
