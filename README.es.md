<p align="center">
  <img src="docs/img/icono.svg" width="96" height="96" alt="">
</p>

<h1 align="center">Infinite History</h1>

<p align="center">
  Tu historial, cifrado en tu dispositivo.<br>
  Deja que el navegador borre el suyo. Quédate con el tuyo, donde los infostealers no pueden leerlo.
</p>

<p align="center">
  <a href="https://github.com/monchilin81/infinite-history/releases/latest/download/infinite-history.zip"><b>Descargar</b></a> ·
  <a href="https://monchilin81.github.io/infinite-history/es/">Web</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <picture><source srcset="docs/img/significado-oscuro.png" media="(prefers-color-scheme: dark)"><img src="docs/img/significado-claro.png" width="720" alt="Buscar luces verdes en el cielo encuentra páginas sobre auroras"></picture>
</p>

<p align="center"><sub>«Luces verdes en el cielo» encuentra las páginas de auroras. Ninguna de esas palabras está en los títulos.</sub></p>

## Por qué

Los infostealers son virus que copian los archivos de tu navegador. Tu historial es uno de ellos, y no está cifrado: [familias conocidas como Vidar](https://attack.mitre.org/techniques/T1217/) se lo llevan. Brave ya permite guardar el historial para siempre, pero eso solo hace más grande el archivo sin cifrar.

Infinite History separa las dos cosas:

| | Tu navegador | Infinite History |
| --- | --- | --- |
| **Guarda** | La última semana, y luego la borra | Todo |
| **En el disco** | Sin cifrar | AES-256-GCM |
| **Si alguien copia los archivos** | Lee tu última semana | Se lleva datos ilegibles |

Se abre con Touch ID o con una contraseña de recuperación. Se bloquea sola al bloquear la pantalla o tras 30 minutos sin usarla, y mientras está bloqueada sigue guardando las visitas, cifradas.

## Qué hace

- **Cifra todo lo que guarda**: direcciones, títulos, fechas, índice de búsqueda y copias.
- **No depende del historial del navegador.** Si lo borras allí, aquí se queda.
- **Busca** por palabras, por fecha (*el verano pasado*, *los lunes por la noche*) o por significado: describe la página.
- **Contexto**: cómo llegaste a una página, y qué abriste antes y después.
- **Estadísticas** por día, hora y web.

En español y en inglés, según el idioma de tu navegador.

## Instalarla

1. [Descarga el zip](https://github.com/monchilin81/infinite-history/releases/latest/download/infinite-history.zip) y descomprímelo en una carpeta fija. **No muevas ni borres esa carpeta**: Brave usa la extensión desde ahí. El zip sí lo puedes borrar.
2. Abre `brave://extensions` y activa el **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige la carpeta `infinite-history`.
4. **Activa el cifrado**: abre la extensión desde su icono, entra en **Seguridad** y sigue los pasos. Hasta entonces, el historial se guarda sin cifrar, como el del navegador.
5. En **Seguridad**, pulsa **Comprobar ahora**. Cuando termine, pon en Brave *Ajustes → Privacidad y seguridad → Retención del historial local* en **1 semana**.

Se abre desde su icono, o con `⌘⇧H` / `Ctrl+Shift+H`.

> [!WARNING]
> Si quitas la extensión, se borra el historial que ha guardado. Exporta antes una copia.

### Llevar tu historial a otro ordenador

Cada ordenador guarda su propio historial. No se sincronizan, pero puedes llevártelo:

1. En el ordenador antiguo, entra en **Seguridad** y activa el cifrado. Guarda la contraseña de recuperación, te hará falta.
2. En el buscador, pulsa **Exportar copia** y pasa ese archivo al ordenador nuevo.
3. Instala allí la extensión, pulsa **Importar copia**, elige el archivo y escribe la contraseña de recuperación.

Al importar se fusiona: no se borra ni se duplica nada, así que puedes repetirlo cuando quieras. El cifrado se activa aparte en cada ordenador.

### Actualizarla

Descarga el zip nuevo, sustituye los archivos dentro de la misma carpeta y pulsa el botón de recargar en `brave://extensions`. Tu historial se queda. No quites la extensión.

### Búsqueda por significado (opcional)

En la carpeta de la extensión, descarga el modelo una vez (unos 200 MB):

```sh
bash tools/fetch-deps.sh
```

Recarga la extensión, busca algo, pulsa **Activar búsqueda por significado** y luego **1. Cargar modelo** y **3. Construir índice**.

## Qué protege y qué no

**Protege** el historial guardado: si un virus o una persona copia tu perfil del navegador con la extensión bloqueada, no puede leerlo sin tu Touch ID o tu contraseña de recuperación.

**No protege:**

- De un virus que esté activo mientras la tienes desbloqueada, ni de un keylogger que capture tu contraseña de recuperación. No es un antivirus.
- Lo que tu navegador aún conserva: la última semana de historial, pestañas abiertas, caché, cookies y contraseñas.
- Las copias de tu historial que ya se robaran o sincronizaran antes.

El cifrado no ha pasado una auditoría externa. Se ha usado con Touch ID en un Mac, no con Windows Hello.

**Nada sale de tu ordenador.** Sin cuenta, sin analítica y sin servidores. La política de seguridad solo permite conexiones a los propios archivos de la extensión. Antes de guardar un enlace se le quitan tokens de acceso, firmas y códigos de un solo uso. Nunca borra nada del historial de tu navegador, eso lo hace el ajuste de Brave.

## Desarrollo

JavaScript sin compilar. El código y los comentarios están en español. Los textos en inglés están en `i18n-en.js`.

```sh
git clone https://github.com/monchilin81/infinite-history
cd infinite-history
bash tools/fetch-deps.sh                    # librerías (necesita npm) y modelo
node tools/demo-export.mjs > demo.json      # historial inventado para las pruebas
TZ=Europe/Madrid node tools/test-crypto.mjs demo.json
```

| Carpeta | Qué hay |
| --- | --- |
| `v3/` | Almacenamiento, copias y limpieza de enlaces |
| `search/` | Buscador y fechas |
| `semantic/` | Búsqueda por significado ([EmbeddingGemma](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX) con [Transformers.js](https://github.com/huggingface/transformers.js)) |
| `sec/` | Cifrado y desbloqueo |
| `ui/` | Interfaz |
| `docs/` | Web, generada por `tools/web.py` |

## Licencia

[MIT](LICENSE) © Damián Vidal. El modelo no va incluido y tiene sus propias [condiciones](https://ai.google.dev/gemma/terms).
