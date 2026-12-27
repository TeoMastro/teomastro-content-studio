<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="ui/logo-light.png" />
    <img src="ui/logo.png" alt="teomastro" height="90" />
  </picture>
</p>

<h1 align="center">content studio</h1>

<p align="center">Record, edit and export spoken videos, on your own computer.</p>

![The editor with two suggested cuts on the timeline](docs/screenshot.png)

teomastro content studio is a free, open source desktop app for people who make tutorials and other spoken videos. It finds the pauses, filler words and retakes in your recording and suggests a first cut. You decide what stays.

It is made by Theodoros Mastromanolis, known as [teomastro](https://teomastro.com).

## What it does

- **Records** your screen, camera and microphone together.
- **Suggests a first cut** by finding pauses, fillers and repeated takes, in Greek or English.
- **Edits on a timeline**, where you can preview, change or undo every cut.
- **Takes requests** through Codex, Claude or any chat assistant you use. This is optional.
- **Exports** an MP4 and captions, ready for YouTube.

Each video gets its own project folder with its recordings, exports and captions.

## What to expect

- This is an early version. You build it from source, as there are no downloads yet.
- Windows is the main platform. Editing should also work on Linux, but it is less tested, and recording is Windows only.
- Your videos never leave your computer. If you connect an assistant, it receives transcript text when you ask for edits.
- Suggestions can be wrong, so review them before you export.
- Next steps are thumbnails, titles and descriptions, saved in the same project folder.

## Quick start

On Windows, install [Rust](https://rustup.rs) with the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), Python 3.12, and FFmpeg 7.1 or newer on your PATH. Then run this in the project folder:

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
cargo build --locked --release
.\target\release\teomastro-content-studio.exe
```

Keep the app inside the project folder so it can find Python. For Linux, shortcuts and tips, see the [guide](docs/guide.md).

## Contributing

Issues and pull requests are welcome. For a larger feature, open an issue first so we can agree on the approach. [AGENTS.md](AGENTS.md) explains the code and the checks to run, for people and coding agents.

## License

The code is [MIT](LICENSE) licensed, © 2026 Theodoros Mastromanolis.

The teomastro name and logo are **not** covered by the MIT license, and all rights to them are reserved. If you publish your own version, use your own name and logo. See [TRADEMARKS.md](TRADEMARKS.md).

The bundled Inter and Urbanist fonts use the [SIL Open Font License](ui/fonts).
