import base64
import hashlib
import io
import json
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image

from worker import ROOT, execute


def request(operation, blobs=(), **params):
    return execute(dict(operation=operation, params=params,
                        inputs=[base64.b64encode(b).decode("ascii") for b in blobs]))


def test_snapshot_parity():
    files = json.loads((ROOT / "upstream.json").read_bytes())["files"]
    for name, value in files.items():
        assert hashlib.sha256((ROOT / name).read_bytes()).hexdigest() == value


def test_local_only_workflow():
    reply = request("self-check")
    assert {"character", "scene", "turntable", "extract"} <= set(reply["operations"])
    for forbidden in ["diffusion", "external-search", "sound", "path", ""]:
        with pytest.raises(ValueError):
            request(forbidden)
    parsed = request("extract", [b"ABC 330 ml"], mime="text/plain")
    assert parsed["analysis"]["evidence"][0]["verdict"] == "unverified"


def test_catalog_orientation_alpha_and_hash():
    stream = io.BytesIO()
    Image.new("RGBA", (370, 250), "#00337700").save(stream, "PNG")
    blob = stream.getvalue()
    obj = request("catalog-jpeg", [blob])["files"][0]
    assert obj["meta"]["parentSha256"] == hashlib.sha256(blob).hexdigest()
    image = Image.open(io.BytesIO(base64.b64decode(obj["encoded"])))
    assert image.size == (370, 250) and image.getpixel((0, 0)) == (255, 255, 255)
    with pytest.raises(ValueError):
        request("catalog-jpeg", [blob], resize=True)


def test_rank_uses_local_metadata_and_optional_reference_bytes():
    def candidate(name, sku, sha):
        return {
            "renditionId": "id-" + sku, "assetId": sku, "revisionId": "revision-" + sku,
            "kind": "product", "name": name, "role": "front", "view": "front",
            "origin": "photo", "sha256": sha * 64, "width": 320, "height": 160,
            "metadata": {"skuId": sku, "packId": "A", "view": "front", "origin": "photo"},
            "analysis": {"text": "", "width": 320, "height": 160},
        }

    orchard = candidate("Apple harvest in rural village", "apple", "1")
    cliff = candidate("山峰日出", "cliff", "2")
    reply = request("rank", query={"text": "田园采收"}, candidates=[cliff, orchard])
    assert reply["results"][0]["renditionId"] == "id-apple"
    assert reply["results"][0]["signals"]["semantic"] > 0
    reply = request("rank", query={"must": {"skuId": "apple", "view": "front"}},
                    candidates=[cliff, orchard])
    assert [row["renditionId"] for row in reply["results"]] == ["id-apple"]
    assert reply["results"][0]["ranks"]["must"] == 1

    # The optional reference is passed as bytes, never as a path or URL.
    import numpy as np
    rng = np.random.default_rng(10)
    texture = Image.fromarray(rng.integers(0, 256, (260, 260, 3), dtype=np.uint8))
    reference = Image.new("RGB", (520, 260), "white")
    reference.paste(texture, (260, 0))
    def encoded(image):
        out = io.BytesIO()
        image.save(out, format="PNG")
        return out.getvalue()
    blob = encoded(reference)
    candidate_blob = encoded(Image.fromarray(rng.integers(0, 256, (260, 260, 3), dtype=np.uint8)))
    reply = request("rank", [blob, candidate_blob],
                    query={"reference": {"regionNormalized": [0.5, 0, 0.5, 1]}},
                    candidates=[{**cliff, "_input": 1}], referenceInput=0)
    assert len(reply["results"]) == 1
    assert "local" in reply["results"][0]["signals"]


def test_character_and_scene():
    front, detail = request("character", views=["front"])["files"]
    assert detail["role"] == "closeup" and detail["meta"]["inputHashes"] == [front["sha256"]]
    scene = request("scene", views=["front", "reverse"], times=["day", "night"], width=480, height=320)
    assert scene["continuity"]["worldStatus"] == "stable"
    assert scene["reviewRequired"] and len(scene["files"]) == 4


def test_worker_invalid_input_stays_private():
    proc = subprocess.run([sys.executable, "-I", "-B", str(Path(ROOT) / "worker.py")],
                          input=b"private", capture_output=True, timeout=10)
    assert proc.returncode and not proc.stdout and b"private" not in proc.stderr
