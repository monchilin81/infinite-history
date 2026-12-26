// v3/migrate.js — construye la v3 desde la base v2, rellena 90 dias con Brave y aplica el diario.
// La base v2 se lee con readLegacyEntries (v3/legacy.js): solo lectura, se cierra y nunca se crea.
import { $t } from '../i18n.js';
import { buildFromLegacy, mergeChromeVisits, applyJournal } from './model.js';
import { readJournal, saveSnapshot, getMeta } from './store.js';
import { readLegacyEntries } from './legacy.js';
import { cryptoState, cryptoStateError, getKeys, isMigrated } from '../sec/keys.js';

const DAY = 86400000;

// Solo para crear la v3 la PRIMERA vez. Si ya existe, se niega: reconstruirla desde la base v2 cambiaria
// el orden de las paginas (los vectores de significado van por indice) y perderia lo que solo esta en la
// v3 (copias importadas, visitas por encima del tope de 500 de la v2, origen de visitas antiguas).
// v0.10.1: con el cifrado ya configurado (claves creadas) pero sin migrar, tambien se puede (la instantanea se
// guarda cifrada: hace falta haber desbloqueado). Solo se niega si el historial ya esta cifrado (migrado) o si
// la configuracion del cifrado falta o es antigua. La base v2 se abre solo para leer y se cierra.
export async function buildV3(onProgress = () => {}) {
  const locks = typeof navigator !== 'undefined' && navigator.locks;
  if (locks && typeof locks.request === 'function') return locks.request('ih3-snapshot', () => build(onProgress));
  return build(onProgress);
}

async function build(onProgress) {
  if (await getMeta('snapshot')) throw new Error($t('La v3 ya existe y no se reconstruye (cambiaría el orden de las páginas y perdería lo importado). No se ha tocado nada.'));
  const st = await cryptoState({ fresh: true });
  if (st.state === 'missing' || st.state === 'stale') throw cryptoStateError(st);
  if (st.state === 'ok' && isMigrated(st.meta)) throw new Error($t('El historial ya está cifrado: la v3 no se construye desde la base antigua. No se ha tocado nada.'));
  if (st.state === 'ok' && !(await getKeys())) throw Object.assign(new Error($t('El cifrado está configurado: desbloquea antes de construir la v3 (se guarda cifrada).')), { code: 'IH_LOCKED' });
  onProgress($t('Leyendo la base actual...'));
  const legacy = await readLegacyEntries();
  if (!legacy) throw new Error($t('No existe la base antigua v2 de la que construir la v3. No se ha tocado nada.'));
  const m = buildFromLegacy(legacy);
  const base = m.visits.length;

  onProgress($t('Pidiendo a Brave las visitas de los ultimos 90 dias...'));
  const items = await chrome.history.search({ text: '', startTime: Date.now() - 90 * DAY, maxResults: 1000000 });
  let backfilled = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const vs = await chrome.history.getVisits({ url: it.url });
    backfilled += mergeChromeVisits(m, it.url, it.title || '', vs);
    if (i % 250 === 0) onProgress($t`Relleno con Brave: ${i} / ${items.length} paginas...`);
  }

  onProgress($t('Aplicando el diario...'));
  const j = await readJournal(0);
  const fromJournal = applyJournal(m, j.map(r => r.rec));
  const upTo = j.length ? j[j.length - 1].key : 0;

  onProgress($t('Guardando la instantanea...'));
  const meta = await saveSnapshot(m, upTo, { expectGen: null });   // falla si otra pestana la creo entretanto
  return { legacyUrls: legacy.length, base, backfilled, fromJournal, journalRecords: j.length,
    pages: meta.counts.pages, visits: meta.counts.visits, braveUrls90d: items.length };
}
