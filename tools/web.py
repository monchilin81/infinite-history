#!/usr/bin/env python3
"""Genera docs/index.html (inglés) y docs/es/index.html (español) desde una sola plantilla.
Uso: python3 tools/web.py   (los textos están en EN y ES, abajo; se cambian ahí, nunca en los .html)."""
from pathlib import Path

REPO = "https://github.com/monchilin81/infinite-history"
WEB = "https://monchilin81.github.io/infinite-history/"
ZIP = f"{REPO}/releases/latest/download/infinite-history.zip"
DOCS = Path(__file__).resolve().parent.parent / "docs"

def icono(trazos, clase="ico"):
    return (f'<svg class="{clase}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
            f'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{trazos}</svg>')

GUARDAR = icono('<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.500h4.500M12 8v4.500l3 2"/>', "ico grande")
LUPA = icono('<circle cx="11" cy="11" r="6.500"/><path d="M20 20l-4.300-4.300"/>', "ico grande")
VOLVER = icono('<path d="M5 6h14M5 12h9M5 18h5M16 15l3 3-3 3"/>', "ico grande")
BARRAS = icono('<path d="M6 20v-7M12 20V5M18 20v-9"/>', "ico peq")
CANDADO = icono('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', "ico peq")
LIMPIAR = icono('<path d="M9 15l6-6M10.500 6.500l1-1a4.200 4.200 0 0 1 6 6l-1 1M13.500 17.500l-1 1a4.200 4.200 0 0 1-6-6l1-1"/>', "ico peq")
TECLA = icono('<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M8 14h8"/>', "ico peq")

def tiempo(t):
    return f'''<figure class="tiempo">
  <svg viewBox="0 0 672 190" role="img" aria-label="{t["g_desc"]}">
    <text class="t-etq" x="0" y="18">{t["g_nav"]}</text>
    <rect class="t-perdido" x="1" y="31" width="498" height="26" rx="8"/>
    <rect class="t-nav" x="508" y="30" width="164" height="28" rx="8"/>
    <text class="t-nota" x="250" y="49" text-anchor="middle">{t["g_borrado"]}</text>
    <text class="t-etq" x="0" y="106">Infinite History</text>
    <rect class="t-ext" x="0" y="118" width="672" height="28" rx="8"/>
    <text class="t-nota" x="0" y="178">{t["g_ini"]}</text>
    <text class="t-nota" x="508" y="178">{t["g_90"]}</text>
    <text class="t-nota" x="672" y="178" text-anchor="end">{t["g_hoy"]}</text>
  </svg>
</figure>'''

def captura(raiz, nombre, alt, w, h):
    return (f'<picture><source srcset="{raiz}img/{nombre}-oscuro.png" media="(prefers-color-scheme: dark)">'
            f'<img src="{raiz}img/{nombre}-claro.png" alt="{alt}" width="{w}" height="{h}"></picture>')

def pagina(t, raiz):
    img = f"{raiz}img/"
    pasos = "\n".join(
        f'      <li><div class="paso-ico">{ico}</div><span class="num">{i}</span><h3>{a}</h3><p>{b}</p></li>'
        for i, (ico, (a, b)) in enumerate(zip([GUARDAR, LUPA, VOLVER], t["pasos"]), 1))
    extras = "\n".join(f"      <li>{ico}{x}</li>" for ico, x in zip([BARRAS, CANDADO, LIMPIAR, TECLA], t["extras"]))
    instalar = "\n".join(f"      <li>{p}</li>" for p in t["instalar"])
    estrella = f'<a class="boton" href="{REPO}">★ {t["estrella"]} <span class="cuenta" data-estrellas></span></a>'
    es = t["lang"] == "es"
    return f'''<!doctype html>
<html lang="{t["lang"]}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{t["titulo"]}</title>
  <meta name="description" content="{t["descripcion"]}">
  <link rel="icon" href="{img}favicon.png">
  <link rel="canonical" href="{WEB}{"es/" if es else ""}">
  <link rel="alternate" hreflang="en" href="{WEB}">
  <link rel="alternate" hreflang="es" href="{WEB}es/">
  <link rel="stylesheet" href="{raiz}estilo.css">
  <meta property="og:title" content="Infinite History">
  <meta property="og:description" content="{t["og"]}">
  <meta property="og:image" content="{WEB}img/significado{t["img"]}-claro.png">
</head>
<body>
<div class="envoltura">
  <header>
    <a class="marca" href="./"><img src="{img}icono.svg" alt="">Infinite History</a>
    <nav>
      <a href="{t["otro_href"]}" lang="{t["otro_lang"]}" hreflang="{t["otro_lang"]}">{t["otro"]}</a>
      <a href="{REPO}">GitHub</a>
    </nav>
  </header>

  <main>
    <div class="portada">
      <img class="icono" src="{img}icono.svg" alt="">
      <h1>{t["h1"]}</h1>
      <p class="entrada">{t["entrada"]}</p>
      <div class="botones">
        <a class="boton principal" href="{ZIP}">{t["descargar"]}</a>
        {estrella}
      </div>
      <p class="nota">{t["nota"]}</p>
    </div>
  </main>
</div>

<div class="captura">
  {captura(raiz, "significado" + t["img"], t["alt1"], 860, 410)}
  <p>{t["pie1"]}</p>
</div>

<div class="envoltura">
  <section>
    <h2>{t["h_por_que"]}</h2>
    <p>{t["por_que"]}</p>
{tiempo(t)}
    <p class="aviso">{t["por_que_2"]}</p>
  </section>

  <section>
    <h2>{t["h_que"]}</h2>
    <ol class="pasos-visuales">
{pasos}
    </ol>
    <ul class="extras">
{extras}
    </ul>
    <div class="galeria">
      <figure>{captura(raiz, "fechas" + t["img"], t["alt2"], 860, 545)}<figcaption>{t["alt2"]}</figcaption></figure>
      <figure>{captura(raiz, "estadisticas" + t["img"], t["alt3"], 900, 560)}<figcaption>{t["alt3"]}</figcaption></figure>
    </div>
  </section>

  <section>
    <h2>{t["h_privada"]}</h2>
    <p>{t["privada"]}</p>
    <p>{t["privada_2"]}</p>
  </section>

  <section>
    <h2>{t["h_instalar"]}</h2>
    <ol class="pasos">
{instalar}
    </ol>
    <p class="aviso" style="margin-top:14px">{t["instalar_nota"]}</p>
    <h3>{t["h_otro"]}</h3>
    <p>{t["otro_eq"]}</p>
    <h3>{t["h_sig"]}</h3>
    <p>{t["sig"]}</p>
    <pre><code>bash tools/fetch-deps.sh</code></pre>
    <p>{t["sig_2"]}</p>
  </section>

  <section>
    <h2>{t["h_open"]}</h2>
    <p>{t["open"]}</p>
    <div class="botones">{estrella}</div>
  </section>
</div>

<footer>
  <div class="envoltura">{t["pie"]}</div>
</footer>
<script src="{raiz}estrellas.js" defer></script>
</body>
</html>
'''

EN = dict(
    lang="en", img="-en", otro="Español", otro_href="es/", otro_lang="es",
    titulo="Infinite History: browser history that never expires",
    descripcion="Free, open-source extension for Brave that keeps your browsing history past the 90-day limit and lets you search it by words, dates or meaning. Everything stays on your computer.",
    og="Keep your browsing history past 90 days, and find any page again. Free, open source, local.",
    h1="History that never expires.",
    entrada="Your browser forgets every page after 90 days. Infinite History keeps them, and finds them again even when you don't remember the title.",
    descargar="Download", estrella="Star on GitHub", nota="For Brave · Free · MIT license · English and Spanish",
    alt1="Searching “green lights in the sky” finds pages about auroras",
    pie1="“Green lights in the sky” finds the pages about auroras. None of those words are in the titles.",
    h_por_que="Why it exists",
    por_que="Brave and the other Chromium browsers delete your history after 90 days. The article you read in spring is gone by autumn. And before that, you still have to remember the right words to find it.",
    g_desc="The browser keeps the last 90 days. Infinite History keeps everything from the day you install it.",
    g_nav="Your browser", g_borrado="deleted", g_ini="installed", g_90="90 days ago", g_hoy="today",
    por_que_2="On the first run it also saves whatever your browser still remembers. Anything already deleted can't be recovered.",
    h_que="What it does",
    pasos=[("Keeps every visit", "With its real date and time, and how you got there. Nothing to do on your side."),
           ("Finds it your way", "By words, even with typos. By date: “yesterday”, “last summer”. Or by describing it."),
           ("Gives you the context", "What you opened right before and right after, and every day you went back.")],
    extras=["Statistics by day, hour and site", "Optional encryption with Touch ID", "Login tokens removed from links", "⌘⇧H or Ctrl+Shift+H to search"],
    alt2="Dates the way you'd say them: “wikipedia 7 months ago”.", alt3="Statistics: your year at a glance.",
    h_privada="Private by design",
    privada="Everything stays on your computer. No account, no analytics, no servers. The extension's security policy blocks it from connecting to anything outside itself, and search by meaning runs on your own machine.",
    privada_2="You can encrypt your history with Touch ID and a recovery password. It's off until you turn it on in <em>Security</em>. Until then it's stored unencrypted in your browser profile, like your normal history.",
    h_instalar="Install",
    instalar=[f'<a href="{ZIP}">Download the zip</a> and unzip it somewhere you won\'t move it.',
              "Open <code>brave://extensions</code> and turn on <strong>Developer mode</strong>.",
              "Click <strong>Load unpacked</strong> and choose the <code>infinite-history</code> folder."],
    instalar_nota="Removing the extension deletes the history it has saved. Export a backup first. It also ran in Chrome for Testing, but it's made for Brave.",
    h_otro="On another computer",
    otro_eq="Install it there the same way. To bring your history along, turn on encryption in <em>Security</em>, click <em>Export backup</em>, and open that file on the other computer with <em>Import backup</em> and your recovery password. Each computer keeps its own history, there is no sync.",
    h_sig="Search by meaning (optional)",
    sig="It uses EmbeddingGemma, a small language model that runs on your computer. Download it once, about 200 MB, by running this in the extension's folder:",
    sig_2="Reload the extension, search for something, click <em>Turn on search by meaning</em>, then <em>1. Load model</em> and <em>3. Build index</em>.",
    h_open="Free and open source",
    open="Infinite History is free and MIT licensed. If it saves you a page, a star helps other people find it.",
    pie='Made by Monchilin (<a href="https://www.damianvidalc.com">damianvidalc.com</a>), a biomedical engineering student. The screenshots use made-up history.',
)

ES = dict(
    lang="es", img="", otro="English", otro_href="../", otro_lang="en",
    titulo="Infinite History: el historial del navegador que no caduca",
    descripcion="Extensión gratis y open source para Brave que guarda tu historial más allá de los 90 días y te deja buscar por palabras, fechas o significado. Todo se queda en tu ordenador.",
    og="Guarda tu historial más allá de 90 días y vuelve a encontrar cualquier página. Gratis, open source y local.",
    h1="El historial que no caduca.",
    entrada="Tu navegador olvida cada página a los 90 días. Infinite History las guarda, y las encuentra aunque no te acuerdes del título.",
    descargar="Descargar", estrella="Dale una estrella", nota="Para Brave · Gratis · Licencia MIT · Español e inglés",
    alt1="Buscar «luces verdes en el cielo» encuentra páginas sobre auroras",
    pie1="«Luces verdes en el cielo» encuentra las páginas de auroras. Ninguna de esas palabras está en los títulos.",
    h_por_que="Por qué existe",
    por_que="Brave y los demás navegadores Chromium borran tu historial a los 90 días. El artículo que leíste en primavera ya no está en otoño. Y antes de eso, tienes que acordarte de las palabras justas para encontrarlo.",
    g_desc="El navegador guarda los últimos 90 días. Infinite History guarda todo desde el día en que la instalas.",
    g_nav="Tu navegador", g_borrado="borrado", g_ini="instalación", g_90="hace 90 días", g_hoy="hoy",
    por_que_2="La primera vez guarda también lo que tu navegador aún recuerde. Lo que ya se borró no se puede recuperar.",
    h_que="Qué hace",
    pasos=[("Guarda cada visita", "Con su fecha y hora reales, y cómo llegaste. Tú no tienes que hacer nada."),
           ("La encuentra a tu manera", "Por palabras, aunque te equivoques al escribir. Por fecha: «ayer», «el verano pasado». O describiéndola."),
           ("Te da el contexto", "Qué abriste justo antes y justo después, y cada día que volviste.")],
    extras=["Estadísticas por día, hora y web", "Cifrado opcional con Touch ID", "Quita los tokens de acceso de los enlaces", "⌘⇧H o Ctrl+Shift+H para buscar"],
    alt2="Fechas como las dirías: «wikipedia hace 7 meses».", alt3="Estadísticas: tu año de un vistazo.",
    h_privada="Privada de verdad",
    privada="Todo se queda en tu ordenador. Sin cuenta, sin analítica y sin servidores. La política de seguridad de la extensión le impide conectarse a nada de fuera, y la búsqueda por significado se calcula en tu propio equipo.",
    privada_2="Puedes cifrar el historial con Touch ID y una contraseña de recuperación. Viene apagado hasta que lo actives en <em>Seguridad</em>. Mientras tanto se guarda sin cifrar en el perfil del navegador, como tu historial normal.",
    h_instalar="Instalarla",
    instalar=[f'<a href="{ZIP}">Descarga el zip</a> y descomprímelo en una carpeta que no vayas a mover.',
              "Abre <code>brave://extensions</code> y activa el <strong>Modo de desarrollador</strong>.",
              "Pulsa <strong>Cargar descomprimida</strong> y elige la carpeta <code>infinite-history</code>."],
    instalar_nota="Si quitas la extensión, se borra el historial que ha guardado. Exporta antes una copia. También ha funcionado en Chrome for Testing, pero está hecha para Brave.",
    h_otro="En otro ordenador",
    otro_eq="Se instala igual. Para llevarte tu historial, activa el cifrado en <em>Seguridad</em>, pulsa <em>Exportar copia</em> y abre ese archivo en el otro ordenador con <em>Importar copia</em> y tu contraseña de recuperación. Cada ordenador guarda su propio historial, no se sincronizan.",
    h_sig="Búsqueda por significado (opcional)",
    sig="Usa EmbeddingGemma, un modelo de lenguaje pequeño que funciona en tu ordenador. Se descarga una vez, unos 200 MB, ejecutando esto en la carpeta de la extensión:",
    sig_2="Recarga la extensión, busca algo, pulsa <em>Activar búsqueda por significado</em> y luego <em>1. Cargar modelo</em> y <em>3. Construir índice</em>.",
    h_open="Gratis y open source",
    open="Infinite History es gratis y tiene licencia MIT. Si te salva una página, una estrella ayuda a que la encuentre más gente.",
    pie='Hecha por Monchilin (<a href="https://www.damianvidalc.com">damianvidalc.com</a>), estudiante de Ingeniería Biomédica. Las capturas usan un historial inventado.',
)

(DOCS / "index.html").write_text(pagina(EN, ""), encoding="utf-8")
(DOCS / "es").mkdir(exist_ok=True)
(DOCS / "es" / "index.html").write_text(pagina(ES, "../"), encoding="utf-8")
print("ok: docs/index.html y docs/es/index.html")
