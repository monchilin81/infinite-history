#!/bin/bash
# Crea dist/infinite-history.zip, listo para descargar: la extensión y sus librerías, sin el modelo.
# Uso: bash tools/empaquetar.sh   (antes, tools/fetch-deps.sh si falta vendor/)
set -e
cd "$(dirname "$0")/.."
[ -s vendor/transformers.min.js ] && [ -s vendor/LICENSE-transformers.txt ] && [ -s vendor/LICENSE-onnxruntime.txt ] || { echo "Falta vendor/ o sus licencias: bash tools/fetch-deps.sh"; exit 1; }
D=dist/infinite-history
rm -rf dist && mkdir -p "$D/tools"
cp manifest.json LICENSE README.md README.es.md *.js *.html "$D/"
cp -R _locales icons search sec semantic ui v3 vendor "$D/"
mkdir -p "$D/docs/img" && cp docs/img/icono.svg docs/img/significado-*.png "$D/docs/img/"
cp tools/fetch-deps.sh "$D/tools/"
find "$D" -name .DS_Store -delete
(cd dist && zip -qrX infinite-history.zip infinite-history)
ls -lh dist/infinite-history.zip
