// Crea una exportación inventada (formato v1) para probar sin usar el historial de nadie.
// Uso: node tools/demo-export.mjs > demo.json   y luego   node tools/test-crypto.mjs demo.json
const DAY = 86400000, NOW = Number(process.env.NOW) || Date.now();
let seed = 42;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pages = [
  ['https://es.wikipedia.org/wiki/Aurora_polar', 'Aurora polar - Wikipedia, la enciclopedia libre'],
  ['https://es.wikipedia.org/wiki/Volc%C3%A1n', 'Volcán - Wikipedia, la enciclopedia libre'],
  ['https://es.wikipedia.org/wiki/Jazz', 'Jazz - Wikipedia, la enciclopedia libre'],
  ['https://en.wikipedia.org/wiki/Fermentation_in_food_processing', 'Fermentation in food processing - Wikipedia'],
  ['https://developer.mozilla.org/es/docs/Web/CSS/CSS_grid_layout', 'CSS grid layout - CSS | MDN'],
  ['https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API', 'IndexedDB API - Web APIs | MDN'],
  ['https://github.com/microsoft/onnxruntime', 'GitHub - microsoft/onnxruntime'],
  ['https://github.com/huggingface/transformers.js', 'GitHub - huggingface/transformers.js'],
  ['https://docs.python.org/3/tutorial/datastructures.html', '5. Data Structures — Python 3 documentation'],
  ['https://stackoverflow.com/questions/11227809/why-is-processing-a-sorted-array-faster-than-processing-an-unsorted-array', 'Why is processing a sorted array faster than processing an unsorted array? - Stack Overflow'],
  ['https://www.openstreetmap.org/#map=6/40.007/-2.488', 'OpenStreetMap'],
  ['https://www.gutenberg.org/ebooks/2000', 'Don Quijote by Miguel de Cervantes Saavedra | Project Gutenberg'],
  ['https://www.nasa.gov/missions/', 'Missions - NASA'],
  ['https://www.python.org/downloads/', 'Download Python | Python.org'],
  ['https://news.ycombinator.com/', 'Hacker News'],
  ['https://archive.org/details/audio', 'Internet Archive: Free Music, Podcasts & Audio'],
  ['https://recetas.ejemplo.com/pan-de-masa-madre', 'Pan de masa madre paso a paso'],
  ['https://recetas.ejemplo.com/tortilla-de-patatas', 'Receta de tortilla de patatas'],
  ['https://biblioteca.ejemplo.com/reservas/aulas', 'Reserva de aulas y salas de estudio'],
  ['https://viajes.ejemplo.com/tren-nocturno', 'Trenes nocturnos por Europa: guía de rutas'],
];
const extra = Number(process.env.EXTRA) || 30000;   // las pruebas necesitan bastantes páginas
// Direcciones con un secreto inventado, para comprobar que se quita al importar.
if (extra >= 1000) for (let i = 0; i < 50; i++) pages.push([`https://cuenta.ejemplo.com/entrar?paso=${i}&access_token=q8ZfK2mN7xR4tB9wLp3VcY6hJd1sGa${10 + i}`, 'Entrar']);
const temas = ['guitarra', 'astronomía', 'huerto', 'bicicleta', 'cerámica', 'ajedrez', 'fotografía', 'senderismo'];
for (let i = 0; i < extra; i++) pages.push([`https://${temas[i % 8].normalize('NFD').replace(/[̀-ͯ]/g, '')}.ejemplo.com/articulo-${i}`, i % 17 ? `Artículo ${i} sobre ${temas[i % 8]}` : '']);
const entries = pages.map(([url, title], i) => {
  const n = 1 + Math.floor(rnd() * (i < 20 ? 14 : 4));
  const visits = Array.from({ length: n }, () => {
    const d = new Date(NOW - Math.floor((rnd() ** 1.4) * 700) * DAY);
    d.setHours(8 + Math.floor(rnd() * 15), Math.floor(rnd() * 60), Math.floor(rnd() * 60), 0);
    return Math.min(d.getTime(), NOW - 60000 * (i + 1));
  }).sort((a, b) => a - b);
  return { url, title, title_lc: title.toLowerCase(), first_seen: visits[0], last_visit_time: visits[n - 1], visit_count: n, visits };
});
console.log(JSON.stringify({ version: 1, exported_at: new Date(NOW).toISOString(), entries }));
