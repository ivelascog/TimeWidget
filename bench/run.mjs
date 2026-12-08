#!/usr/bin/env node
// npm run bench — see bench/README.md. Launches a fresh headed Chromium per
// (cell, repetition), with vsync and the frame-rate limit off, and appends one
// JSON line per run so an interrupted session can be resumed.
import { chromium } from "@playwright/test";
import { parseArgs } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { listMonitors, selectMonitor, positionWindow, grantWindowManagement } from "./monitor.mjs";
import { startFrameTrace, DEFAULT_TRACE_BUFFER_KB, isTraceBufferLoss } from "./recording.mjs";
import { collectEnvironment, gpuStatus, checkGate, checkPreflight } from "./env.mjs";
import { buildCells, orderRuns, shouldSkip, pendingRuns, seriesKey, cellKey } from "./plan.mjs";
import { presentedFrames, presentedResult, frameStageBusy, frameCosts, pacingCheck } from "./trace.mjs";
import { summarize } from "./stats.mjs";
import {
  headlineMs,
  aggregateCell,
  SHEET_COLUMNS,
  toSheetRow,
  scalingSummary,
} from "./stats.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values: opt } = parseArgs({
  options: {
    // npm.ps1 can consume the -- separator in PowerShell, leaving --quick
    // in npm's configuration rather than in this script's argv.
    quick: { type: "boolean", default: process.env.npm_config_quick === "true" },
    reps: { type: "string" },
    adapters: { type: "string" },
    lines: { type: "string" },
    groups: { type: "string" },
    frames: { type: "string", default: "300" },
    warmup: { type: "string", default: "60" },
    seed: { type: "string", default: "1" },
    channel: { type: "string" },
    monitor: { type: "string" },
    "allow-software-raster": { type: "boolean", default: false },
    resume: { type: "string" },
    out: { type: "string", default: path.join(ROOT, "bench", "results") },
  },
});

const list = (s, f = Number) => s.split(",").map((x) => f(x.trim()));
const config = opt.quick
  ? {
      adapters: ["timewidget"],
      lines: [1000, 2500, 5000, 7500, 10000, 12500, 15000, 17500, 20000, 22500, 25000, 50000],
      mainPoints: 20,
      sweepLines: 5000,
      sweepPoints: [],
      groups: [1],
      reps: 2,
    }
  : {
      adapters: ["timewidget", "canvas", "svg", "vegalite"],
      lines: [1000, 2000, 5000, 10000, 20000, 50000, 100000],
      mainPoints: 20,
      sweepLines: 5000,
      sweepPoints: [100, 500],
      groups: [1, 3],
      reps: 5,
    };
if (opt.adapters) config.adapters = list(opt.adapters, String);
if (opt.lines) config.lines = list(opt.lines);
if (opt.groups) config.groups = list(opt.groups);
if (opt.reps) config.reps = Number(opt.reps);
const frames = Number(opt.frames);
const warmupFrames = Number(opt.warmup);
const allowSoftwareRaster = opt["allow-software-raster"];
// Vsync off: frame time then measures the widget, not the monitor (a 120 Hz
// and a 60 Hz screen agreed within ~3% in the spike; with vsync on they
// differed 2x).
const BROWSER_ARGS = ["--disable-gpu-vsync", "--disable-frame-rate-limit", "--window-size=1300,950"];
let selectedMonitor = null;

const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
const outFile = opt.resume || path.join(opt.out, `${os.hostname()}-${stamp}.jsonl`);

const readRecords = () =>
  fs.existsSync(outFile)
    ? fs
        .readFileSync(outFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const write = (record) => fs.appendFileSync(outFile, JSON.stringify(record) + "\n");

async function launch(pageUrl) {
  const browser = await chromium.launch({ headless: false, channel: opt.channel, args: BROWSER_ARGS });
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    if (opt.monitor !== undefined) await grantWindowManagement(page, pageUrl);
    return { browser, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function openHarness(page, url) {
  await page.goto(url);
  await page.waitForFunction(() => typeof window.benchCell === "function");
  if (selectedMonitor) await positionWindow(page, selectedMonitor);
  await page.bringToFront();
}

const pageState = (page) =>
  page.evaluate(() => ({
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    crossOriginIsolated: window.crossOriginIsolated,
  }));

async function gate(browser, page) {
  return checkGate(Object.assign({}, await gpuStatus(browser), await pageState(page)), { allowSoftwareRaster });
}

async function setup(pageUrl) {
  const { browser, page } = await launch(pageUrl);
  try {
    await openHarness(page, pageUrl);
    const g = await gate(browser, page);
    if (!g.ok) throw new Error("Environment rejected: " + g.reasons.join("; "));
    if (!readRecords().some((r) => r.type === "environment")) {
      const env = await collectEnvironment(browser, page, { argv: process.argv.slice(2) });
      write({ type: "environment", softwareRaster: allowSoftwareRaster, config, frames, warmupFrames, monitor: selectedMonitor, ...env });
    }
    // Every adapter must answer the same query; naive baselines exactly.
    for (const groups of config.groups) {
      const counts = await page.evaluate((o) => window.benchPreflight(o), {
        adapters: config.adapters,
        lines: 1000,
        points: 20,
        groups,
      });
      const check = checkPreflight(counts);
      write({ type: "preflight", groups, counts, vegaliteAgreement: check.vegaliteAgreement, errors: check.errors });
      if (!check.ok) throw new Error(`Preflight (groups=${groups}): ${check.errors.join("; ")}`);
      if (check.vegaliteAgreement !== null) {
        console.log(`preflight groups=${groups}: Vega-Lite agrees on ${(check.vegaliteAgreement * 100).toFixed(1)}%`);
      }
    }
    // Discarded warm-up cell: first-run disk and GPU shader caches.
    await page.evaluate((o) => window.benchCell(o), {
      adapter: config.adapters[0],
      lines: config.lines[0],
      points: config.mainPoints,
      groups: 1,
      frames,
      warmupFrames,
    });
  } finally {
    await browser.close();
  }
}

// No single run may hang the session: the in-page budget bounds load and
// frames, this bounds everything else (e.g. a renderer that stops answering).
const RUN_TIMEOUT_MS = 5 * 60 * 1000;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`run exceeded ${ms / 1000} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// A crash is recorded, not thrown: the session continues, and shouldSkip
// keeps --resume from retrying the same cell forever.
// Pacing gaps tried in order: if a stage's work does not fit in its frame's
// slot (or frames still drop), the run is repeated with a doubled gap.
const PACE_STEPS_MS = [10, 20, 40, 80, 160, 320, 640];

async function runOneSafely(pageUrl, cell, rep) {
  const attempts = [];
  let traceBufferSizeInKb = DEFAULT_TRACE_BUFFER_KB;
  try {
    for (const paceMs of PACE_STEPS_MS) {
      let record;
      console.log(`Measuring ${cellKey(cell)} rep ${rep}: pace ${paceMs} ms`);
      try {
        record = await withTimeout(runOne(pageUrl, cell, rep, paceMs, traceBufferSizeInKb), RUN_TIMEOUT_MS);
      } catch (error) {
        if (!isTraceBufferLoss(error) || traceBufferSizeInKb !== DEFAULT_TRACE_BUFFER_KB) throw error;
        // Retry once in a fresh browser with a larger buffer, at the same pace.
        // Never accept an incomplete trace or overwrite its earliest events.
        traceBufferSizeInKb *= 2;
        console.warn(`Trace buffer filled for ${cellKey(cell)}; retrying with ${traceBufferSizeInKb / 1024} MiB`);
        record = await withTimeout(runOne(pageUrl, cell, rep, paceMs, traceBufferSizeInKb), RUN_TIMEOUT_MS);
      }
      if (record.type !== "run" || !record.pacing || record.pacing.ok) {
        if (attempts.length) record.pacingAttempts = attempts;
        return record;
      }
      attempts.push({ paceMs, reason: record.pacing.reason });
      console.log(`Repeating ${cellKey(cell)}: ${record.pacing.reason}; increasing pacing gap`);
    }
    return { type: "reject", cell, rep, reasons: ["pacing never let every stage finish"], pacingAttempts: attempts };
  } catch (e) {
    if (isTraceBufferLoss(e)) {
      return { type: "reject", cell, rep, reasons: [e.message], pacingAttempts: attempts };
    }
    return { type: "crash", cell, rep, error: String(e && e.message ? e.message : e), pacingAttempts: attempts };
  }
}

async function runOne(pageUrl, cell, rep, paceMs, traceBufferSizeInKb) {
  const runnerMs = {};
  let phaseStarted = performance.now();
  const finishPhase = (name) => {
    const now = performance.now();
    runnerMs[name] = now - phaseStarted;
    phaseStarted = now;
  };
  const { browser, page } = await launch(pageUrl);
  finishPhase("launch");
  try {
    await openHarness(page, pageUrl);
    const g = await gate(browser, page);
    finishPhase("prepare");
    if (!g.ok) return { type: "reject", cell, rep, reasons: g.reasons };
    // Marks, swaps, and top-level tasks per thread. Recording the task events
    // did not change main-thread timings measurably (2.81 vs 2.76 ms).
    let trace;
    await page.exposeFunction("__benchStartTrace", async () => {
      const start = performance.now();
      trace = await startFrameTrace(browser, { traceBufferSizeInKb });
      runnerMs.traceStart = performance.now() - start;
    });
    const result = await page.evaluate(
      (o) => window.benchCell(Object.assign({}, o, { beforeTrace: () => window.__benchStartTrace() })),
      Object.assign({}, cell, { frames, warmupFrames, paceMs })
    );
    finishPhase("measurement");
    runnerMs.measurement -= runnerMs.traceStart || 0;
    console.log(`Frames finished for ${cellKey(cell)}; downloading Chrome trace`);
    const events = trace ? await trace.stop() : [];
    finishPhase("traceRead");
    console.log(`Trace downloaded in ${(runnerMs.traceRead / 1000).toFixed(1)} s (${events.length} events); analysing`);
    const presented = presentedFrames(events);
    if (!result.visible || !result.focused || result.focusLost) {
      return { type: "reject", cell, rep, reasons: ["lost visibility or focus during the run"] };
    }
    if (result.measuredFrames > 0) {
      const p = presentedResult(presented, result.measuredFrames);
      if (p.error) return { type: "reject", cell, rep, reasons: [p.error] };
      delete p.presentedMs; // swap intervals are diagnostics only now
      Object.assign(result, p);
      const busy = frameStageBusy(events);
      if (!busy) return { type: "reject", cell, rep, reasons: ["trace has no per-frame marks"] };
      const costs = frameCosts(result.frames, busy.stages);
      result.frameCostMs = summarize(costs.costMs);
      result.gpuMs = summarize(costs.gpuMs);
      result.bottleneck = Object.entries(costs.bottleneck).sort((a, b) => b[1] - a[1])[0][0];
      result.bottleneckFrames = costs.bottleneck;
      result.pacing = pacingCheck(busy, result.presentedRatio);
    }
    finishPhase("analysis");
    return Object.assign({ type: "run", cell, rep, runnerMs }, result);
  } finally {
    phaseStarted = performance.now();
    await browser.close();
    finishPhase("close");
    console.log(`Runner times: ${Object.entries(runnerMs).map(([name, ms]) => `${name} ${(ms / 1000).toFixed(2)} s`).join(", ")}`);
  }
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  return typeof v === "string" && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v);
}

function writeSummary() {
  const runs = readRecords().filter((r) => r.type === "run");
  const byCell = new Map();
  for (const r of runs) {
    const k = cellKey(r.cell);
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k).push(r);
  }
  const cells = [...byCell.values()]
    .map(aggregateCell)
    .sort((a, b) => seriesKey(a).localeCompare(seriesKey(b)) || a.lines - b.lines);
  const base = outFile.replace(/\.jsonl$/, "");
  const csv = [SHEET_COLUMNS, ...cells.map(toSheetRow)].map((row) => row.map(csvCell).join(",")).join("\n");
  fs.writeFileSync(base + ".csv", csv + "\n");

  const scaling = scalingSummary(cells);
  fs.writeFileSync(base + ".summary.json", JSON.stringify({ cells, scaling }, null, 2));
  console.log(`wrote ${base}.csv and ${base}.summary.json`);
}

async function main() {
  const server = await startServer(ROOT);
  const pageUrl = `${server.url}/bench/page.html`;
  try {
    if (opt.monitor !== undefined) {
      // Discovery uses the same headed Chrome and local origin as measurement.
      const { browser, page } = await launch(pageUrl);
      let monitors;
      try {
        await page.goto(pageUrl);
        monitors = await listMonitors(page);
      } finally {
        await browser.close();
      }
      if (opt.monitor === "list") {
        monitors.forEach((m, i) => console.log(
          `${i + 1}: ${m.name}${m.primary ? " (primary)" : ""} — ${m.width}x${m.height} at ${m.left},${m.top}`
        ));
        return;
      }
      selectedMonitor = selectMonitor(monitors, opt.monitor);
      console.log(`Monitor ${opt.monitor}: ${selectedMonitor.name}`);
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    await setup(pageUrl);
    const ordered = orderRuns(buildCells(config), config.reps, Number(opt.seed));
    const todo = pendingRuns(
      ordered,
      readRecords().filter((r) => r.type === "run")
    );
    console.log(`${todo.length} runs to do -> ${outFile}`);
    let i = 0;
    for (const { cell, rep } of todo) {
      i++;
      if (shouldSkip(cell, readRecords().filter((r) => r.type === "run" || r.type === "crash"))) {
        write({ type: "skip", cell, rep });
        continue;
      }
      const record = await runOneSafely(pageUrl, cell, rep);
      write(record);
      if (record.type === "reject") {
        console.warn(`[${i}/${todo.length}] REJECTED ${cellKey(cell)} rep ${rep}: ${record.reasons.join("; ")}`);
      } else if (record.type === "crash") {
        console.warn(`[${i}/${todo.length}] CRASHED ${cellKey(cell)} rep ${rep}: ${record.error}`);
      } else if (record.measuredFrames === 0) {
        console.log(`[${i}/${todo.length}] ${cellKey(cell)} rep ${rep}: no frames within the budget (truncated)`);
      } else {
        const f = headlineMs(record);
        const ratio = record.presentedRatio === undefined || record.presentedRatio === null ? "?" : record.presentedRatio.toFixed(2);
        console.log(
          `[${i}/${todo.length}] ${cellKey(cell)} rep ${rep}: p50 ${f.p50.toFixed(2)} ms, p95 ${f.p95.toFixed(2)} ms,` +
            ` presented ${ratio}` + (record.truncated ? " (truncated)" : "")
        );
      }
    }
    writeSummary();
  } finally {
    await server.close();
  }
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
