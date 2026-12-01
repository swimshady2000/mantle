#!/usr/bin/env python3
"""
Builds a tiny *synthetic* 4-class ONNX "classifier" for pipeline tests.

It is NOT a content model: it scores images purely by average colour
(green/black/grey -> safe, mostly red -> explicit_nudity). It exists so the
end-to-end test and local development can exercise the whole
fetch -> decode -> tensor -> ONNX -> verdict pipeline without downloading
real weights. Use `npm run model:download` for a real model.

Usage: python3 scripts/make-test-model.py public/models
Requires: pip install onnx
"""
import json
import os
import sys

import onnx
from onnx import TensorProto, helper, numpy_helper

try:
    import numpy as np
except ImportError:  # numpy ships with onnx
    raise SystemExit("numpy is required")

out_dir = sys.argv[1] if len(sys.argv) > 1 else "public/models"
os.makedirs(out_dir, exist_ok=True)
SIZE = 224

# logits = mean_rgb @ W + b ; inputs are normalised to [-1, 1]
W = np.array(
    [
        # safe  explicit  suggestive  gore
        [-5.0, 5.0, 0.0, 0.0],  # r
        [5.0, -5.0, 0.0, 0.0],  # g
        [0.0, 0.0, 0.0, 0.0],  # b
    ],
    dtype=np.float32,
)
# +3 on safe keeps black/grey frames (e.g. DRM read-backs) safe, like a real model.
B = np.array([3.0, 0.0, -3.0, -3.0], dtype=np.float32)

graph = helper.make_graph(
    nodes=[
        helper.make_node("ReduceMean", ["pixel_values"], ["mean"], axes=[2, 3], keepdims=0),
        helper.make_node("MatMul", ["mean", "W"], ["mm"]),
        helper.make_node("Add", ["mm", "B"], ["logits"]),
    ],
    name="aegis_synthetic_colour_classifier",
    inputs=[helper.make_tensor_value_info("pixel_values", TensorProto.FLOAT, [1, 3, SIZE, SIZE])],
    outputs=[helper.make_tensor_value_info("logits", TensorProto.FLOAT, [1, 4])],
    initializer=[numpy_helper.from_array(W, "W"), numpy_helper.from_array(B, "B")],
)
model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], producer_name="mantle-test")
model.ir_version = 8
onnx.checker.check_model(model)
onnx.save(model, os.path.join(out_dir, "vision.onnx"))

config = {
    "id": "synthetic-colour-test",
    "file": "vision.onnx",
    "inputSize": SIZE,
    "layout": "NCHW",
    "rescale": 1 / 255,
    "mean": [0.5, 0.5, 0.5],
    "std": [0.5, 0.5, 0.5],
    "channelOrder": "RGB",
    "labels": ["safe", "explicit_nudity", "suggestive", "gore"],
}
with open(os.path.join(out_dir, "vision.json"), "w") as f:
    json.dump(config, f, indent=2)
print(f"wrote synthetic test model to {out_dir}/vision.onnx (+ vision.json)")
