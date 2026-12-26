// semantic/text.js — texto de cada pagina para el modelo y utilidades (funciones puras).

// Buscadores: [regex del host, ruta (o null = cualquiera), parametro de la consulta]
const SEARCH_ENGINES = [
  [/(^|\.)google\.[a-z.]+$/, '/search', 'q'],
  [/^search\.brave\.com$/, '/search', 'q'],
  [/(^|\.)duckduckgo\.com$/, null, 'q'],
  [/(^|\.)bing\.com$/, '/search', 'q'],
  [/(^|\.)perplexity\.ai$/, '/search', 'q'],
  [/(^|\.)youtube\.com$/, '/results', 'search_query'],
  [/(^|\.)amazon\.[a-z.]+$/, '/s', 'k'],
];

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// Si la URL es una pagina de resultados de un buscador, devuelve lo que se busco.
export function searchQueryOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  for (const [re, path, param] of SEARCH_ENGINES) {
    if (!re.test(u.hostname)) continue;
    if (path && !u.pathname.startsWith(path)) continue;
    const q = u.searchParams.get(param);
    if (q && q.trim()) return q.trim();
  }
  return null;
}

// Minusculas y sin tildes, para comparar.
export function fold(s) {
  return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Palabras utiles de la URL: dominio sin TLD + trozos de la ruta, sin ids ni basura.
export function urlWords(url) {
  let u;
  try { u = new URL(url); } catch { return ''; }
  const host = u.hostname.replace(/^www\./, '').split('.').slice(0, -1).join(' ');
  let path = '';
  try { path = decodeURIComponent(u.pathname); } catch { path = u.pathname; }
  const words = path.split(/[\/\-_.+~=,;:]+/)
    .filter(w => w && w.length <= 40 && !/^[0-9a-f]{8,}$/i.test(w) && !/^\d{5,}$/.test(w) && !/^[a-z0-9]{20,}$/i.test(w));
  return (host + ' ' + words.join(' ')).replace(/\s+/g, ' ').trim();
}

// Entrada del modelo para una pagina (formato de EmbeddingGemma para documentos).
export function docInput(page) {
  const q = searchQueryOf(page.url);
  const title = (page.title || '').trim();
  const text = q ? `búsqueda: ${q} · ${hostOf(page.url)}` : urlWords(page.url);
  return `title: ${title || 'none'} | text: ${text}`.slice(0, 400);
}

// Entrada del modelo para lo que escribe el usuario.
export function queryInput(q) {
  return `task: search result | query: ${q}`;
}
