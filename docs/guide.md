# Guide

## Record

Recording needs Windows and FFmpeg 7.1 or newer.

1. Open **Record**, name the project and choose **Create project**. The folder goes in your Videos folder, or where you choose with **Change**.
2. Turn on your screen, camera and microphone. Drag the camera to move it, or drag a corner to resize it.
3. Stay quiet for a few seconds so noise reduction can learn your room. Then speak and check that the level reaches green.
4. Choose **Record**. The app hides itself. Press **Ctrl+Shift+F9** or reopen the app to stop.

Good to know:

- Computer sound is not recorded yet.
- The camera's position cannot be changed after recording, but a separate file keeps the camera on its own.
- If your lips and voice do not match, clap on camera. Raise **Lag** if your hands meet after the sound, and lower it if they meet before.

## Edit

1. Open a recording, or use **Import video** for an H.264/AAC MP4. **Add clip** puts another video at the end.
2. Pick your language and choose **Create first cut**. The first time, choose **Transcript → Download Whisper base** to get the speech model.
3. Compare **Before** and **After** for each suggestion, then apply or skip it.
4. To restore something you cut, click its gold mark on the timeline.
5. To ask an assistant about one part, drag across the timeline and choose **Ask AI**.

Projects in a folder save as you work. For other videos, **Save as** writes a `.teomastro` file.

| Key | Action |
| --- | --- |
| Space | Play or pause |
| I / O | Mark selection start / end |
| S | Split |
| Ctrl+C / X / V | Copy, cut, paste at the playhead |
| Delete | Remove the selection and close the gap |
| Ctrl+Z / Y | Undo / redo |
| Ctrl+S | Save project as |
| Escape | Clear selection |

## Export

**Export MP4** starts with settings that suit YouTube. **Smaller file** is the default, and **High Quality 2160p 4K** gives the best picture. The app uses your NVIDIA card when it can, and your CPU otherwise.

- Exporting larger than your recording adds no detail. Recordings at 1440p can still be exported at 2160p for a 4K video.
- Quiet recordings are raised to YouTube's level. Choose **Keep original** under Loudness to turn this off.
- Download captions from **Transcript** after your last cut, so the times match.

## Assistants

The editor works without one. To use one, choose it in **Connect AI**. The app shows the command to sign in and how you are billed.

| Option | Billing |
| --- | --- |
| Codex or Claude with your plan | Your plan and its limits |
| Codex or Claude with an API key | Pay per use |
| Copy and paste | Any chat assistant you already use |

The app never reads or stores your keys. Anthropic says third-party apps need its approval to offer Claude plan login, and this project does not have it. An API key or copy and paste avoids the question.

## Build on Linux

On Ubuntu 24.04 with Rust installed:

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev zenity ffmpeg gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-plugins-bad python3-venv
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
cargo build --locked --release
./target/release/teomastro-content-studio
```
