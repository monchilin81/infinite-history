// verify.js — construir la v3 (solo la primera vez) y compararla con la base v2.
// La base v2 ('infinite_history') NO se abre si no existe: abrirla la recrearía vacía. Tras activar el cifrado
// se borra, así que entonces no hay nada con qué comparar. La v2 se lee con readLegacyEntries (solo lectura, se cierra).
import { $t, LOC } from './i18n.js';
import { buildV3 } from './v3/migrate.js';
import { loadModel } from './v3/store.js';
import { legacyDbExists, LEGACY_RETIRED_KEY, readLegacyEntries } from './v3/legacy.js';
import { compareLegacy } from './v3/legacy-check.js';
import { sanitizeUrl } from './v3/sanitize.js';
import { getCryptoMeta, isMigrated, ensureUnlocked as keyState } from './sec/keys.js';
import { ensureUnlocked } from './sec/lock-ui.js';

const logEl = document.getElementById('log');
function line(kind, msg) {
  const d = document.createElement('div');
  const dot = document.createElement('span'); dot.className = kind; d.appendChild(dot);
  d.appendChild(document.createTextNode(msg));
  logEl.appendChild(d);
}
const fmt = (n) => Number(n).toLocaleString(LOC);
const busy = (b) => { for (const id of ['build', 'check']) document.getElementById(id).disabled = b; };

document.getElementById('build').onclick = async () => {
  busy(true); logEl.textContent = '';
  const status = document.createElement('div'); logEl.appendChild(status);
  try {
    if ((await keyState()).configured) await ensureUnlocked();   // con las claves creadas, la v3 se guarda cifrada
    const t0 = performance.now();
    const r = await buildV3((m) => { status.textContent = m; });
    status.remove();
    line('ok', $t`v3 construida en ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    line('info', $t`Base v2: ${fmt(r.legacyUrls)} URLs, ${fmt(r.base)} visitas con fecha`);
    line('info', $t`Relleno con Brave (90 dias, ${fmt(r.braveUrls90d)} paginas): +${fmt(r.backfilled)} visitas que faltaban`);
    line('info', $t`Diario: ${fmt(r.journalRecords)} registros, +${fmt(r.fromJournal)} visitas nuevas`);
    line('ok', $t`v3: ${fmt(r.pages)} paginas, ${fmt(r.visits)} visitas`);
  } catch (e) { status.remove(); line('ko', 'ERROR: ' + (e && e.message ? e.message : e)); }
  busy(false);
};

// ¿Se puede abrir la v2 sin recrearla? true si existe; false si no existe (o si no se sabe y el cifrado ya
// está activado: entonces se borró al activarlo).
async function legacyAvailable() {
  if ((await chrome.storage.local.get(LEGACY_RETIRED_KEY))[LEGACY_RETIRED_KEY]) return false;   // borrada al cifrar
  const exists = await legacyDbExists();
  if (exists !== null) return exists;
  const m = await getCryptoMeta({ fresh: true });
  return !isMigrated(m);
}

document.getElementById('check').onclick = async () => {
  busy(true); logEl.textContent = '';
  try {
    if (!(await legacyAvailable())) {
      const m = await getCryptoMeta({ fresh: true });
      line('info', isMigrated(m)
        ? $t('La base v2 ya no existe: se borró al activar el cifrado (seguridad.html). No hay nada con qué comparar; la comprobación del cifrado ya se hizo al activarlo.')
        : $t('La base v2 no existe en este navegador: no hay nada con qué comparar.'));
      busy(false);
      return;
    }
    if ((await keyState()).configured) await ensureUnlocked();
    const legacy = await readLegacyEntries();          // solo lectura; se cierra al acabar
    if (!legacy) { line('info', $t('La base v2 no existe: no hay nada con qué comparar.')); busy(false); return; }
    const { model, meta, pending } = await loadModel();
    if (!model) { line('ko', $t('Todavia no hay v3. Pulsa «1. Construir v3».')); busy(false); return; }
    line('info', $t`Instantanea del ${new Date(meta.createdAt).toLocaleString(LOC)} · diario pendiente: ${fmt(pending)} registros`);

    // Misma comparación que la migración y el borrado de la v2 (v3/legacy-check.js): por dirección saneada.
    const c = compareLegacy(legacy, model, sanitizeUrl);
    const { missingUrls, missingTs, lowN, legacyTs } = c;
    line(missingUrls ? 'ko' : 'ok', $t`URLs de la v2 que faltan en la v3: ${fmt(missingUrls)} (de ${fmt(legacy.length)})`);
    line(missingTs ? 'ko' : 'ok', $t`Visitas con fecha de la v2 que faltan en la v3: ${fmt(missingTs)} (de ${fmt(legacyTs)})`);
    line(lowN ? 'ko' : 'ok', $t`Paginas con menos visitas totales que en la v2: ${fmt(lowN)}`);
    line('info', $t`v3: ${fmt(model.pages.length)} paginas, ${fmt(model.visits.length)} visitas (${fmt(model.visits.length - legacyTs)} mas que la v2)`);
    const withTr = model.visits.filter(v => v[2]).length;
    line('info', $t`Visitas con tipo de transicion y origen: ${fmt(withTr)}`);
    const est = await navigator.storage.estimate();
    line('info', $t`Espacio usado por la extension: ${(est.usage / 1048576).toFixed(1)} MB`);
    line((missingUrls || missingTs || lowN) ? 'ko' : 'ok', (missingUrls || missingTs || lowN) ? $t('RESULTADO: NO cuadra. No sigas; pásame esto.') : $t('RESULTADO: la v3 contiene todo lo de la v2.'));
  } catch (e) { line('ko', 'ERROR: ' + (e && e.message ? e.message : e)); }
  busy(false);
};
