# Terminal CLI and transports (fork additions)

## The `gma3` CLI

Every MCP tool runs from a terminal with the same handlers, checks and read-back as through MCP (in-process: the CLI
loads the server's tool registry and calls one tool; no MCP client needed). Connection settings are the server's
environment variables ([reference.md](reference.md)).

```powershell
npm run build
node dist/cli.js list                                   # every tool
node dist/cli.js help store_look_preset                 # description + JSON Schema of the arguments
node dist/cli.js status
node dist/cli.js timecodes --timecode 2
node dist/cli.js command --command "Go+ Sequence 3" --via terminal
node dist/cli.js build_song_show --file song.json       # arguments from a file ("-" = stdin)
node dist/cli.js store_cues --json '{"sequence":5,"mode":"create","exclusive":true,"cues":[{"cue":1,"fixtures":"Group 9","presets":[{"pool":21,"preset":4}],"fade":0}]}'
```

Scripts and dry runs:

```powershell
node dist/cli.js run song-setup.json              # {"steps": [{"tool": "...", "args": {...}}, ...]} in order
node dist/cli.js run song-setup.json --dry-run    # preview: true where a tool has it; gma3_command prints its command
node dist/cli.js store_view --json '{...}' --dry-run
```

A failed step skips the rest (`--continue` or `"continue_on_error": true` goes on); `"$prev.<path>"` in a step's args
takes a value from the previous step's result.

`npm link` (or `npm install -g .`) puts it on PATH as `gma3`. Tool names may omit the `gma3_` prefix. `--key value`
values are parsed as JSON when they are JSON (`--sequence 5`, `--cues '[...]'`), a bare `--flag` is `true`. Output is
the tool's JSON result (pretty-printed; `--raw` for the text as is). Exit status: 0 success, 1 the tool reported an
error, 2 a usage error.

## Transports to the console

| Transport | How | Feedback | Patch | Use |
|---|---|---|---|---|
| bridge (default) | the Lua plugin `gma3_mcp_bridge`, JSON lines over TCP (`GMA3_BRIDGE_HOST/PORT`) | yes, every structured tool reads back | yes (in the GUI session) | all show work |
| terminal | MA's terminal client `app_terminal cmdline <ip>` (`GMA3_TERMINAL`, found in Program Files) | the text the station printed (OK, errors, List output) | **refused** | when the plugin is not running; any station by IP; `gma3_terminal_command`, `gma3_system_monitor` |
| OSC | `/cmd` over UDP (`GMA3_OSC_HOST/PORT/PREFIX`) | none | n/a | starting the bridge (`gma3_start_bridge`), last fallback |

`gma3_command` takes `via: "auto" | "bridge" | "terminal" | "osc"`. `auto` uses the bridge; only when the bridge cannot
be reached **before** the command was sent does it fall back to the terminal client (when installed), else OSC. A command
the bridge may already have run is never resent (it could run twice, e.g. a Go+).

### The bridge after LoadShow

Every LoadShow / NewShow unloads the plugin. When a request finds the bridge unreachable before anything was sent, the
server sends `Plugin "gma3_mcp_bridge"` over OSC (the GUI session), waits 2.5 s and connects once more
(`GMA3_BRIDGE_AUTOSTART=osc`, the default; `off` disables it; at most once per `GMA3_BRIDGE_AUTOSTART_INTERVAL_MS`, 20 s).
It never uses the terminal client for that (see below). `gma3_status` shows the attempts (`bridgeAutostart`).

### The terminal session is a second user session

`app_terminal` logs in as its own session (same user profile). On onPC 2.5.1 (2026-12-04):

- a command that enters the patch from it makes the GUI session report **"Multi user access conflict"**, and a
  `ChangeDestination` refused there can later land in the GUI session. Patch commands (`ChangeDestination`, `Patch`,
  `Store/Delete/Import Fixture ...`) are therefore refused on the terminal transport; the `gma3_patch_*` tools always use
  the bridge;
- a bridge plugin started from the terminal (`Plugin "gma3_mcp_bridge"`) runs in that terminal session and hits the
  same conflict on every patch tool: start the bridge in the GUI session (typed in onPC, or `gma3_start_bridge` over OSC);
- closing the terminal while a bridge started from it runs hangs the bridge until onPC restarts: stop it first
  (`Plugin "gma3_mcp_bridge" "stop"`).

### OSC must bind an interface

When OSC's `PreferredIP` matches no interface the port is not bound at all, although `gma3_osc` says it listens on every
interface. Set `preferred_ip: "127.0.0.0/8"` with `gma3_configure_osc`, then input off and on.
