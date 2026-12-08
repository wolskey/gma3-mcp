/**
 * gma3_store_view: a user view (window layout) from a list of windows, imported into the View pool and put on a
 * view button (onPC 2.5.1, live 2026-12-03..08).
 *
 * The console takes a view as an XML file in gma3_library/userprofiles/views (the format an export writes:
 * <GMA3 DataVersion><View Name ScreenContentMask><ViewWidget Name X Y W H .../></View></GMA3>), imported with
 * `Import View Library "<file>" At View n`. A view is not on the view bar until `Assign View n At ViewButton s.k`.
 * Window names are the console's widget types (shared/resource/default_window_types.xml): Window3D, WindowTimecode,
 * WindowTimecodePool, WindowSoundPool, WindowSequencePool, WindowSequenceSheet, WindowMasters, ...
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { json, type RegisterTools } from "./context.js";
import { libraryDir } from "./sound.js";

/** Widget types of onPC 2.5.1 (default_window_types.xml); another name is refused unless allow_unknown_windows. */
export const WINDOW_TYPES = new Set(
  ("Window3D WindowAgenda WindowAlignBar WindowAppearancePool WindowAtFilter WindowCameraPool WindowClock WindowCloning WindowCommandLine WindowCommandWingBar " +
    "WindowConfigurationPool WindowContentSheet WindowCustomMasterSection WindowDataPool WindowDmxSheet WindowEncoderBar WindowEncoderBarPool WindowFilterPool " +
    "WindowFixtureSheet WindowGelPool WindowGeneratorBitmapPool WindowGeneratorRandomPool WindowGoboPool WindowGroupPool WindowHelpViewer WindowImagePool WindowInfo " +
    "WindowLayoutPool WindowLayoutView WindowMacroPool WindowMasters WindowMatricks WindowMatricksPool WindowMeshPool WindowMessageCenter WindowOops WindowPagePool " +
    "WindowPhaserEditor WindowPlaybacks WindowPluginPool WindowQuickeyPool WindowRDM WindowRecipeEditor WindowRenderQualityPool WindowRunningPlaybacks WindowScribblePool " +
    "WindowSelectionBar WindowSelectionView WindowSequencePool WindowSequenceSheet WindowShapePool WindowSmartView WindowSound WindowSoundPool WindowSpecialDialog " +
    "WindowStepBar WindowSymbolPool WindowSystemMonitor WindowSysteminfo WindowTagPool WindowTimecode WindowTimecodePool WindowTimecodeSlotPool WindowTimerPool " +
    "WindowTrackpad WindowUniversePool WindowUserPool WindowVideoPool WindowViewPool WindowWorldPool WindowXkeys").split(" "),
);

/** Short names: "3d" -> Window3D, "timecode" -> WindowTimecode, "sound_pool" -> WindowSoundPool. */
export function windowType(name: string): string {
  const raw = name.trim();
  if (WINDOW_TYPES.has(raw)) return raw;
  const key = raw.replace(/^window/i, "").replace(/[_\s-]+/g, "").toLowerCase();
  for (const t of WINDOW_TYPES) if (t.slice(6).toLowerCase() === key) return t;
  return raw;
}

export const windowSchema = z.object({
  window: z.string().describe('Widget type, e.g. "Window3D", "WindowTimecode", "WindowSoundPool" (or short: "3d", "timecode", "sound_pool")'),
  x: z.number().int().min(0).max(200),
  y: z.number().int().min(0).max(200),
  w: z.number().int().min(1).max(200),
  h: z.number().int().min(1).max(200),
  camera: z.string().optional().describe("Window3D: camera name"),
  render_quality: z.string().optional().describe("Window3D: e.g. Gobo"),
  stage: z.string().optional().describe("Window3D: stage name or All"),
  snap: z.boolean().optional().describe("SnapToBlockSize (default yes for pools)"),
});
export type ViewWindow = z.infer<typeof windowSchema>;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The view XML in the console's export format. */
export function viewXml(o: { name: string; windows: ViewWindow[]; screen?: number; dataVersion?: string }): string {
  const lines = [`<?xml version='1.0' encoding='UTF-8'?>`, `<GMA3 DataVersion="${esc(o.dataVersion ?? "2.5.1.1")}">`, `    <View Name="${esc(o.name)}" ScreenContentMask="${o.screen ?? 1}" RequestedW="Default" RequestedH="Default">`];
  for (const w of o.windows) {
    const type = windowType(w.window);
    const snap = w.snap ?? /Pool$/.test(type);
    const attrs = `Name="${esc(type)}" Display="1" X="${w.x}" Y="${w.y}" W="${w.w}" H="${w.h}" MinW="4" MinH="4"${snap ? ' SnapToBlockSize="Yes"' : ""}`;
    if (type === "Window3D") {
      lines.push(`        <ViewWidget ${attrs}>`, `            <View3DSettings RequestDefaultTitlebuttons="No" ShowFPS="No">`);
      if (w.camera) lines.push(`                <Camera>${esc(w.camera)}</Camera>`);
      lines.push(`                <RenderQuality>${esc(w.render_quality ?? "Gobo")}</RenderQuality>`, `                <Stage>${esc(w.stage ?? "All")}</Stage>`, `            </View3DSettings>`, `        </ViewWidget>`);
    } else lines.push(`        <ViewWidget ${attrs} />`);
  }
  lines.push("    </View>", "</GMA3>", "");
  return lines.join("\n");
}

/** Overlapping windows (the console stacks them; usually a mistake). */
export function overlaps(windows: ViewWindow[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < windows.length; i++)
    for (let j = i + 1; j < windows.length; j++) {
      const a = windows[i];
      const b = windows[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${windowType(a.window)} and ${windowType(b.window)} overlap`);
    }
  return out;
}

/** Ready layouts on a 36 x 20 block screen. */
export function presetWindows(layout: "timecode" | "programming", camera?: string): ViewWindow[] {
  const cam = camera ? { camera } : {};
  if (layout === "timecode") {
    return [
      { window: "WindowTimecodePool", x: 0, y: 0, w: 12, h: 2 },
      { window: "WindowSoundPool", x: 12, y: 0, w: 12, h: 2 },
      { window: "WindowSequencePool", x: 24, y: 0, w: 12, h: 2 },
      { window: "Window3D", x: 0, y: 2, w: 22, h: 11, ...cam },
      { window: "WindowSequenceSheet", x: 22, y: 2, w: 9, h: 11 },
      { window: "WindowMasters", x: 31, y: 2, w: 5, h: 11 },
      { window: "WindowTimecode", x: 0, y: 13, w: 36, h: 7 },
    ];
  }
  return [
    { window: "WindowGroupPool", x: 0, y: 0, w: 18, h: 5 },
    { window: "WindowPresetPool", x: 18, y: 0, w: 18, h: 5 },
    { window: "Window3D", x: 0, y: 5, w: 24, h: 15, ...cam },
    { window: "WindowSequenceSheet", x: 24, y: 5, w: 12, h: 15 },
  ];
}

export const viewFileName = (name: string) => `${name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "view"}.xml`;

export interface StoreViewArgs {
  view: number;
  name: string;
  windows?: ViewWindow[];
  layout?: "timecode" | "programming";
  camera?: string;
  screen?: number;
  view_button?: string | number;
  replace?: boolean;
  allow_unknown_windows?: boolean;
  exclusive?: boolean;
  preview?: boolean;
}

export async function storeView(bridge: Gma3Bridge, a: StoreViewArgs, t: number, env: NodeJS.ProcessEnv = process.env): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  const operation = "store_view";
  const steps: Array<Record<string, unknown>> = [];
  const done = (outcome: string, summary: string, extra: Record<string, unknown> = {}) => ({ result: { operation, outcome, summary, steps, ...extra }, isError: outcome !== "succeeded" && outcome !== "preview" });
  if (!a.preview && a.exclusive !== true) return done("failed", "exclusive must be true");
  if (/["\\]/.test(a.name)) return done("failed", "the view name may not contain quotes or backslashes");
  if (!a.windows?.length && !a.layout) return done("failed", 'give windows or layout ("timecode", "programming")');
  a = { ...a, windows: a.windows?.length ? a.windows : presetWindows(a.layout!, a.camera) };
  const unknown = a.windows!.map((w) => windowType(w.window)).filter((t) => !WINDOW_TYPES.has(t));
  if (unknown.length && !a.allow_unknown_windows) return done("failed", `unknown window types: ${unknown.join(", ")} (known: ${[...WINDOW_TYPES].slice(0, 12).join(", ")}, ...); allow_unknown_windows: true sends them anyway`);
  const warnings = overlaps(a.windows!);
  const button = a.view_button === undefined ? undefined : String(a.view_button).includes(".") ? String(a.view_button) : `1.${a.view_button}`;
  if (button !== undefined && !/^\d+\.\d+$/.test(button)) return done("failed", 'view_button must be a number k (screen 1) or "s.k"');
  const xml = viewXml({ name: a.name, windows: a.windows!, screen: a.screen });
  const dir = path.join(libraryDir(env), "userprofiles", "views");
  const file = viewFileName(a.name);
  const commands = [
    ...(a.replace ? [`Delete View ${a.view} /NoConfirmation`] : []),
    `Import View Library "${file}" At View ${a.view} /NoConfirmation`,
    ...(button ? [`Assign View ${a.view} At ViewButton ${button}`] : []),
  ];
  if (a.preview) return done("preview", "preview: nothing was written or sent", { xml, file: path.join(dir, file), commands, warnings });

  let before: { name?: string } | null = null;
  try {
    before = (await bridge.request("object", { ref: `View ${a.view}`, properties: false }, t)) as { name?: string };
  } catch {
    before = null;
  }
  if (before && !a.replace) return done("failed", `View ${a.view} exists ("${before.name ?? "?"}"); give replace: true or another number`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), xml, "utf8");
  steps.push({ name: "write_xml", status: "succeeded", file: path.join(dir, file) });
  for (const command of commands) {
    if (command.startsWith("Delete View") && !before) continue;
    try {
      const reply = await bridge.request("cmd", { command }, t);
      steps.push({ name: command.split(" ")[0].toLowerCase(), status: "succeeded", command, reply });
    } catch (err) {
      steps.push({ name: command.split(" ")[0].toLowerCase(), status: "failed", command, error: (err as Error).message });
      return done("failed", `${command} failed: ${(err as Error).message}`, { warnings });
    }
  }
  let after: { name?: string; class?: string } | null = null;
  try {
    after = (await bridge.request("object", { ref: `View ${a.view}`, properties: false }, t)) as { name?: string };
  } catch {
    after = null;
  }
  const good = !!after && String(after.name ?? "").trim() === a.name.trim();
  steps.push({ name: "read_back", status: good ? "succeeded" : "failed", view: after });
  if (!good) return done("failed", after ? `View ${a.view} reads "${after.name}", not "${a.name}"` : `View ${a.view} does not exist after the import`, { warnings });
  return done("succeeded", `View ${a.view} "${a.name}" imported${button ? ` and assigned to view button ${button}` : ""} (the button assignment is not read back)`, { warnings });
}

export const registerViewTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_store_view",
    {
      title: "Store a user view (window layout)",
      description:
        "Create View <view> from a list of windows ({window, x, y, w, h} in screen blocks; a 1920x1080 onPC screen is about 36 x 20; Window3D takes camera, render_quality, stage): " +
        "writes the view XML into gma3_library/userprofiles/views (GMA3_LIBRARY_DIR), imports it with Import View Library ... At View n, reads the view back by name and, with view_button (k or \"s.k\"), puts it on the view bar with Assign View n At ViewButton s.k (a view is not on the bar without it). " +
        "Window types are the console's widget names (Window3D, WindowTimecode, WindowTimecodePool, WindowSoundPool, WindowSequencePool, WindowSequenceSheet, WindowMasters, WindowPlaybacks, ...; short forms like \"3d\", \"timecode\", \"sound_pool\"). " +
        "An existing view is refused unless replace: true. Overlapping windows are reported as warnings. preview: true returns the XML and commands only. Requires exclusive: true.",
      inputSchema: {
        view: z.number().int().min(1).max(9999),
        name: z.string().min(1),
        windows: z.array(windowSchema).min(1).max(32).optional(),
        layout: z.enum(["timecode", "programming"]).optional().describe("A ready layout instead of windows: timecode (TC/Sound/Sequence pools, 3D, sequence sheet, masters, timecode editor) or programming (groups, presets, 3D, sequence sheet)"),
        camera: z.string().optional().describe("With layout: the 3D window's camera (e.g. one framed by gma3_frame_camera)"),
        screen: z.number().int().min(1).max(8).optional().describe("ScreenContentMask (default 1)"),
        view_button: z.union([z.number().int().min(1), z.string()]).optional(),
        replace: z.boolean().optional(),
        allow_unknown_windows: z.boolean().optional(),
        exclusive: z.boolean().optional(),
        preview: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { result, isError } = await ctx.mutations.run(() => storeView(ctx.bridge, args as StoreViewArgs, ctx.requestTimeoutMs));
        return { ...json(result), ...(isError ? { isError: true } : {}) };
      } catch (err) {
        return { ...json({ operation: "store_view", outcome: "failed", error: (err as Error).message }), isError: true };
      }
    },
  );
};
