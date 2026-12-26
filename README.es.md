<p align="center">
  <img src="docs/img/icono.svg" width="96" height="96" alt="">
</p>

<h1 align="center">Infinite History</h1>

<p align="center">
  El historial que no caduca.<br>
  Extensión gratis y open source para Brave que guarda cada página más allá de los 90 días, y la vuelve a encontrar.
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

## Qué hace

- **Guarda cada visita** desde el día en que la instalas, más lo que tu navegador aún recuerde.
- **Busca por palabras**, aunque te equivoques al escribir, o con `"frase exacta"`, `-excluir` y `site:`.
- **Busca por fecha**: *ayer*, *el verano pasado*, *los lunes por la noche*.
- **Busca por significado**: describe la página. Es opcional y se calcula en tu ordenador.
- **Contexto**: cómo llegaste a una página, y qué abriste antes y después.
- **Estadísticas** por día, hora y web.

En español y en inglés, según el idioma de tu navegador.

## Instalarla

1. [Descarga el zip](https://github.com/monchilin81/infinite-history/releases/latest/download/infinite-history.zip) y descomprímelo en una carpeta que no vayas a mover.
2. Abre `brave://extensions` y activa el **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige la carpeta `infinite-history`.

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

## Privada de verdad

- **Nada sale de tu ordenador.** Sin cuenta, sin analítica y sin servidores. La política de seguridad de la extensión solo permite conexiones a sus propios archivos.
- **Los enlaces se limpian antes de guardarlos**: se quitan tokens de acceso, firmas y códigos de un solo uso.
- **El cifrado es opcional.** AES-256-GCM, se abre con Touch ID o con una contraseña de recuperación. Hasta que lo actives en *Seguridad*, el historial se guarda sin cifrar en el perfil del navegador, como tu historial normal.
- **Nunca borra nada del historial de tu navegador.** Solo lo lee.

El cifrado no ha pasado una auditoría externa. Se ha usado con Touch ID en un Mac, no con Windows Hello.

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
