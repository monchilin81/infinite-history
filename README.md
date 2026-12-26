<p align="center">
  <img src="docs/img/icono.svg" width="96" height="96" alt="">
</p>

<h1 align="center">Infinite History</h1>

<p align="center">
  Your browser history, encrypted on your device.<br>
  Let the browser delete its copy. Keep yours, where infostealers can't read it.
</p>

<p align="center">
  <a href="https://github.com/monchilin81/infinite-history/releases/latest/download/infinite-history.zip"><b>Download</b></a> ·
  <a href="https://monchilin81.github.io/infinite-history/">Website</a> ·
  <a href="README.es.md">Español</a>
</p>

<p align="center">
  <picture><source srcset="docs/img/significado-en-oscuro.png" media="(prefers-color-scheme: dark)"><img src="docs/img/significado-en-claro.png" width="720" alt="Searching for green lights in the sky finds pages about auroras"></picture>
</p>

<p align="center"><sub>“Green lights in the sky” finds the pages about auroras. None of those words are in the titles.</sub></p>

## Why

Infostealers are malware that copy your browser's files. Your history is one of those files, and it isn't encrypted: [known families such as Vidar](https://attack.mitre.org/techniques/T1217/) take it. Brave can now keep history forever, but that only makes the unencrypted file bigger.

Infinite History splits the two:

| | Your browser | Infinite History |
| --- | --- | --- |
| **Keeps** | The last week, then deletes it | Everything |
| **On disk** | Not encrypted | AES-256-GCM |
| **If someone copies the files** | They read your last week | They get unreadable data |

You unlock it with Touch ID or a recovery password. It locks itself when your screen locks or after 30 minutes without use, and it keeps saving visits, encrypted, while locked.

## What it does

- **Encrypts everything it stores**: addresses, titles, dates, search index and backups.
- **Doesn't depend on the browser's history.** Delete it there and it stays here.
- **Search** by words, by date (*last summer*, *on Mondays at night*) or by meaning: describe the page.
- **Context**: how you got to a page, and what you opened before and after.
- **Statistics** by day, hour and site.

In English and Spanish. It follows your browser's language.

## Install

1. [Download the zip](https://github.com/monchilin81/infinite-history/releases/latest/download/infinite-history.zip) and unzip it into a folder you'll keep. **Don't move or delete that folder**: Brave runs the extension from it. You can delete the zip.
2. Open `brave://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `infinite-history` folder.
4. **Turn on encryption**: open the extension from its icon, go to **Security** and follow the steps. Until you do, history is stored unencrypted, like the browser's.
5. In **Security**, click **Check now**. When it finishes, set *Settings → Privacy and security → Local history retention* to **1 week** in Brave.

Open it from its icon, or with `⌘⇧H` / `Ctrl+Shift+H`.

> [!WARNING]
> Removing the extension deletes the history it has saved. Export a backup first.

### Move your history to another computer

Each computer keeps its own history. There is no sync, but you can carry it over:

1. On the old computer, open **Security** and turn on encryption. Save the recovery password: you'll need it.
2. On the search page, click **Export backup** and copy that file to the new computer.
3. Install the extension there, click **Import backup**, choose the file and enter the recovery password.

Importing merges: nothing is deleted or duplicated, so you can repeat it whenever you like. Encryption is turned on separately on each computer.

### Update

Download the new zip, replace the files inside the same folder and press the reload button in `brave://extensions`. Your history stays. Don't remove the extension.

### Search by meaning (optional)

In the extension's folder, download the model once (about 200 MB):

```sh
bash tools/fetch-deps.sh
```

Reload the extension, search for something, click **Turn on search by meaning**, then **1. Load model** and **3. Build index**.

## What it protects, and what it doesn't

**It protects** the history at rest: if malware or a person copies your browser profile while the extension is locked, they can't read it without your Touch ID or your recovery password.

**It doesn't protect:**

- Against malware that is running while you have it unlocked, or a keylogger that captures your recovery password. It isn't an antivirus.
- What your browser still keeps: the last week of history, open tabs, cache, cookies and passwords.
- Copies of your history that were stolen or synced before.

The encryption hasn't had an external audit. It has been used with Touch ID on a Mac, not with Windows Hello.

**Nothing leaves your computer.** No account, no analytics, no servers. The security policy only allows connections to the extension's own files. Login tokens, signatures and one-time codes are removed from links before saving. It never deletes anything from your browser's history, that's Brave's own setting.

## Develop

Plain JavaScript, no build step. Code and comments are in Spanish. The English texts are in `i18n-en.js`.

```sh
git clone https://github.com/monchilin81/infinite-history
cd infinite-history
bash tools/fetch-deps.sh                    # libraries (needs npm) and model
node tools/demo-export.mjs > demo.json      # made-up history for the tests
TZ=Europe/Madrid node tools/test-crypto.mjs demo.json
```

| Folder | What's in it |
| --- | --- |
| `v3/` | Storage, backups and link cleaning |
| `search/` | Search engine and dates |
| `semantic/` | Search by meaning ([EmbeddingGemma](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX) with [Transformers.js](https://github.com/huggingface/transformers.js)) |
| `sec/` | Encryption and unlocking |
| `ui/` | Interface |
| `docs/` | Website, generated by `tools/web.py` |

## License

[MIT](LICENSE) © Damián Vidal. The model isn't included and has its own [terms](https://ai.google.dev/gemma/terms).
