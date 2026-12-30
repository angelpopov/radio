#!/usr/bin/env bash
# Fetch the YAMNet ONNX model + AudioSet class map into models/.
# Source: https://huggingface.co/zeropointnine/yamnet-onnx (tf2onnx conversion
# of Google's YAMNet; SHA-256 pinned below — verified against golden audio).
set -euo pipefail
cd "$(dirname "$0")"

BASE="https://huggingface.co/zeropointnine/yamnet-onnx/resolve/main"
mkdir -p models

curl -sL -o models/yamnet.onnx "$BASE/yamnet.onnx"
curl -sL -o models/yamnet_class_map.csv "$BASE/yamnet_class_map.csv"

cat > /tmp/yamnet-sha.txt <<'EOF'
1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19  models/yamnet.onnx
cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2  models/yamnet_class_map.csv
EOF
sha256sum -c /tmp/yamnet-sha.txt
rm /tmp/yamnet-sha.txt
echo "model ready — restart the server to pick it up"
