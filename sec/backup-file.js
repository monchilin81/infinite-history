// sec/backup-file.js — escribir una copia CIFRADA del historial en un archivo elegido por el usuario.
// Lo usan «Exportar copia» (ui/backup-ui.js) y el paso d) de la activación del cifrado (sec/setup.js).
import { $t } from '../i18n.js';
import { makeBackup, backupToJSON, backupFileName, encryptBackupText, decryptBackup } from '../v3/backup.js';
import { getCryptoMeta, isConfigured, getKeys } from './keys.js';

// Diálogo «Guardar como». Llamarlo lo PRIMERO dentro del clic (necesita la activación del usuario).
// Devuelve el archivo elegido o null si se cancela. Brave trae ese diálogo apagado de fábrica
// (brave://flags/#file-system-access-api): sin él, la copia se guarda como una descarga normal ({ download: true }).
export async function pickBackupFile(suggestedName = backupFileName()) {
  if (!self.showSaveFilePicker) return { name: suggestedName, download: true };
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

// Descarga normal del navegador. La página no puede saber si ha llegado al disco (se puede cancelar): quien
// necesite estar seguro tiene que pedir el archivo y compararlo con isSameBackup.
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 600000);      // con «preguntar dónde guardar», la descarga espera al usuario
}

const digest = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

// ¿Es este archivo exactamente la copia que se acaba de descargar?
export async function isSameBackup(file, expected) {
  const got = await digest(await file.text());
  return got.length === expected.length && got.every((b, i) => b === expected[i]);
}

// Cifra la copia del modelo con la DEK desbloqueada, comprueba que se descifra igual y la escribe (o la descarga:
// entonces devuelve también su huella, «sha»).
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
  if (handle.download) {
    const sha = await digest(text);
    download(handle.name, text);
    return { counts: b.counts, bytes: text.length, downloaded: true, sha };
  }
  const w = await handle.createWritable();
  try { await w.write(text); await w.close(); }
  catch (e) { try { await w.abort(); } catch { /* nada */ } throw e; }
  return { counts: b.counts, bytes: text.length };
}
