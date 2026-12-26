# web/src/bg
`lattice.js` = `LatticeBackground(canvas)` canvas 2D ambient “neon memory lattice”. Purely presentational; receives only aggregate state via `.set({mode, progress, peers, activity})`.
- Modes: `idle`, `waiting`, `joining`, `verifying`, `connecting`, `transferring`, `paused`, `complete`, `error`; colors/speeds/glow in `MODE_STYLE`. `progress` in 0..1 fills memory cells along the lattice; `peers` controls one vs two beacons and packet stream; NOISE-like flicker is deterministic decoration, never real metadata.
- Never pass filenames, file IDs, keys, sizes, hashes, URLs or error text into the background. It must not read DOM/app state.
- Lifecycle: DPR capped at 2, resize listener, rAF loop stops when `prefers-reduced-motion` (draws static state) and on hidden tabs; redraw on state in reduced mode; CSS visually hides it from accessibility (`aria-hidden=true`). Capabilities/perf: no allocations from external data, max ~200 diamond tiles, no external assets/fonts.
- Update this guide when modes/state contract change. Landing uses `bg.set({mode:'idle'})`; app controllers call `updateBg()` based on phase/progress; `initChrome` listener resets idle before controller listener.
