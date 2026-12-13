# Spike 001: Persian text in a full-screen terminal UI (sketch C)

Historical prototype, not current UI documentation. For current terminal behavior, see [YASH reference](../../docs/reference.md).

Throwaway code. Question: can sketch C (two columns, Persian text) render correctly in the terminals on this machine (Windows 10 19045)?

Run: `node spikes/001-tui-bidi/tui.ts --check` (layout self-check), `node spikes/001-tui-bidi/tui.ts probe` (measurement screen, needs a real terminal).

## Measured

The probe screen prints each test string between two red blocks. The cell width comes from a screenshot, measured by pixel.

| String | Windows Terminal 1.25.3131.0 | conhost (default fonts) |
|---|---|---|
| ASCII, 10 chars | 10 cells | 10 cells |
| Persian letters, 10 | 10 cells, letters joined | 10 cells, every glyph an empty box |
| Persian with ZWNJ | 10 cells | 19 cells: layout breaks |
| Bidi isolates (U+2066–2069) | 8 cells (invisible) | 10 cells: layout breaks |
| `هٔ` x5 (combining hamza) | 5 cells | 10 cells: layout breaks |
| Persian digits | 10 cells | boxes |

- Windows Terminal joins letters but does not reorder them. A string of 5 alef then 5 sheen shows the sheen on the right, i.e. in logical order, left to right. Persian reads backwards. This matches microsoft/terminal #538 (open).
- conhost has no Persian glyphs in its default fonts, and its cell widths for ZWNJ, isolates and combining marks differ from Windows Terminal. One layout cannot fit both.
- mintty: the window opened, but no screenshot of the probe was taken.
- Mode 4 (the app reorders and shapes the text itself with `bidi.ts`) passes the self-check, but it was never seen on screen.

## Verdict: INVALIDATED

Persian in the terminal UI is not usable without the app doing its own bidi reordering and shaping, and that would still break in conhost. Hermes ships its own `bidi.ts` for the same reason.

## Decision

The terminal UI is English only. The two-column layout itself holds: the divider stayed in the same column in every row in Windows Terminal.
