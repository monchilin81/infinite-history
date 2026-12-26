// semantic/embed.js — EmbeddingGemma (q4) con Transformers.js, 100 % local.
import { env, AutoTokenizer, AutoModel } from '../vendor/transformers.min.js';

import { MODEL, DIMS } from './params.js';
export { MODEL, DIMS };           // definidos en params.js (DIMS: Matryoshka, se truncan los 768 a 256)
const MAX_TOKENS = 96;

let loading = null;

export function loadEmbedder() {
  if (loading) return loading;
  loading = (async () => {
    env.allowRemoteModels = false;               // nunca descarga nada de internet
    env.allowLocalModels = true;
    env.localModelPath = chrome.runtime.getURL('models/');
    env.useBrowserCache = false;
    env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
    env.backends.onnx.wasm.numThreads = 1;
    const t0 = performance.now();
    const tokenizer = await AutoTokenizer.from_pretrained(MODEL);
    let model, device = ('gpu' in navigator) ? 'webgpu' : 'wasm';
    try {
      model = await AutoModel.from_pretrained(MODEL, { dtype: 'q4', device });
    } catch (e) {
      if (device === 'wasm') throw e;
      console.warn('[Infinite History] WebGPU no disponible, uso CPU:', e);
      device = 'wasm';
      model = await AutoModel.from_pretrained(MODEL, { dtype: 'q4', device });
    }
    return { tokenizer, model, device, loadMs: Math.round(performance.now() - t0) };
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

// Devuelve un Int8Array (DIMS) normalizado por texto. Producto escalar / (127*127) = coseno.
export async function embed(texts) {
  const { tokenizer, model } = await loadEmbedder();
  const inputs = await tokenizer(texts, { padding: true, truncation: true, max_length: MAX_TOKENS });
  const out = await model(inputs);
  const t = out.sentence_embedding;
  const [n, d] = t.dims;
  const data = t.data;
  const res = [];
  for (let i = 0; i < n; i++) {
    let norm = 0;
    for (let k = 0; k < DIMS; k++) { const x = data[i * d + k]; norm += x * x; }
    norm = Math.sqrt(norm) || 1;
    const q = new Int8Array(DIMS);
    for (let k = 0; k < DIMS; k++) q[k] = Math.max(-127, Math.min(127, Math.round(data[i * d + k] / norm * 127)));
    res.push(q);
  }
  return res;
}
