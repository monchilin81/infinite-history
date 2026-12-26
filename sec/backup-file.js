// sec/backup-file.js — escribir una copia CIFRADA del historial en un archivo elegido por el usuario.
// Lo usan «Exportar copia» (ui/backup-ui.js) y el paso d) de la activación del cifrado (sec/setup.js).
import { $t } from '../i18n.js';
import { makeBackup, backupToJSON, backupFileName, encryptBackupText, decryptBackup } from '../v3/backup.js';
import { getCryptoMeta, isConfigured, getKeys } from './keys.js';

// Diálogo «Guardar como». Llamarlo lo PRIMERO dentro del clic (necesita la activación del usuario).
// Devuelve el archivo elegido o null si se cancela.
export async function pickBackupFile(suggestedName = backupFileName()) {
  if (!self.showSaveFilePicker) throw new Error($t('este navegador no deja elegir dónde guardar; no se ha exportado nada.'));
  try {
    return await showSaveFilePicker({
      id: 'infinite-history-copias',            // recuerda la última carpeta elegida
      suggestedName,
      types: [{ description: $t('Copia cifrada de Infinite History'), accept: { 'application/json': ['.json'] } }],
    });
  } catch (e) {
    if (e && e.name === 'AbortError') return null;
    throw e;
  }
}

// Cifra la copia del modelo con la DEK desbloqueada, comprueba que se descifra igual y la escribe.
export async function writeEncryptedBackup(handle, model) {
  const meta = await getCryptoMeta({ fresh: true });
  const keys = await getKeys();
  if (!isConfigured(meta) || !keys) throw new Error($t('el historial está bloqueado o sin cifrado configurado.'));
  const appVersion = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest().version : '';
  const b = makeBackup(model, { appVersion });
  const plain = backupToJSON(b);
  const text = await encryptBackupText(plain, keys.dek, meta);
  const back = await decryptBackup(JSON.parse(text), { dek: keys.dek });
  if (back !== plain) throw new Error($t('la copia cifrada no se ha podido comprobar; no se da por buena.'));
  const w = await handle.createWritable();
  try { await w.write(text); await w.close(); }
  catch (e) { try { await w.abort(); } catch { /* nada */ } throw e; }
  return { counts: b.counts, bytes: text.length };
}
