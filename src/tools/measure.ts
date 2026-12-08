/**
 * gma3_measure_effect: how fast an effect really runs on the DMX output, compared with the tempo it should have.
 *
 * Samples the output values of a few fixtures (bridge op fixtureOutput, as gma3_observe_values) every interval_ms
 * for `seconds`, picks the channel that moves most (or the one asked for), resamples it to an even grid and estimates
 * the period twice: the first autocorrelation peak and the mean interval between rising crossings of its middle. With
 * bpm (and measure, beats per cycle) the expected period 60 / bpm x measure is compared. A universe that is not
 * granted (onPC without MA hardware) gives no values: the tool says so instead of measuring zeros.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { json, type RegisterTools } from "./context.js";

export interface Series {
  key: string;
  attribute?: string;
  t: number[];
  v: number[];
}

/** Even resampling (linear) of a timed series. */
export function resample(t: number[], v: number[], dt: number): number[] {
  const out: number[] = [];
  if (t.length < 2) return out;
  let j = 0;
  for (let x = t[0]; x <= t[t.length - 1]; x += dt) {
    while (j < t.length - 2 && t[j + 1] < x) j++;
    const a = t[j];
    const b = t[j + 1];
    const f = b > a ? (x - a) / (b - a) : 0;
    out.push(v[j] + (v[j + 1] - v[j]) * Math.min(1, Math.max(0, f)));
  }
  return out;
}

/** The period in samples from the first autocorrelation peak after the first negative lobe, or undefined. */
export function autocorrPeriod(x: number[]): number | undefined {
  const n = x.length;
  if (n < 8) return undefined;
  const m = x.reduce((s, y) => s + y, 0) / n;
  const d = x.map((y) => y - m);
  const e = d.reduce((s, y) => s + y * y, 0);
  if (e === 0) return undefined;
  const ac = (lag: number) => d.slice(0, n - lag).reduce((s, y, i) => s + y * d[i + lag], 0) / e;
  let lag = 1;
  while (lag < n / 2 && ac(lag) > 0) lag++;
  let best = -Infinity;
  let at: number | undefined;
  for (; lag < Math.floor((n * 2) / 3); lag++) {
    const c = ac(lag);
    if (c > best) {
      best = c;
      at = lag;
    } else if (best > 0.2 && c < best - 0.05) break;
  }
  if (at === undefined || best < 0.2) return undefined;
  // Parabolic refinement around the peak.
  const y0 = ac(at - 1);
  const y1 = ac(at);
  const y2 = ac(at + 1);
  const den = y0 - 2 * y1 + y2;
  return den !== 0 ? at + (0.5 * (y0 - y2)) / den : at;
}

/** Mean time between rising crossings of the middle of the range (seconds), or undefined. */
export function crossingPeriod(t: number[], v: number[]): number | undefined {
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  if (hi - lo <= 0) return undefined;
  const mid = (lo + hi) / 2;
  const ups: number[] = [];
  for (let i = 1; i < v.length; i++) if (v[i - 1] < mid && v[i] >= mid) ups.push(t[i - 1] + ((mid - v[i - 1]) / (v[i] - v[i - 1])) * (t[i] - t[i - 1]));
  if (ups.length < 2) return undefined;
  return (ups[ups.length - 1] - ups[0]) / (ups.length - 1);
}

export function analyze(s: Series, dt: number, expected?: number) {
  const even = resample(s.t, s.v, dt);
  const lagSamples = autocorrPeriod(even);
  const ac = lagSamples !== undefined ? lagSamples * dt : undefined;
  const cr = crossingPeriod(s.t, s.v);
  const period = ac ?? cr;
  const r = (n: number | undefined, d = 3) => (n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);
  return {
    channel: s.key,
    attribute: s.attribute ?? null,
    range: [Math.min(...s.v), Math.max(...s.v)],
    period_s: r(period),
    period_autocorr_s: r(ac),
    period_crossings_s: r(cr),
    frequency_hz: period ? r(1 / period) : null,
    bpm_equivalent: period ? r(60 / period, 1) : null,
    ...(expected ? { expected_period_s: r(expected), error_pct: period ? r(((period - expected) / expected) * 100, 1) : null } : {}),
  };
}

export async function sampleOutput(bridge: Gma3Bridge, fixtures: string[], o: { seconds: number; intervalMs: number; attribute?: string }, t: number) {
  const series = new Map<string, Series>();
  let unreadable = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < o.seconds * 1000) {
    const started = Date.now();
    for (const f of fixtures) {
      const res = (await bridge.request("fixtureOutput", { ref: `Fixture ${f}`, nonzeroOnly: false, limit: 2000, offset: 0 }, t)) as { channels?: Array<Record<string, unknown>> };
      const at = (Date.now() - t0) / 1000;
      for (const c of res.channels ?? []) {
        if (o.attribute && String(c.attribute ?? "").toLowerCase() !== o.attribute.toLowerCase()) continue;
        if (typeof c.value !== "number") {
          unreadable++;
          continue;
        }
        const key = `${f}|${c.channel ?? c.rtIndex}`;
        let s = series.get(key);
        if (!s) series.set(key, (s = { key, attribute: c.attribute as string | undefined, t: [], v: [] }));
        s.t.push(at);
        s.v.push(c.value as number);
      }
    }
    const wait = o.intervalMs - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  return { series: [...series.values()], unreadable };
}

export const registerMeasureTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_measure_effect",
    {
      title: "Measure an effect's speed on the DMX output",
      description:
        "OBSERVES OVER TIME, read-only: samples the DMX output of 1-4 fixtures (attribute: only that one, e.g. Dimmer) every interval_ms (default 40) for seconds (default 4, max 20), takes the channel(s) that move most and estimates the effect's period (autocorrelation, and rising crossings as a check), frequency and BPM; with bpm (and measure = beats per cycle, default 1) the expected period 60/bpm x measure and the error in percent. " +
        "Start the playback first. A universe that is not granted (onPC without MA hardware) has no output values: the tool says so. Sampling over the bridge is limited to roughly 20-30 reads per second: periods under about 0.2 s cannot be resolved.",
      inputSchema: {
        fixtures: z.array(z.union([z.string(), z.number()])).min(1).max(4),
        attribute: z.string().optional(),
        seconds: z.number().min(1).max(20).optional(),
        interval_ms: z.number().int().min(20).max(1000).optional(),
        bpm: z.number().positive().optional(),
        measure: z.number().positive().optional(),
        channels: z.number().int().min(1).max(8).optional().describe("How many of the most moving channels to report (default 3)"),
      },
    },
    async (args) => {
      try {
        const interval = args.interval_ms ?? 40;
        const { series, unreadable } = await sampleOutput(ctx.bridge, args.fixtures.map(String), { seconds: args.seconds ?? 4, intervalMs: interval, attribute: args.attribute }, ctx.requestTimeoutMs);
        if (!series.length) return { ...json({ measured: false, reason: unreadable ? "the output has no readable values (is the universe granted? onPC without MA hardware outputs nothing)" : "no channel matched" }), isError: true };
        const moving = series.filter((s) => Math.max(...s.v) - Math.min(...s.v) > 0).sort((a, b) => Math.max(...b.v) - Math.min(...b.v) - (Math.max(...a.v) - Math.min(...a.v)));
        if (!moving.length) return json({ measured: false, reason: "no channel changed while sampling (is the effect running?)", channels: series.length });
        const expected = args.bpm ? (60 / args.bpm) * (args.measure ?? 1) : undefined;
        const samples = Math.round(moving[0].t.length);
        const results = moving.slice(0, args.channels ?? 3).map((s) => analyze(s, interval / 1000, expected));
        return json({ measured: true, samples, effective_interval_ms: Math.round(((moving[0].t[moving[0].t.length - 1] - moving[0].t[0]) / Math.max(1, samples - 1)) * 1000), results });
      } catch (err) {
        return { ...json({ error: (err as Error).message }), isError: true };
      }
    },
  );
};
