# Salvage Basin

An original real-time strategy game in the spirit of the classics:
gather resources with workers, build a base, train an army and take the
map. The setting is a post-collapse desert basin where water, scrap,
salt and crops keep a settlement alive. "Salvage Basin" is a working
name.

This is an early, in-progress personal project, built by directing a
team of AI coding agents. Requirements and design live in `docs/`
(drafts).

## What's here

- `src/`, `include/`: the simulation engine in C++20. It uses integer
  math only (no floating point), so a match replays identically from its
  seed and commands.
- `tools/`: the live server for browser play, a headless runner, replay
  tools and test harnesses.
- `viewer/`: the browser front end. `viewer/index.html` opens straight
  from disk as a replay viewer with sample AI-vs-AI matches.
- `data/`, `maps/`: unit, building and resource data, and hand-made
  maps.
- `tests/`: engine unit tests and browser smoke tests.

## Running it

The engine builds in Linux or WSL with CMake and a C++20 compiler.
Browser play also needs Node.js.

```
bash tools/build.sh          # build and run the tests
bash tools/play.sh 8342      # build if needed, then serve the game
```

Then open http://localhost:8342/. On Windows, `tools/play.ps1` does the
same through WSL and opens the browser for you.

## Controls

- Left-click or drag to select; right-click to move, gather, attack or
  help build; with a building selected, right-click sets its rally
  point. Shift queues orders.
- S stops; "." or the Idle button finds the next idle worker;
  Q W E R T Y are the Train and Build buttons.
- Ctrl or Alt + 1-9 stores a group, 1-9 selects it (twice to jump to
  it).
- Mouse wheel or +/- zooms; arrows, middle mouse, screen edges or the
  minimap move the view; H goes home; space pauses; Esc cancels.

## License

MIT. See `LICENSE`.
