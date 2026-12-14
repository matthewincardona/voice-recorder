# Voice Recorder

A browser-based voice recorder with a dark theme. It runs entirely in your browser: no server, no build step, and nothing is uploaded.

## Running it

Open `index.html` in Chrome (or another Chromium browser). Opening it straight from disk works. The first time you record, the browser asks for microphone access.

## Modes

Switch modes with the toggle at the top right.

- **Record**: one take at a time. Each new recording replaces the last one and plays back as soon as you stop. Shows the level meter, waveform, take counter and recording stats. **To Compose** adds the current take to the end of the Compose timeline.
- **Compose**: build a recording section by section. Accept or reject each take; accepted takes go on the end of the timeline. You can move clips, trim their edges, split, delete, undo and redo. **Retry** re-records a clip: the original and the new attempt play one after the other, and you keep whichever is better. Your project is saved in the browser between visits.

Leading silence is trimmed from every take automatically.

## Exporting

The **Export** button downloads the take (Record) or the whole timeline mixed down (Compose). Use the **▾** next to it to choose the format:

- **WAV**: 16-bit, 24-bit (default) or 32-bit float
- **MP3**: 96, 128, 192 (default), 256 or 320 kbps

Each option in the menu describes what it's good for. Your choice applies to both modes and is remembered.

## Keyboard shortcuts

| Key | Action |
|---|---|
| R | Start or stop recording |
| Space | Stop recording, or play / pause |
| Enter / Esc | Accept / reject a take (Compose) |
| S | Split at the playhead (Compose) |
| T | Retry the selected clip (Compose) |
| Delete | Delete the selected clip (Compose) |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo (Compose) |
| + / − | Zoom the timeline (Compose) |

Hold **Alt** while dragging a clip to turn off snapping.

## Files

- `index.html`: the page
- `css/app.css`: styles
- `js/core.js`: shared audio, recording, encoding and export code
- `js/practice.js`: Record mode
- `js/studio.js`: Compose mode
- `js/app.js`: mode switching and keyboard shortcuts
- `js/vendor/lame.min.js`: [lamejs](https://github.com/zhuker/lamejs) MP3 encoder, LGPL-3.0 (see `js/vendor/lamejs-LICENSE.txt`)
