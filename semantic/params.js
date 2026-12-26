// semantic/params.js — parámetros del modelo de significado, sin cargar el modelo (Transformers.js).
// Así vectors.js (y quien lo use: el buscador, la activación del cifrado) no arrastra la librería entera.
export const MODEL = 'onnx-community/embeddinggemma-300m-ONNX';
export const DIMS = 256;          // Matryoshka: se truncan los 768 a 256 y se renormaliza
