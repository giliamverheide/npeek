#!/usr/bin/env node

/**
 * npeek — Interactive macOS terminal UI for inspecting running Node.js processes.
 * Shows memory usage, listening ports, inferred project names,
 * and lets you kill selected processes with a keypress.
 */

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const HELP_TEXT = [
  "npeek",
  "",
  "Interactive macOS terminal UI for Node.js processes.",
  "",
  "Usage:",
  "  npeek",
  "  npeek --once",
  "  npeek --no-color",
  "  npeek --help",
  "",
  "Controls:",
  "  j / k or arrows  move",
  "  PgUp / PgDn      page up / down",
  "  space            toggle selection",
  "  a                toggle all",
  "  m                sort by memory",
  "  p                sort by pid",
  "  n                sort by app name",
  "  s                cycle sort mode",
  "  r                refresh",
  "  x                SIGTERM selected (graceful)",
  "  X                SIGKILL selected (force kill)",
  "  q                quit",
].join("\n");

const COLORS = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  inverse: "\x1b[7m",
};

// NO_COLOR spec: any value that is not an empty string disables color.
// See https://no-color.org
const NO_COLOR =
  "NO_COLOR" in process.env || process.argv.includes("--no-color");
const USE_COLOR = process.stdout.isTTY && !NO_COLOR;
// Node CLI flags that consume the next argument as a value, so the flag
// parser in findNodeTarget knows to skip two tokens instead of one.
const NODE_VALUE_FLAGS = new Set([
  "--experimental-loader",
  "--experimental-policy",
  "--experimental-sea-config",
  "--heap-prof-dir",
  "--icu-data-dir",
  "--import",
  "--input-type",
  "--loader",
  "--redirect-warnings",
  "-r",
  "--require",
  "--test-name-pattern",
  "--title",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--watch-path",
]);

const KNOWN_TOOLS = new Set([
  "astro",
  "babel-node",
  "electron",
  "gatsby",
  "jest",
  "nest",
  "next",
  "nodemon",
  "nuxt",
  "npm",
  "playwright",
  "pm2",
  "pnpm",
  "react-scripts",
  "remix",
  "serve",
  "storybook",
  "ts-node",
  "tsx",
  "turbo",
  "vite",
  "vite-node",
  "vitest",
  "webpack",
  "webpack-dev-server",
  "yarn",
]);

// Directory names that are too generic to serve as a meaningful app/project name.
const GENERIC_NAMES = new Set([
  "",
  ".",
  ".bin",
  ".npm",
  "_npx",
  "app",
  "apps",
  "bin",
  "build",
  "cli",
  "cmd",
  "dist",
  "node_modules",
  "packages",
  "scripts",
  "server",
  "services",
  "src",
]);

const SORT_MODE_MEMORY = "memory";
const SORT_MODE_PID = "pid";
const SORT_MODE_APP = "app";
const SORT_MODES = [SORT_MODE_MEMORY, SORT_MODE_PID, SORT_MODE_APP];
const DEFAULT_SORT_MODE = SORT_MODE_MEMORY;

// Number of fixed UI lines (header chrome + footer detail pane) subtracted
// from the terminal height to determine how many data rows are visible.
// Header: 1 clear/blank + 1 title + 1 help bar + 1 status + 1 column header = 5
// Footer: 3 detail lines for the focused row
const CHROME_LINES = 8;

// Package managers that share similar subcommand conventions (npm run, pnpm run,
// etc.). Yarn is included but handled specially in some places because it treats
// bare subcommands as implicit "run" scripts.
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

main();

function main() {
  const args = new Set(process.argv.slice(2));

  if (args.has("--help") || args.has("-h")) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }

  if (args.has("--once") || !process.stdout.isTTY || !process.stdin.isTTY) {
    printSnapshot();
    return;
  }

  startInteractive();
}

function startInteractive() {
  const state = {
    cursor: 0,
    offset: 0,
    rows: [],
    selected: new Set(),
    sortMode: DEFAULT_SORT_MODE,
    status: "Loading node processes...",
    statusLevel: "info",
    refreshedAt: null,
    refreshedLabel: "",
    busy: false,
  };

  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) {
      return;
    }

    cleanedUp = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  };

  const render = () => {
    process.stdout.write(renderScreen(state));
  };

  const refresh = (message, level = "info") => {
    state.busy = true;
    if (message) {
      state.status = message;
      state.statusLevel = level;
    }
    render();

    try {
      preserveCursor(state, () => {
        state.rows = sortRows(loadSnapshot(), state.sortMode);
        state.refreshedAt = new Date();
        state.refreshedLabel = formatTime(state.refreshedAt);
        state.selected = new Set(
          Array.from(state.selected).filter((pid) =>
            state.rows.some((row) => row.pid === pid),
          ),
        );
      });
      if (!message || level === "info") {
        state.status = "";
        state.statusLevel = "info";
      }
    } catch (error) {
      state.status = error.message;
      state.statusLevel = "error";
    } finally {
      state.busy = false;
      render();
    }
  };

  const killSelected = (signal) => {
    const targets = state.rows
      .filter((row) => state.selected.has(row.pid))
      .map((row) => row.pid)
      .filter((pid) => pid !== process.pid);

    if (targets.length === 0) {
      state.status = "No selected processes to kill";
      state.statusLevel = "warn";
      render();
      return;
    }

    const sent = [];
    const failed = [];

    for (const pid of targets) {
      try {
        process.kill(pid, signal);
        sent.push(pid);
      } catch (error) {
        failed.push(`${pid} (${error.code || error.message})`);
      }
    }

    state.selected.clear();
    if (failed.length > 0 && sent.length === 0) {
      state.status = `Failed to send ${signal}: ${failed.join(", ")}`;
      state.statusLevel = "error";
    } else if (failed.length > 0) {
      state.status = `Sent ${signal} to ${sent.join(", ")}; failed: ${failed.join(", ")}`;
      state.statusLevel = "warn";
    } else {
      state.status = `Sent ${signal} to ${sent.join(", ")}`;
      state.statusLevel = "success";
    }

    render();
    refresh(state.status, state.statusLevel);
  };

  const moveCursor = (delta) => {
    if (state.rows.length === 0) {
      return;
    }
    state.cursor = Math.max(
      0,
      Math.min(state.rows.length - 1, state.cursor + delta),
    );
    clampOffset(state);
    render();
  };

  const toggleSelected = () => {
    const row = state.rows[state.cursor];
    if (!row) {
      return;
    }
    if (state.selected.has(row.pid)) {
      state.selected.delete(row.pid);
    } else {
      state.selected.add(row.pid);
    }
    render();
  };

  const toggleAll = () => {
    const selectable = state.rows.map((row) => row.pid);
    const everySelected =
      selectable.length > 0 &&
      selectable.every((pid) => state.selected.has(pid));
    if (everySelected) {
      state.selected.clear();
    } else {
      state.selected = new Set(selectable);
    }
    render();
  };

  const setSortMode = (sortMode) => {
    if (state.sortMode === sortMode) {
      return;
    }

    preserveCursor(state, () => {
      state.sortMode = sortMode;
      state.rows = sortRows(state.rows, state.sortMode);
    });
    render();
  };

  const cycleSortMode = () => {
    const currentIndex = SORT_MODES.indexOf(state.sortMode);
    const nextIndex =
      currentIndex >= 0 ? (currentIndex + 1) % SORT_MODES.length : 0;
    setSortMode(SORT_MODES[nextIndex]);
  };

  const onData = (chunk) => {
    const key = String(chunk);

    if (key === "\u0003" || key === "q") {
      cleanup();
      process.exit(0);
      return;
    }

    if (state.busy) {
      return;
    }

    switch (key) {
      case "\x1b[A":
      case "k":
        moveCursor(-1);
        return;
      case "\x1b[B":
      case "j":
        moveCursor(1);
        return;
      case "\x1b[5~": // Page Up
        moveCursor(-Math.max(1, Math.floor(visibleRowCount() * 0.75)));
        return;
      case "\x1b[6~": // Page Down
        moveCursor(Math.max(1, Math.floor(visibleRowCount() * 0.75)));
        return;
      case " ":
        toggleSelected();
        return;
      case "a":
        toggleAll();
        return;
      case "m":
        setSortMode(SORT_MODE_MEMORY);
        return;
      case "p":
        setSortMode(SORT_MODE_PID);
        return;
      case "n":
        setSortMode(SORT_MODE_APP);
        return;
      case "s":
        cycleSortMode();
        return;
      case "r":
        refresh("Refreshing process list...");
        return;
      case "x":
        killSelected("SIGTERM");
        return;
      case "X":
        killSelected("SIGKILL");
        return;
      default:
        return;
    }
  };

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onData);
  process.on("SIGWINCH", render);
  process.on("exit", cleanup);
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });

  refresh();
}

function printSnapshot() {
  const rows = sortRows(loadSnapshot(), DEFAULT_SORT_MODE);
  const widths = columnWidths(rows, process.stdout.columns || 120);
  const lines = [];

  lines.push(
    `Node processes: ${rows.length}  |  sort ${formatSortMode(DEFAULT_SORT_MODE)}`,
  );
  lines.push(formatHeader(widths, DEFAULT_SORT_MODE));
  lines.push("-".repeat(Math.max(30, widths.total)));

  if (rows.length === 0) {
    lines.push("No running node processes found.");
  } else {
    for (const row of rows) {
      lines.push(formatRow(row, widths, false, false));
    }
  }

  process.stdout.write(`${lines.join("\n")}\n`);
}

function loadSnapshot() {
  const summaries = readNodeSummaries();
  if (summaries.length === 0) {
    return [];
  }

  const pidList = summaries.map((item) => item.pid);
  const parentByPid = readParentMap();
  const argsByPid = readArgs(pidList);
  const footprintByPid = readFootprints(pidList);
  const parentPidList = unique(
    summaries
      .map((item) => item.ppid)
      .filter(
        (ppid) => Number.isInteger(ppid) && ppid > 0 && !pidList.includes(ppid),
      ),
  );
  const parentArgsByPid = readArgs(parentPidList);
  const cwdByPid = readCwds(pidList);
  const portsByPid = readListeningPorts(pidList, parentByPid);

  return summaries.map((summary) =>
    buildRow(
      summary,
      argsByPid,
      parentArgsByPid,
      cwdByPid,
      portsByPid,
      footprintByPid,
    ),
  );
}

// Runs `ps` to list all processes, then filters down to those whose command
// is a Node.js binary. Returns raw summaries with PID, PPID, RSS, etc.
function readNodeSummaries() {
  const output = runCommand("ps", [
    "-axo",
    "pid=,ppid=,rss=,state=,etime=,comm=",
  ]);
  const rows = [];

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/,
    );
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const realMemoryKb = Number(match[3]);
    const state = match[4];
    const elapsed = match[5];
    const command = match[6];

    if (pid === process.pid || !isNodeCommand(command)) {
      continue;
    }

    rows.push({ pid, ppid, realMemoryKb, state, elapsed, command });
  }

  return rows;
}

function readArgs(pids) {
  const result = new Map();
  if (pids.length === 0) {
    return result;
  }

  const output = runCommand(
    "ps",
    ["-p", pids.join(","), "-o", "pid=,args="],
    true,
  );

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) {
      continue;
    }
    result.set(Number(match[1]), match[2].trim());
  }

  return result;
}

function readParentMap() {
  const result = new Map();
  const output = runCommand("ps", ["-axo", "pid=,ppid="], true);

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!match) {
      continue;
    }
    result.set(Number(match[1]), Number(match[2]));
  }

  return result;
}

function readCwds(pids) {
  const result = new Map();
  if (pids.length === 0) {
    return result;
  }

  const output = runCommand(
    "lsof",
    ["-a", "-d", "cwd", "-Fn", "-p", pids.join(",")],
    true,
  );
  let currentPid = null;

  for (const line of output.split("\n")) {
    if (!line) {
      continue;
    }
    if (line.startsWith("p")) {
      currentPid = Number(line.slice(1));
      continue;
    }
    if (line.startsWith("n") && currentPid) {
      result.set(currentPid, line.slice(1));
    }
  }

  return result;
}

// Collects listening TCP ports via `lsof` and attributes each port to the
// nearest visible Node process. Child processes (e.g. worker threads) that
// own the socket are walked up the parent tree until a listed Node PID is found.
function readListeningPorts(pids, parentByPid) {
  const result = new Map();
  const listedPidSet = new Set(pids);
  if (pids.length === 0) {
    return result;
  }

  for (const pid of pids) {
    result.set(pid, []);
  }

  const output = runCommand(
    "lsof",
    ["-nP", "-iTCP", "-sTCP:LISTEN", "-FpPn"],
    true,
  );

  let currentPid = null;
  let currentPorts = [];

  for (const line of output.split("\n")) {
    if (!line) {
      continue;
    }
    if (line.startsWith("p")) {
      flushCurrentListener();
      currentPid = Number(line.slice(1));
      currentPorts = [];
      continue;
    }
    if (line.startsWith("n") && currentPid) {
      const port = extractPort(line.slice(1));
      if (port !== null) {
        currentPorts.push(port);
      }
    }
  }

  flushCurrentListener();

  for (const [pid, ports] of result.entries()) {
    result.set(
      pid,
      unique(ports)
        .map(Number)
        .sort((left, right) => left - right),
    );
  }

  return result;

  // lsof outputs blocks starting with a 'p' line (PID) followed by 'n'
  // lines (addresses). We accumulate ports per PID and flush when a new
  // 'p' line appears or at end-of-output.
  function flushCurrentListener() {
    if (!currentPid || currentPorts.length === 0) {
      return;
    }

    const targetPid = resolvePortTargetPid(
      currentPid,
      listedPidSet,
      parentByPid,
    );
    if (targetPid !== null) {
      result.get(targetPid).push(...currentPorts);
    }
  }
}

// Reads the physical memory footprint for each PID using the macOS `footprint`
// tool. This gives the Activity Monitor-style memory value, which is typically
// more meaningful than RSS alone. Falls back gracefully when unavailable.
function readFootprints(pids) {
  const result = new Map();
  if (pids.length === 0) {
    return result;
  }

  const output = runCommand(
    "footprint",
    ["--noCategories", "-f", "bytes", ...pids.map(String)],
    true,
  );
  let currentPid = null;

  for (const line of output.split("\n")) {
    const headerMatch = line.match(/\[(\d+)\]:/);
    if (headerMatch) {
      currentPid = Number(headerMatch[1]);
      continue;
    }

    const footprintMatch = line.match(/phys_footprint:\s+(\d+)\s+B/);
    if (footprintMatch && currentPid) {
      result.set(currentPid, Math.round(Number(footprintMatch[1]) / 1024));
    }
  }

  return result;
}

function buildRow(
  summary,
  argsByPid,
  parentArgsByPid,
  cwdByPid,
  portsByPid,
  footprintByPid,
) {
  const args = argsByPid.get(summary.pid) || summary.command;
  const cwd = cwdByPid.get(summary.pid) || "";
  const ports = portsByPid.get(summary.pid) || [];
  const tokens = tokenizeCommand(args);
  const nodeTarget = findNodeTarget(tokens.slice(1));
  const parentArgs = parentArgsByPid.get(summary.ppid) || "";
  const parentLabel = summarizeLauncher(parentArgs);
  const inference = inferProcess(nodeTarget, tokens, cwd, parentLabel);
  const memoryKb = footprintByPid.get(summary.pid) || summary.realMemoryKb;

  return {
    pid: summary.pid,
    ppid: summary.ppid,
    memoryKb,
    realMemoryKb: summary.realMemoryKb,
    memory: formatMemoryDisplay(memoryKb, summary.realMemoryKb),
    totalMemory: formatMemoryKb(memoryKb),
    realMemory: formatMemoryKb(summary.realMemoryKb),
    state: summary.state,
    elapsed: summary.elapsed,
    command: args,
    cwd,
    ports,
    type: inference.type,
    app: inference.app,
    detail: inference.detail,
  };
}

// Infers the process type (e.g. "next dev", "script", "node repl"), a short app
// name derived from the working directory or target path, and a detail string
// summarizing the entry point. All inference is best-effort heuristic.
function inferProcess(nodeTarget, tokens, cwd, parentLabel) {
  const args = tokens.slice(1);
  const lowerArgs = args.join(" ").toLowerCase();
  const cwdBase = isEphemeralCwd(cwd) ? "" : chooseAppName(cwd);
  const target = nodeTarget.target;
  const remainder = nodeTarget.remainder;
  const normalizedTarget = normalizeTarget(target);
  const phase = inferPhase(normalizedTarget, remainder);
  const inferredTool = inferTool(normalizedTarget, lowerArgs);

  let type = "node";
  if (nodeTarget.mode === "eval") {
    type = "node eval";
  } else if (nodeTarget.mode === "repl") {
    type = "node repl";
  } else if (inferredTool === "script") {
    type = looksLikeServerScript(target) ? "server script" : "script";
  } else if (phase) {
    type = `${inferredTool} ${phase}`;
  } else {
    type = inferredTool;
  }

  let app = cwdBase;
  if (!app && target && !isEphemeralTarget(target)) {
    app = chooseAppName(path.dirname(target));
  }
  if (!app && inferredTool !== "node" && inferredTool !== "script") {
    app = inferredTool;
  }
  if (!app) {
    app = "-";
  }

  const detailParts = [];
  const entry = summarizeEntry(target, inferredTool, remainder);
  if (entry) {
    detailParts.push(entry);
  }
  if (parentLabel) {
    detailParts.push(parentLabel);
  }
  if (detailParts.length === 0 && target) {
    detailParts.push(path.basename(target));
  }

  return {
    type,
    app,
    detail: detailParts.join(" | ") || "-",
  };
}

function inferTool(target, lowerArgs) {
  if (!target) {
    if (lowerArgs.includes("next/dist/") || lowerArgs.includes("/.next/")) {
      return "next";
    }
    if (lowerArgs.includes("vite")) {
      return "vite";
    }
    if (lowerArgs.includes("webpack")) {
      return "webpack";
    }
    return "node";
  }

  const normalized = target.toLowerCase();
  const base = stripKnownExtensions(path.basename(normalized));

  if (normalized.includes("/node_modules/.bin/")) {
    return path.basename(normalized);
  }
  if (normalized.includes("next/dist/") || normalized.includes("/.next/")) {
    return "next";
  }
  if (normalized.includes("vite-node")) {
    return "vite-node";
  }
  if (normalized.includes("vite")) {
    return "vite";
  }
  if (normalized.includes("webpack")) {
    return "webpack";
  }
  if (normalized.includes("nuxt")) {
    return "nuxt";
  }
  if (normalized.includes("astro")) {
    return "astro";
  }
  if (base === "npm-cli") {
    return "npm";
  }
  if (base.startsWith("pnpm")) {
    return "pnpm";
  }
  if (base === "yarn") {
    return "yarn";
  }
  if (KNOWN_TOOLS.has(base)) {
    return base;
  }
  if (/\.(c|m)?js$/.test(target) || /\.(ts|tsx)$/.test(target)) {
    return "script";
  }
  return "node";
}

function inferPhase(tool, remainder) {
  if (!remainder || remainder.length === 0) {
    return "";
  }

  const filtered = remainder.filter((token) => token && !token.startsWith("-"));
  if (filtered.length === 0) {
    return "";
  }

  if (PACKAGE_MANAGERS.has(tool)) {
    // yarn treats all subcommands as implicit scripts; others need explicit "run"
    if (tool !== "yarn" && filtered[0] === "run" && filtered[1]) {
      return `run ${filtered[1]}`;
    }
    return filtered[0];
  }

  const first = filtered[0];
  if (
    [
      "dev",
      "develop",
      "preview",
      "prod",
      "serve",
      "start",
      "test",
      "watch",
      "worker",
    ].includes(first)
  ) {
    return first;
  }

  return "";
}

function summarizeEntry(target, tool, remainder) {
  if (!target) {
    return "";
  }

  if (tool === "script") {
    const parent = path.basename(path.dirname(target));
    const file = path.basename(target);
    if (parent && !GENERIC_NAMES.has(parent.toLowerCase())) {
      return `${parent}/${file}`;
    }
    return file;
  }

  if (PACKAGE_MANAGERS.has(tool)) {
    const bits = remainder
      .filter((token) => token && !token.startsWith("--"))
      .slice(0, 3);
    return bits.join(" ");
  }

  return path.basename(target);
}

function summarizeLauncher(parentArgs) {
  if (!parentArgs) {
    return "";
  }

  const tokens = tokenizeCommand(parentArgs);
  if (tokens.length === 0) {
    return "";
  }

  const command = stripKnownExtensions(path.basename(tokens[0].toLowerCase()));
  const filtered = tokens
    .slice(1)
    .filter((token) => token && !token.startsWith("-"));

  if (PACKAGE_MANAGERS.has(command)) {
    if (command !== "yarn" && filtered[0] === "run" && filtered[1]) {
      return `via ${command} run ${filtered[1]}`;
    }
    if (filtered[0]) {
      return `via ${command} ${filtered[0]}`;
    }
  }

  if (command === "nodemon") {
    return "via nodemon";
  }

  return "";
}

// Walks the argument tokens after the node binary name and skips known flags
// to find the script target (or detect eval/repl mode).
function findNodeTarget(tokens) {
  if (tokens.length === 0) {
    return { mode: "repl", target: "", remainder: [] };
  }

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];

    if (token === "--") {
      index += 1;
      break;
    }

    if (!token.startsWith("-")) {
      break;
    }

    if (
      token === "-e" ||
      token === "--eval" ||
      token.startsWith("--eval=") ||
      token === "-p" ||
      token === "--print" ||
      token.startsWith("--print=")
    ) {
      return { mode: "eval", target: "", remainder: [] };
    }

    if (NODE_VALUE_FLAGS.has(token)) {
      index += 2;
      continue;
    }

    if (hasEmbeddedValue(token)) {
      index += 1;
      continue;
    }

    index += 1;
  }

  return {
    mode: index < tokens.length ? "script" : "repl",
    target: tokens[index] || "",
    remainder: tokens.slice(index + 1),
  };
}

// Simplified shell-style tokenizer: splits on whitespace, handles single and
// double quotes and backslash escapes. Does not expand variables or globs.
function tokenizeCommand(commandLine) {
  const tokens = [];
  let current = "";
  let quote = "";
  let escaping = false;

  for (const char of commandLine) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }

    if (char === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = "";
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

function normalizeTarget(target) {
  if (!target) {
    return "";
  }
  return target.replace(/\\/g, "/");
}

function isNodeCommand(command) {
  const base = path.basename(command).toLowerCase();
  return base === "node" || base === "nodejs";
}

function looksLikeServerScript(target) {
  if (!target) {
    return false;
  }
  const file = stripKnownExtensions(path.basename(target).toLowerCase());
  return [
    "api",
    "app",
    "dev-server",
    "index",
    "main",
    "server",
    "start",
    "worker",
  ].includes(file);
}

function chooseAppName(cwd) {
  if (!cwd) {
    return "";
  }

  const parts = cwd.split(path.sep).filter(Boolean);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (!GENERIC_NAMES.has(part.toLowerCase()) && !looksEphemeralName(part)) {
      return part;
    }
  }

  return parts[parts.length - 1] || "";
}

function renderScreen(state) {
  const rows = state.rows;
  const width = process.stdout.columns || 120;
  const height = process.stdout.rows || 24;
  const visible = visibleRowCount();
  const widths = columnWidths(rows, width);
  const lines = [];
  const selectedCount = state.selected.size;

  lines.push("\x1b[H\x1b[2J");
  lines.push(colorize(COLORS.bold, `Node Processes (${rows.length})`));
  lines.push(
    colorize(
      COLORS.dim,
      truncateEnd(
        `j/k move  space select  a all  s cycle sort  r refresh  x terminate  X force kill  q quit`,
        width,
      ),
    ),
  );
  const statusBits = [];
  if (selectedCount > 0) {
    statusBits.push(`selected ${selectedCount}`);
  }
  if (state.status) {
    statusBits.push(state.status);
  }
  lines.push(renderRefreshSortLine(state, statusBits, width));
  lines.push(formatHeader(widths, state.sortMode));

  if (rows.length === 0) {
    lines.push(colorize(COLORS.dim, "No running node processes found."));
  } else {
    const slice = rows.slice(state.offset, state.offset + visible);
    for (let index = 0; index < slice.length; index += 1) {
      const absoluteIndex = state.offset + index;
      const row = slice[index];
      const focused = absoluteIndex === state.cursor;
      const selected = state.selected.has(row.pid);
      lines.push(formatRow(row, widths, focused, selected));
    }
  }

  while (lines.length < height - 3) {
    lines.push("");
  }

  const focusedRow = rows[state.cursor];
  if (focusedRow) {
    const summary = [
      `PID ${focusedRow.pid}`,
      `mem ${focusedRow.totalMemory} total / ${focusedRow.realMemory} real`,
      `age ${focusedRow.elapsed}`,
      `ports ${focusedRow.ports.length > 0 ? focusedRow.ports.join(",") : "-"}`,
      `ppid ${focusedRow.ppid}`,
    ].join("  ");
    lines.push(colorize(COLORS.cyan, truncateEnd(summary, width)));
    lines.push(
      colorize(
        COLORS.dim,
        `cwd: ${shrinkMiddle(focusedRow.cwd || "-", width - 5)}`,
      ),
    );
    lines.push(
      colorize(
        COLORS.dim,
        `cmd: ${shrinkMiddle(focusedRow.command, width - 5)}`,
      ),
    );
  } else {
    lines.push("");
    lines.push("");
    lines.push("");
  }

  return USE_COLOR ? `${lines.join("\n")}${COLORS.reset}` : lines.join("\n");
}

function formatHeader(widths, activeSortMode) {
  return [
    pad(">", widths.cursor),
    pad("Sel", widths.sel),
    pad(sortableHeaderLabel("PID", SORT_MODE_PID, activeSortMode), widths.pid),
    pad(
      sortableHeaderLabel("Mem", SORT_MODE_MEMORY, activeSortMode),
      widths.mem,
    ),
    pad("Ports", widths.ports),
    pad("Type", widths.type),
    pad(sortableHeaderLabel("App", SORT_MODE_APP, activeSortMode), widths.app),
    pad("Detail", widths.detail),
  ].join(" ");
}

function formatRow(row, widths, focused, selected) {
  const line = [
    pad(focused ? ">" : " ", widths.cursor),
    pad(selected ? "[x]" : "[ ]", widths.sel),
    pad(String(row.pid), widths.pid),
    pad(row.memory, widths.mem),
    pad(
      truncateEnd(
        row.ports.length > 0 ? row.ports.join(",") : "-",
        widths.ports,
      ),
      widths.ports,
    ),
    pad(truncateEnd(row.type, widths.type), widths.type),
    pad(truncateEnd(row.app, widths.app), widths.app),
    truncateEnd(row.detail, widths.detail),
  ].join(" ");

  if (focused) {
    return colorize(COLORS.inverse, line);
  }
  if (selected) {
    return colorize(COLORS.green, line);
  }
  return line;
}

function columnWidths(rows, totalWidth) {
  let mem = 11;
  let ports = 12;
  let type = 16;
  let app = 18;

  if (totalWidth < 100) {
    mem = 10;
    ports = 10;
    type = 14;
    app = 14;
  }
  if (totalWidth < 80) {
    mem = 9;
    ports = 8;
    type = 12;
    app = 12;
  }
  if (totalWidth < 68) {
    mem = 8;
    ports = 6;
    type = 10;
    app = 10;
  }

  const cursor = 1;
  const sel = 3;
  const pid = 6;
  const separators = 7;
  const detail = Math.max(
    10,
    totalWidth - (cursor + sel + pid + mem + ports + type + app + separators),
  );

  return {
    cursor,
    sel,
    pid,
    mem,
    ports,
    type,
    app,
    detail,
    total: cursor + sel + pid + mem + ports + type + app + detail + separators,
  };
}

function clampOffset(state) {
  const visible = visibleRowCount();
  if (state.cursor < state.offset) {
    state.offset = state.cursor;
  }
  if (state.cursor >= state.offset + visible) {
    state.offset = state.cursor - visible + 1;
  }
  state.offset = Math.max(0, state.offset);
}

// Returns the number of data rows that fit in the current terminal, accounting
// for the fixed header and footer chrome lines.
function visibleRowCount() {
  return Math.max(3, (process.stdout.rows || 24) - CHROME_LINES);
}

// Remembers which PID the cursor is on, runs a callback that may reorder or
// replace state.rows, then restores the cursor to the same PID if still present.
function preserveCursor(state, fn) {
  const previousPid = state.rows[state.cursor]?.pid ?? null;
  fn();
  if (state.rows.length === 0) {
    state.cursor = 0;
    state.offset = 0;
  } else if (previousPid !== null) {
    const index = state.rows.findIndex((row) => row.pid === previousPid);
    state.cursor =
      index >= 0 ? index : Math.min(state.cursor, state.rows.length - 1);
  } else {
    state.cursor = Math.min(state.cursor, state.rows.length - 1);
  }
  clampOffset(state);
}

function extractPort(address) {
  const match = address.match(/:(\d+)(?:->.*)?$/);
  return match ? Number(match[1]) : null;
}

// Walks a port-owning PID up the process tree until it finds a PID that is in
// our listed Node process set. This attributes ports held by hidden child
// processes (e.g. worker threads) to their visible Node parent.
function resolvePortTargetPid(portOwnerPid, listedPidSet, parentByPid) {
  if (listedPidSet.has(portOwnerPid)) {
    return portOwnerPid;
  }

  const seen = new Set();
  let currentPid = portOwnerPid;

  while (
    Number.isInteger(currentPid) &&
    currentPid > 0 &&
    !seen.has(currentPid)
  ) {
    seen.add(currentPid);
    const parentPid = parentByPid.get(currentPid);
    if (!Number.isInteger(parentPid) || parentPid <= 0) {
      return null;
    }
    if (listedPidSet.has(parentPid)) {
      return parentPid;
    }
    currentPid = parentPid;
  }

  return null;
}

function runCommand(command, args, allowFailure = false) {
  // 16 MB buffer to handle machines with hundreds of Node processes and
  // large lsof output.
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    throw new Error(`Failed to run ${command}: ${result.error.message}`);
  }

  if (result.status !== 0 && !allowFailure) {
    const stderr = (result.stderr || "").trim();
    throw new Error(stderr || `${command} exited with status ${result.status}`);
  }

  return result.stdout || "";
}

function unique(values) {
  return Array.from(new Set(values));
}

function renderRefreshSortLine(state, statusBits, width) {
  const refreshText = state.refreshedAt
    ? `Refreshed at ${state.refreshedLabel || formatTime(state.refreshedAt)}`
    : state.busy
      ? "Refreshing..."
      : "Not refreshed yet";
  const accentColor = state.refreshedAt
    ? COLORS.green
    : state.busy
      ? COLORS.yellow
      : COLORS.dim;
  const sortOptions = [
    buildSortOption(SORT_MODE_MEMORY, state.sortMode, accentColor),
    buildSortOption(SORT_MODE_PID, state.sortMode, accentColor),
    buildSortOption(SORT_MODE_APP, state.sortMode, accentColor),
  ];

  if (!USE_COLOR) {
    const plainLine = [
      refreshText,
      `Sort by ${plainSortOptions(state.sortMode)}`,
      ...statusBits,
    ].join("  |  ");
    return truncateEnd(plainLine, width);
  }

  const segments = [
    colorize(accentColor, refreshText),
    colorize(COLORS.dim, " | Sort by "),
    sortOptions.join(colorize(COLORS.dim, ", ")),
  ];

  for (const statusBit of statusBits) {
    segments.push(colorize(COLORS.dim, " | "));
    segments.push(colorize(statusColor(state.statusLevel), statusBit));
  }

  return segments.join("");
}

function buildSortOption(sortMode, activeSortMode, accentColor) {
  const label = sortOptionLabel(sortMode);
  if (sortMode === activeSortMode) {
    return colorize(accentColor, label);
  }
  return colorize(COLORS.dim, label);
}

function plainSortOptions(activeSortMode) {
  return SORT_MODES.map((sortMode) => {
    const label = sortOptionLabel(sortMode);
    return sortMode === activeSortMode ? `[${label}]` : label;
  }).join(", ");
}

function sortOptionLabel(sortMode) {
  switch (sortMode) {
    case SORT_MODE_PID:
      return "pid (p)";
    case SORT_MODE_APP:
      return "app name (n)";
    case SORT_MODE_MEMORY:
    default:
      return "memory (m)";
  }
}

function sortableHeaderLabel(label, sortMode, activeSortMode) {
  const arrow =
    sortMode === activeSortMode
      ? sortMode === SORT_MODE_MEMORY
        ? "↓"
        : "↑"
      : " ";
  return `${label} ${arrow}`;
}

function sortRows(rows, sortMode) {
  return [...rows].sort((left, right) => compareRows(left, right, sortMode));
}

function compareRows(left, right, sortMode) {
  switch (sortMode) {
    case SORT_MODE_PID:
      return comparePid(left, right);
    case SORT_MODE_APP:
      return compareApp(left, right);
    case SORT_MODE_MEMORY:
    default:
      return compareMemory(left, right);
  }
}

function comparePid(left, right) {
  if (left.pid !== right.pid) {
    return left.pid - right.pid;
  }
  return compareMemory(left, right);
}

function compareMemory(left, right) {
  if (left.memoryKb !== right.memoryKb) {
    return right.memoryKb - left.memoryKb;
  }
  const appCompare = compareAppName(left.app, right.app);
  if (appCompare !== 0) {
    return appCompare;
  }
  return left.pid - right.pid;
}

function compareApp(left, right) {
  const appCompare = compareAppName(left.app, right.app);
  if (appCompare !== 0) {
    return appCompare;
  }
  if (left.memoryKb !== right.memoryKb) {
    return right.memoryKb - left.memoryKb;
  }
  return left.pid - right.pid;
}

function compareAppName(leftApp, rightApp) {
  const leftValue = normalizeAppSortValue(leftApp);
  const rightValue = normalizeAppSortValue(rightApp);
  return leftValue.localeCompare(rightValue);
}

function normalizeAppSortValue(app) {
  if (!app || app === "-") {
    return "\uffff";
  }
  return app.toLowerCase();
}

function formatSortMode(sortMode) {
  switch (sortMode) {
    case SORT_MODE_PID:
      return "pid";
    case SORT_MODE_APP:
      return "app";
    case SORT_MODE_MEMORY:
    default:
      return "memory";
  }
}

function formatMemoryKb(memoryKb) {
  if (!Number.isFinite(memoryKb) || memoryKb <= 0) {
    return "-";
  }

  if (memoryKb < 1024) {
    return `${memoryKb}K`;
  }

  const memoryMb = memoryKb / 1024;
  if (memoryMb < 1024) {
    if (memoryMb < 10) {
      return `${memoryMb.toFixed(1)}M`;
    }
    return `${Math.round(memoryMb)}M`;
  }

  const memoryGb = memoryMb / 1024;
  if (memoryGb < 10) {
    return `${memoryGb.toFixed(1)}G`;
  }
  return `${Math.round(memoryGb)}G`;
}

function formatMemoryDisplay(memoryKb, realMemoryKb) {
  return `${formatMemoryKb(memoryKb)}/${formatMemoryKb(realMemoryKb)}`;
}

function stripKnownExtensions(name) {
  return name.replace(/\.(c|m)?js$|\.(tsx?)$/i, "");
}

// Returns true when a flag token already contains its value joined with "="
// (e.g. --max-old-space-size=4096), meaning no separate next-argument is consumed.
function hasEmbeddedValue(token) {
  return token.startsWith("--") && token.includes("=");
}

// Names that look auto-generated (hex hashes, numeric IDs) and shouldn't
// be used as meaningful app identifiers.
function looksEphemeralName(value) {
  return /^[a-f0-9]{8,}$/i.test(value) || /^\d+$/.test(value);
}

function isEphemeralCwd(cwd) {
  if (!cwd) {
    return false;
  }

  const normalized = cwd.replace(/\\/g, "/");
  return isEphemeralPath(normalized);
}

function isEphemeralTarget(target) {
  if (!target) {
    return false;
  }

  return isEphemeralPath(target.replace(/\\/g, "/"));
}

// Paths under .npm, _npx, or node_modules/.bin are ephemeral install caches
// and should not be used to infer a project name.
function isEphemeralPath(normalized) {
  return (
    normalized.includes("/.npm/") ||
    normalized.includes("/_npx/") ||
    normalized.includes("/node_modules/.bin/")
  );
}

function pad(value, width) {
  return String(value).padEnd(width, " ");
}

function truncateEnd(value, width) {
  const text = String(value);
  if (width <= 0) {
    return "";
  }
  if (text.length <= width) {
    return text;
  }
  if (width <= 3) {
    return ".".repeat(width);
  }
  return `${text.slice(0, width - 3)}...`;
}

function shrinkMiddle(value, width) {
  const text = String(value);
  if (width <= 0) {
    return "";
  }
  if (text.length <= width) {
    return text;
  }
  if (width <= 3) {
    return ".".repeat(width);
  }

  const left = Math.ceil((width - 3) / 2);
  const right = Math.floor((width - 3) / 2);
  return `${text.slice(0, left)}...${text.slice(text.length - right)}`;
}

function colorize(color, value) {
  if (!USE_COLOR) {
    return value;
  }
  return `${color}${value}${COLORS.reset}`;
}

function statusColor(level) {
  switch (level) {
    case "error":
      return COLORS.red;
    case "warn":
      return COLORS.yellow;
    case "success":
      return COLORS.green;
    default:
      return COLORS.dim;
  }
}

function formatTime(date) {
  const unixSeconds = String(Math.floor(date.getTime() / 1000));
  const result = spawnSync("date", ["-r", unixSeconds, "+%X"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });

  if (!result.error && result.status === 0) {
    const output = (result.stdout || "").trim();
    if (output) {
      return output;
    }
  }

  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
