# teomastro content studio

Desktop app for making spoken videos: record, edit, export. It is growing into a content harness, where each video is a project folder and every step reads from and writes to that folder.

Stack: Rust and Tauri 2, plain JavaScript modules, FFmpeg, and Python for speech. There is no frontend build and no npm install. The UI in `ui/` is embedded in the executable, so rebuild after changing it.

## Map

| Path | Role |
| --- | --- |
| `src/main.rs` | The window, and the commands the page can call |
| `src/process.rs` | Running and stopping FFmpeg and other programs |
| `src/media.rs` | Finding and reading videos, and the media server |
| `src/render.rs` | Building the FFmpeg graph for an export |
| `src/speech.rs`, `src/dialogs.rs` | Starting `speech.py`, and system file dialogs |
| `src/project.rs` | Project folders, where outputs go |
| `src/record.rs` | Screen, camera and microphone capture |
| `src/export.rs` | Export sizes, bitrates and encoder settings |
| `src/assistant.rs` | Codex and Claude CLIs, copy and paste mode |
| `speech.py` | Whisper transcription and pause detection |
| `ui/app.mjs` | Starts the interface |
| `ui/state.mjs` | The open project and other state the modules share |
| `ui/dom.mjs`, `ui/tauri.mjs` | Page helpers, and the bridge to Rust |
| `ui/jobs.mjs` | Long-running work, with progress and cancel |
| `ui/stages.mjs` | Switching steps, and starting a project |
| `ui/project.mjs` | Loading, checking and saving projects |
| `ui/record.mjs` | Record view |
| `ui/edit.mjs` | Pure timeline functions, no DOM |
| `ui/player.mjs`, `ui/timeline.mjs` | Playback, and drawing the timeline |
| `ui/commands.mjs`, `ui/cuts.mjs` | Edits, undo and shortcuts, and the cut inspector |
| `ui/cleanup.mjs`, `ui/review.mjs` | Transcription and first cut, and suggestion cards |
| `ui/assistant.mjs`, `ui/providers.mjs` | Asking an assistant, and the list of assistants |
| `ui/export.mjs` | Export dialog |
| `skills/dialogue-editing/` | Instructions the app gives to the editing assistant. Not for coding agents. |

## Project folders

```
<projects root>/<project name>/
  project.teomastro  timeline, transcript, suggestions, undo history (JSON)
  recordings/        <date time>.mp4, and "<date time> camera.mp4" with the camera alone
  exports/           finished videos
  captions/          .sbv files
```

- Times in `project.teomastro` are integer milliseconds. `clips` are `[start, end]` ranges in source time.
- Never modify or delete anything in `recordings/`.
- A new step gets its own output folder through `project::output`, which never replaces an existing file.
- The page may only name folders in `project::trusted`. Project files hold video names and sizes, never paths, because a project may come from someone else.

## Adding a step

1. Add a tab in `#rail` and a view in `ui/index.html`, with its logic in its own `ui/<step>.mjs`.
2. Add the command in Rust. Pass `folder` and write to `project::output(folder, "<step>", ext)`.
3. Add a stage to the workflow in `tests/ui.cjs`.

Add steps one at a time, when asked for. Do not add placeholder tabs.

## Recording pipeline

Read the comment at the top of `src/record.rs` before changing it. These were measured, and the obvious alternatives fail:

- The screen grabber is its own process. In one process, FFmpeg pauses it while it waits for other inputs, and a 60 fps capture fell to about 17 fps.
- DirectShow timestamps follow `timeGetTime`, not the performance counter. Using arrival time instead put silent gaps in the audio.
- Camera frames do use arrival time, smoothed by `camera_clock`. The stamps of an Insta360 Link 2C ran 0.09% slow, which put the voice 0.45 s behind the lips after ten minutes. Unsmoothed arrival times drop and repeat frames.
- Recordings use no B-frames. The hybrid MP4 cannot offset their delay, which put the picture 50 to 100 ms behind the sound.
- FFmpeg's `afftdn` delays sound by 25 ms without reporting it. `NOISE_DELAY` corrects this. Measure again if you change the filter. It also only removes noise near the level in `nf`, so that value is learned from the preview. RNNoise (`arnndn`) was tried on a real recording and removed less noise from this quiet signal.
- Stop the compositor first and let the grabber run until it ends. The other way round, the last half second drops to the camera's frame rate.
- The stop hotkey polls the key state. Hotkeys from `RegisterHotKey` do not arrive while some games have the focus.
- Colors are converted to BT.709 before encoding. NVENC converts RGB with BT.601 whatever the tags say.

## Checks

Run what your change touches, and all but the last before finishing. GitHub Actions runs the same checks on every pull request (`.github/workflows/checks.yml`).

```
cargo fmt && npx prettier@3.10.3 --write .
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node --test tests/edit.test.mjs tests/record.test.mjs
node tests/ui.cjs
cargo test records_and_exports -- --ignored --nocapture
```

- `cargo test --locked -- --include-ignored` also uses the speech model, the installed assistant CLIs and an NVIDIA card, and makes the real recording.
- `cargo run --features smoke` opens the real app in a hidden window and writes `.test/report.json`. Rebuild without the feature afterwards.
- `tests/ui.cjs` needs Playwright, `CHROME` set to a Chrome executable, and `.test/sample.mp4` from `python tests/fixture.py`. It mocks the Rust side, so add new commands to its mock.
- The last command records the real screen, camera and microphone for a few seconds into `.test/`. Ask the user before running it.

## Rules

- Media stays on the user's computer. Only transcript text goes to an assistant, and only when the user asks.
- Never read, store or log API keys. Never switch between plan and API billing.
- Do not commit recordings, `.teomastro` files, `sources.local.json` or `settings.local.json`.
- OBS Studio is a good reference for behavior, but it is GPL and this project is MIT. Do not copy its code.
- Keep the teomastro brand: the name in lowercase, the logo files in `ui/` and `icons/`, and the colors and fonts defined in `:root` in `ui/style.css`. Do not add new brand names or one-off colors.
- Keep interface text and docs short, in plain words. `README.md` says what the project is and what to expect. Instructions belong in `docs/guide.md`. Update them when behavior changes.
