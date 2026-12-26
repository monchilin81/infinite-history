#!/bin/bash
# Descarga lo que no esta en git: vendor/ (Transformers.js y ONNX Runtime, si falta; necesita npm) y models/ (EmbeddingGemma, unos 200 MB).
# Uso: bash tools/fetch-deps.sh
# EmbeddingGemma se rige por las condiciones de Gemma: https://ai.google.dev/gemma/terms
set -e
cd "$(dirname "$0")/.."
TJS=4.3.2
ORT=1.31.0-dev.20260914-8d85527a0
if [ ! -s vendor/transformers.min.js ]; then
T=$(mktemp -d)
(cd "$T" && npm pack "@huggingface/transformers@$TJS" --silent && npm pack "onnxruntime-web@$ORT" --silent \
  && mkdir a b && tar -xzf huggingface-transformers-*.tgz -C a && tar -xzf onnxruntime-web-*.tgz -C b)
mkdir -p vendor
cp "$T/a/package/dist/transformers.min.js" vendor/
cp "$T/b/package/dist/ort-wasm-simd-threaded.asyncify.mjs" "$T/b/package/dist/ort-wasm-simd-threaded.asyncify.wasm" vendor/
curl -fsSL -o vendor/LICENSE-transformers.txt "https://raw.githubusercontent.com/huggingface/transformers.js/$TJS/LICENSE"
curl -fsSL -o vendor/LICENSE-onnxruntime.txt https://raw.githubusercontent.com/microsoft/onnxruntime/main/LICENSE
fi
M=models/onnx-community/embeddinggemma-300m-ONNX
B=https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main
mkdir -p "$M/onnx"
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json added_tokens.json generation_config.json onnx/model_q4.onnx onnx/model_q4.onnx_data; do
  [ -s "$M/$f" ] || { curl -fL --progress-bar -o "$M/$f.part" "$B/$f" && mv "$M/$f.part" "$M/$f"; }
done
echo "Listo."
