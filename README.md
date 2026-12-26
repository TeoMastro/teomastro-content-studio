# teomastro content studio

An open source desktop studio for video creators, built with Rust, Tauri 2 and browser-native JavaScript modules. Media processing runs on your computer.

**Today:** import recordings, clean up pauses, fillers and retakes, edit on a timeline, ask an AI assistant about a cut, and export an MP4.

**Planned:** grow into a content harness that covers the steps around the edit too, starting with thumbnails. These features are not in the app yet.

There are no prebuilt downloads yet, so [build it from source](#build-from-source). Run the app from inside the repository so it can find the Python environment. The executable embeds the UI. FFmpeg, Python and the speech model are separate dependencies.

## Try it

1. Open teomastro content studio. It automatically checks your Codex login on first launch and remembers your chosen provider. Use the top-right assistant button to switch to Claude Code, recheck a session or select **Continue without AI**. Local mode stays selected across restarts.
2. Choose **Import video** for the first H.264/AAC MP4. Use **Add clip** for each subsequent recording. Import starts a new timeline. Append keeps the current cuts and adds the new recording at the end. Use **Create first cut** again to refresh the transcript across clips.
3. Choose **Ελληνικά**, **Auto-detect** or **English** in Cleanup. Greek is the default. Set the minimum pause length, then click **Create first cut**. Local voice detection finds pauses independently of Whisper. The default Tight setting finds pauses from 300 ms and leaves 70 ms after speech and 35 ms before the next phrase. The 0.5 s setting uses the same margins. Longer thresholds leave 180 ms on each side. Turn off fillers and retakes to analyze pauses alone. With retakes enabled, the app looks for a greeting in the first 45 seconds and favors the later opening if it detects a restart. Greek hesitation detection calibrates to isolated sustained vowels in each recording, with a pooled fallback for short clips. Short restarts are checked against speech boundaries. With previously analyzed projects, run Create first cut again to use the new analysis on the current timeline. Local suggestions remain when an assistant adds more edits. **Transcript → Download Whisper base** authorizes a model download if missing and starts transcription. Closing cancels unfinished work.
4. Compare **Before** and **After**, adjust start and end in seconds, then apply or skip. **Play draft** previews all pending proposals. After removing a range, scroll down in Cleanup to restore speech at a join. Review suggestions carefully. Whisper can omit or mishear fillers.
5. Drag across the waveform, or click a word to select it. **Ask AI** includes the selected transcript, three seconds of neighboring speech, nearby removed text and the last exchange. Without a range it targets five seconds either side of the playhead. The assistant suggests edits for review.
6. **Save as** writes a local .splice file with transcript, applied cuts, pending suggestions and undo history. Open projects with **Open** or drag a .splice file onto the executable in Explorer. teomastro content studio remembers original MP4 paths in sources.local.json next to the executable. Keep this file private. The app checks filename, size and duration and prompts for missing or ambiguous originals in timeline order. Autosave uses local webview storage and is replaced on a new import. **Export MP4** opens the YouTube SDR settings. Match the first recording or select 720p, 1080p, 1440p or 2160p. Aspect ratio is preserved and the first recording sets the frame rate. Upscaling increases pixel dimensions without recovering lost detail. The app probes NVENC locally, defaults to it when available and remembers your chosen encoder. Software x264 is available on CPU. The output uses fast-start MP4, H.264 High with variable bitrate and stereo AAC-LC at 48 kHz. The default Smaller file preset targets 20 Mbps at 4K30 or 30 Mbps at 4K60. High Quality 4K uses 60/72 Mbps and YouTube 1080p uses 16/20 Mbps (target/maximum). Adjust either value or AAC bitrate for a custom preset. Estimated size uses the target and timeline duration. NVENC handles video encoding while filters and audio run on CPU. See [YouTube upload guidance](https://support.google.com/youtube/answer/1722171).
7. After transcribing, **Transcript → Download captions** saves YouTube SBV captions as .sbv or .txt. Times follow the edited timeline, so download them after your last cut. Whisper can mishear words, so check the text before publishing.

The app embeds [the dialogue editing skill](skills/splice-dialogue/SKILL.md) and supplies it to both CLIs as instructions. No global installation is needed. The assistant receives timed text and edit context. It can suggest cuts or restorations but cannot operate the timeline directly.

| Key | Action |
| --- | --- |
| Space | Play or pause |
| I / O | Mark selection start / end |
| S | Split |
| Ctrl+C / X / V | Copy, cut, insert at playhead |
| Delete | Ripple delete |
| Ctrl+Z / Y | Undo / redo |
| Ctrl+S | Save project as |
| Escape | Clear selection |

## Build from source

Install FFmpeg and ffprobe on PATH, with libx264 and AAC encoding. Windows needs WebView2 and Windows PowerShell. Linux needs Zenity, WebKitGTK 4.1 and GStreamer H.264/AAC playback support. Building from source needs stable Rust and the [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/). No frontend build or npm install is required.

For speech recognition, use Python 3.12. Run these commands in the repository root.

Windows PowerShell:

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
cargo build --locked
.\target\debug\teomastro-content-studio.exe
```

Ubuntu 24.04 with Rust installed:

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev zenity ffmpeg gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-plugins-bad python3-venv
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
cargo build --locked --release
./target/release/teomastro-content-studio
```

## Optional assistant

Use **one** CLI from the same OS user account as the editor. No terminal window needs to stay open.

- Codex: `codex login` with ChatGPT, then `codex login status`.
- Claude Code: `claude auth login` with your Claude subscription, then `claude auth status --text`.

Restart the editor after installing a CLI. The app looks for native executables on PATH, the Windows x64 Codex npm package and ~/.local/bin. API keys and provider overrides in your environment are ignored, so the CLI uses its own login. Unknown authentication methods and API-key logins are rejected. The app never edits CLI settings. Disconnect with **Continue without AI**. Account limits, overages and provider rules still apply.

In connected mode Create first cut sends the transcript in three-minute sections. Both integrations run an installed CLI in a temporary working directory with tool restrictions. Treat the CLI and its installation as trusted software. Media processing stays local. Project files, autosave, temporary files and provider logs may contain sensitive text. Live plan use and distribution eligibility need verification before release.

## Tests

- `cargo test --locked` exercises FFmpeg export, byte-range serving, audio/video duration and assistant validation.
- `node --test tests/edit.test.mjs` covers the edit model.
- `python tests/fixture.py` generates the synthetic sample using FFmpeg with flite. Then `cargo test --locked -- --include-ignored` also exercises the cached model and installed CLI status checks.
- With Playwright installed and CHROME pointing to an H.264-capable Chrome executable, `node tests/ui.cjs` tests the browser UI with simulated Tauri commands and real video playback.
- `cargo run --features smoke` uses a hidden test window and writes .test/report.json when the WebView runs successfully. Rebuild without the feature for ordinary use.

## Current limits

Playback prepares the next cut on a second video decoder. Very short clips and slow storage can still cause delays. Dense chronological exports use a single pass per source. Reordered or pasted sequences can cost more to export. The detector skips isolated non-voice sounds in pauses. It cannot reliably identify coughs mixed with speech. Voice detection can flag intentional pauses, and sustained vowel detection can misidentify spoken words. Review before applying. Linux, clean-machine installation and live provider requests still need testing. Windows WebView2 did not complete startup in the restricted build environment. The browser test is separate from that native check.

## Contributing

Issues and pull requests are welcome. For a larger feature, open an issue first so the approach can be agreed. Run the tests above before sending a change, and do not commit recordings, `.splice` projects or `sources.local.json`, since they can contain private speech and file paths.

## License

The code is [MIT](LICENSE) licensed, © 2026 Theodoros Mastromanolis.

The teomastro name and logo are **not** covered by the MIT license, and all rights to them are reserved. If you publish your own version, use your own name and logo. See [TRADEMARKS.md](TRADEMARKS.md).

The bundled Inter and Urbanist fonts are under the SIL Open Font License 1.1. Their license texts are in [ui/fonts](ui/fonts). FFmpeg, Python packages, the speech model and the assistant CLIs are installed separately and have their own licenses.
