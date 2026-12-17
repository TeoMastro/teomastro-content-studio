"""Local word alignment worker, embedded in the Rust application."""
import json
import sys
from pathlib import Path

try:
    from faster_whisper import WhisperModel
except ImportError:
    sys.exit("Install faster-whisper in the project .venv (see README).")

language = sys.argv[4] if len(sys.argv) > 4 else "auto"


def sustained_vowels(audio):
    """Flag isolated stable vowel-like sounds for review, never automatic deletion."""
    import numpy as np
    if len(audio) < 16000:
        return []
    frames = audio[:len(audio) // 320 * 320].reshape(-1, 320)
    level = np.sqrt(np.mean(frames**2, axis=1))
    threshold = np.clip(np.percentile(level, 85) * .18, .008, .037)
    edges = np.flatnonzero(np.diff(np.r_[False, level > threshold, False])).reshape(-1, 2)
    bursts = []
    for a, b in edges:
        if bursts and a - bursts[-1][1] < 5:
            bursts[-1][1] = b
        else:
            bursts.append([a, b])
    candidates = []
    for i, (a, b) in enumerate(bursts):
        if not 14 <= b - a <= 39:
            continue
        if i and a - bursts[i - 1][1] < 7:
            continue
        if i + 1 < len(bursts) and bursts[i + 1][0] - b < 7:
            continue
        # Compare the spectral envelope across 20 ms frames, ignoring the
        # onset and release. Exclude tones and low-frequency-only noise.
        spectrum = np.abs(np.fft.rfft(frames[a+1:b-1] * np.hanning(320)))[:, 1:76]
        bands = spectrum.reshape(len(spectrum), 15, 5).sum(axis=2)
        energy = bands.sum(axis=0) / max(bands.sum(), 1e-8)
        bands /= np.maximum(1e-8, np.linalg.norm(bands, axis=1, keepdims=True))
        stability = np.linalg.norm(bands.mean(axis=0))
        if stability >= .970 and energy[1] > .20 and energy[6:11].sum() > .145 and energy[0] < .32:
            candidates.append([int(a * 20), int(b * 20)])
    return candidates


def dialogue(audio, voice):
    """Find quiet gaps within Silero phrases and ignore isolated non-voice bursts."""
    import numpy as np
    if not voice or len(audio) < 160:
        return []
    frames = audio[:len(audio)//160*160].reshape(-1, 160)
    rms = np.sqrt(np.mean(frames**2, axis=1))
    threshold = np.clip(np.percentile(rms, 90)*.065, .001, .015)
    mask = np.zeros(len(rms), dtype=bool)
    for s in voice:
        mask[max(0, s["start"]//160-8):s["end"]//160+9] = True
    edges = np.flatnonzero(np.diff(np.r_[False, rms >= threshold, False])).reshape(-1, 2)
    bursts = []
    for a, b in edges:
        if bursts and a - bursts[-1][1] < 10:
            bursts[-1][1] = b
        else:
            bursts.append([a, b])
    return [[int(a*10), int(b*10)] for a,b in bursts
            if b-a >= 3 and (mask[a:b].any() or b-a >= 80)]


def vowel_bands(region):
    import numpy as np
    spectrum = np.abs(np.fft.rfft(region*np.hanning(320)))[:,1:121]
    bands = spectrum.reshape(len(region),30,4).sum(2)
    return np.sqrt(bands/bands.sum(1,keepdims=True).clip(.01))


def hesitation_onsets(audio, spans, isolated):
    """Look for sustained Greek ε at the start of speech, even before a joined word."""
    import numpy as np
    frames = audio[:len(audio)//320*320].reshape(-1,320)
    # Calibrate separately for each file from isolated sustained vowels.
    # Ignore onset/release transients and take the median across examples
    # so a single long word cannot dominate the recording's profile.
    examples = [vowel_bands(frames[a//20+2:b//20-2]).mean(0)
                for a,b in isolated if b-a>=200]
    if len(examples)>=5:
        profile = np.median(examples,axis=0)
    else:
        # Short clips may lack isolated examples. Pooled median across
        # seven recordings, in gain-independent 200 Hz bands.
        profile = np.array([.391,.493,.421,.172,.081,.073,.084,.117,.180,.224,
                            .192,.220,.225,.137,.091,.078,.086,.113,.090,.092,
                            .073,.061,.037,.027,.030,.037,.044,.045,.042,.043])
    profile /= max(np.linalg.norm(profile),1e-8)
    result = []
    for a,b in spans:
        if b-a < 220:
            continue
        i = round(a/20)
        region = frames[i:i+50]
        if len(region)<12:
            continue
        similarity = vowel_bands(region) @ profile
        if similarity[0]<.95 or similarity[1:10].mean()<.98:
            continue
        k = 2
        while k+1<len(region) and similarity[k:k+2].mean()>.94:
            k+=1
        if k<11 or k>=48:
            continue
        end = (i+k)*20
        # Snap to a quiet millisecond at the vowel-to-consonant transition.
        if end>=b-45:
            end=b
        else:
            samples=audio[(end-8)*16:(end+16)*16]
            end=end-8+int(np.argmin((samples.reshape(-1,16)**2).mean(1)))
        result.append([a,end])
    return result


if language == "gaps":
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import get_speech_timestamps
    audio = decode_audio(sys.argv[1], sampling_rate=16000)
    spans = get_speech_timestamps(
        audio, threshold=0.36, min_silence_duration_ms=120,
        min_speech_duration_ms=120, speech_pad_ms=0
    )
    intervals = dialogue(audio, spans)
    isolated = sustained_vowels(audio)
    print(json.dumps({
        "spans": intervals,
        "hesitations": hesitation_onsets(audio, intervals, isolated),
        "vowels": isolated,
    }))
    sys.exit(0)

try:
    model = WhisperModel("base", device="cpu", compute_type="int8",
                         local_files_only=sys.argv[2] != "yes")
except Exception:
    sys.exit("Whisper base unavailable. Use Download model or check the local model cache.")

segments, info = model.transcribe(
    sys.argv[1], language=None if language == "auto" else language,
    task="transcribe", word_timestamps=True, condition_on_previous_text=False,
    vad_filter=True, vad_parameters={"min_silence_duration_ms": 650, "speech_pad_ms": 250},
)
words = []
last = -1
for segment in segments:
    words.extend({"text": w.word.strip(), "a": round(w.start * 1000),
                  "b": round(w.end * 1000), "prob": round(w.probability, 3)}
                 for w in segment.words or [] if w.end > w.start and w.word.strip())
    percent = min(99, int(100 * segment.end / max(info.duration, 0.001)))
    if len(sys.argv) > 3 and percent > last:
        Path(sys.argv[3]).write_text(str(percent), encoding="ascii")
        last = percent
print(json.dumps(words))
