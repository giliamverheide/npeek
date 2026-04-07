# npeek

A compact macOS terminal UI for inspecting running Node.js processes. Shows memory usage and listening ports, infers what project each process likely belongs to, and lets you kill selected processes with a keypress.

> **Note:** This is a personal tool. It works well on my machine but hasn't been tested across a wide range of environments. Use at your own discretion.

![npeek](preview.png)

## Tested On

- macOS 15.7.4 (Sequoia)
- Node.js 22+

## Requirements

- macOS (uses `ps`, `lsof`, and `footprint` under the hood)
- Node.js ≥ 18

## How It Works

npeek gathers data from several macOS system utilities:

- **`ps`** — Lists running processes and filters to Node.js runtimes
- **`lsof`** — Finds listening TCP ports and working directories per process
- **`footprint`** — Reads the Activity Monitor-style memory value (physical footprint), falling back to RSS when unavailable

Process type and project name are inferred from command-line patterns, the working directory, and parent process info. This is best-effort heuristic, not guaranteed.

## Run

Run directly with Node:

```bash
node ./bin/npeek.js
```

Or use a package manager script:

```bash
npm start
```

To make it available as a global CLI command:

```bash
npm link
npeek
```

## Non-interactive snapshot

For a plain, one-shot snapshot (also used when piped or in non-TTY environments):

```bash
node ./bin/npeek.js --once
# or
npm start -- --once
```

## Controls

| Key             | Action                                  |
| --------------- | --------------------------------------- |
| `j` / `k`       | Move down / up                          |
| `↑` / `↓`       | Move down / up                          |
| `PgUp` / `PgDn` | Page up / down                          |
| `Space`         | Toggle selection on focused process     |
| `a`             | Toggle all selections                   |
| `m`             | Sort by memory                          |
| `p`             | Sort by PID                             |
| `n`             | Sort by app name                        |
| `s`             | Cycle through sort modes                |
| `r`             | Refresh the process list                |
| `x`             | Send `SIGTERM` to selected (graceful)   |
| `X`             | Send `SIGKILL` to selected (force kill) |
| `q` / `Ctrl+C`  | Quit                                    |

## UI Details

The table is intentionally compact and defaults to memory-descending sort.

- **Memory column** shows `footprint/rss`, where `footprint` is the Activity Monitor-style value and `rss` is the real memory. Sorting uses the footprint value.
- **Ports** are collected from listening TCP sockets. Ports owned by hidden child processes (e.g. worker threads) are attributed to the nearest visible Node parent.
- **App name** is inferred from the working directory, falling back to the script path or tool name.
- **Focused row** shows extra detail at the bottom: PID, memory breakdown, uptime, ports, working directory, and the full command.

To disable colors, run with the `--no-color` flag:

```bash
npm start -- --no-color
```

## Syntax Check

The `check` script runs `node --check` to validate the source for syntax errors without executing it — useful as a quick pre-commit sanity check:

```bash
npm run check
```

## Limitations

- **macOS only** — relies on `ps`, `lsof`, and `footprint`, which are macOS system utilities.
- **`footprint` availability** — The `footprint` tool may not exist on older macOS versions. When unavailable, memory falls back to RSS without any visible indicator.
- **Node runtimes only** — Lists Node.js runtime processes, not Electron or browser helper processes that happen to use V8.
- **Heuristic inference** — Process type and project name are inferred from command-line patterns and the working directory. Results are best-effort.
- **Refresh is synchronous** — The UI blocks briefly during refresh while `ps`/`lsof`/`footprint` calls complete.

## License

MIT
