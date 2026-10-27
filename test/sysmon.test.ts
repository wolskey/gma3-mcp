/**
 * gma3_system_monitor: parsing of app_terminal `sysmon` output, the ring buffer with its cursor, the replay skip
 * after a reconnect, filters and repeat collapsing. The monitor is fed by hand; no terminal is started.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SystemMonitor,
  collapseRepeats,
  filterEntries,
  formatLine,
  parseSysmonLine,
  severityOf,
  systemMonitorTools,
  timeMs,
} from "../src/tools/sysmon.ts";
import { captureTools } from "./helpers/tool-harness.ts";
import type { ToolContext } from "../src/tools/context.ts";

const E = "\x1b";

function monitor(capacity = 100): SystemMonitor {
  return new SystemMonitor({ terminal: null, host: "127.0.0.1", capacity });
}

test("parses a timestamped line with prompt prefix and colours", () => {
  const p = parseSysmonLine(`Unconnected>11h21m03.048s          App : ${E}[92m3D Configuration${E}[97m`);
  assert.deepEqual(p, { time: "11h21m03.048s", source: "App", severity: "info", text: "3D Configuration" });
  const err = parseSysmonLine(`9h57m50.074s     MainTask : ${E}[91mRDM Fixture Error${E}[97m`);
  assert.equal(err?.severity, "error");
  assert.equal(err?.source, "MainTask");
  assert.equal(parseSysmonLine("Terminal started. type 'exit' to quit"), null);
});

test("severity from SGR codes", () => {
  assert.equal(severityOf(`${E}[91mx`), "error");
  assert.equal(severityOf(`${E}[1;31mx`), "error");
  assert.equal(severityOf(`${E}[93mx`), "warning");
  assert.equal(severityOf(`${E}[96mx`), "info");
  assert.equal(severityOf("plain"), "info");
});

test("time ordering", () => {
  assert.equal(timeMs("1h00m01.500s"), 3601500);
  assert.ok(Number.isNaN(timeMs("x")));
});

test("buffer: chatter before connect, continuation, cursor, capacity", () => {
  const m = monitor(3);
  m.feed("TerminalApplication is starting components\nUnconnected>");
  assert.equal(m.status().connected, false);
  assert.deepEqual(m.terminalLog, ["TerminalApplication is starting components"]);
  m.feed("10h00m00.000s App : one\n10h00m01.000s App : two\n  second line\n10h00m0");
  m.feed("2.000s WebServer : three\n");
  assert.equal(m.status().connected, true);
  assert.deepEqual(m.since().map((e) => e.text), ["one", "two\nsecond line", "three"]);
  assert.deepEqual(m.since(2).map((e) => e.seq), [3]);
  m.feed("10h00m03.000s App : four\n");
  assert.deepEqual(m.since().map((e) => e.seq), [2, 3, 4]);
  assert.equal(m.status().lastSeq, 4);
});

test("filters and collapse", () => {
  const m = monitor();
  m.feed(
    [
      "1h00m00.000s MainTask : " + E + "[91mRDM error" + E + "[97m",
      "1h00m01.000s MainTask : " + E + "[91mRDM error" + E + "[97m",
      "1h00m02.000s App : " + E + "[93mlow disk" + E + "[97m",
      "1h00m03.000s WebServer : started",
      "",
    ].join("\n"),
  );
  const all = m.since();
  assert.equal(filterEntries(all, { severity: "error" }).length, 2);
  assert.equal(filterEntries(all, { severity: "warning" }).length, 3);
  assert.equal(filterEntries(all, { contains: "webserver" }).length, 1);
  assert.equal(filterEntries(all, { match: /disk/i }).length, 1);
  assert.equal(filterEntries(all, { sources: ["app"] }).length, 1);
  const c = collapseRepeats(all);
  assert.equal(c.length, 3);
  assert.equal(c[0].repeated, 2);
  assert.equal(c[0].seq, 2);
  assert.equal(formatLine(c[0]), "#2 1h00m00.000s [E] MainTask: RDM error (x2 until 1h00m01.000s)");
});

test("tool returns lines, cursor and waits for new ones", async () => {
  const m = monitor();
  m.feed("1h00m00.000s App : hello\n");
  // ensureStarted would spawn the terminal; the hand-fed monitor stands in for a connected one.
  m.ensureStarted = async () => {};
  Object.defineProperty(m, "running", { get: () => true });
  const tools = captureTools(systemMonitorTools(m), {} as ToolContext);
  const tool = tools.get("gma3_system_monitor")!;
  const first = JSON.parse((await tool.call({})).content[0].text as string);
  assert.deepEqual(first.entries, ["#1 1h00m00.000s [I] App: hello"]);
  assert.equal(first.lastSeq, 1);
  setTimeout(() => m.feed("1h00m05.000s App : " + E + "[91mboom" + E + "[97m\n"), 30);
  const next = JSON.parse((await tool.call({ after: 1, wait_ms: 2000, severity: "error" })).content[0].text as string);
  assert.deepEqual(next.entries, ["#2 1h00m05.000s [E] App: boom"]);
  const bad = await tool.call({ match: "(" });
  assert.equal(bad.isError, true);
});
