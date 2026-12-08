# System Monitor and networked stations

`gma3_system_monitor` and `gma3_terminal_command` do not use the bridge plugin. They drive MA's own terminal
client, `bin/app_terminal.exe`, which ships with onPC and speaks the station protocols over the MA network:

| Terminal command | Protocol | Used by |
| --- | --- | --- |
| `sysmon <ip>` | SystemMonitor, with history | `gma3_system_monitor` |
| `cmdline <ip>` | Cmdline: one command per line, its printed output, then the prompt (`Admin[Fixture]>`) | `gma3_terminal_command` |

So they work while the bridge is down or gma3_lua is off, and against **any station reachable by IP**: a console,
another onPC or an NPU, not only the computer the server runs on. The computer running the MCP server needs an
onPC installation for `app_terminal.exe` (set `GMA3_TERMINAL` if it is not found). The station logs every
connection in its System Monitor (`Secure protocol 'Cmdline' incoming from <ip>`).

Why not Lua: `GetTextScreenLineCount()` counts the System Monitor's lines (8192 kept), but no Lua function
returns their text, and the window's `TextView` exposes no content.

## gma3_system_monitor

The first call starts `app_terminal sysmon <host>`, waits for the replayed history and returns the newest entries.
The terminal stays connected; later calls read from a ring buffer (`GMA3_SYSMON_BUFFER`, default 10000).

| Argument | Meaning |
| --- | --- |
| `after` | Only entries with `seq` greater than this. Pass the `lastSeq` of the previous result to get what is new |
| `wait_ms` | With nothing matching yet, wait server-side up to this long (max 60 s) |
| `severity` | `error` (red lines), `warning` (yellow and red), `info` (all) |
| `contains`, `match`, `sources` | Substring of text or source, regex on the text, list of source tasks (`App`, `MainTask`, `WebServer`, `TCPClient`, ...) |
| `tail` | Newest N matching entries (default 100) |
| `collapse` | Merge consecutive identical lines into one with `(xN until <time>)` (default true) |
| `format` | `lines` (default, `#seq time [E/W/I] source: text`) or `json` |
| `host` | Another station; each host has its own connection, buffer and `seq` |
| `reconnect` | Restart the terminal first (after onPC was restarted) |

`seq` only grows, also across reconnects: a reconnect replays the history and entries up to the last one already
buffered are skipped. The station sends monitor lines in batches, so a line can arrive a few seconds after the
event; use `wait_ms` instead of polling.

Typical use: run something with `gma3_command`, then `gma3_system_monitor {after: <lastSeq>, wait_ms: 3000}` to see
what the console logged; `{severity: "error"}` to find why a show load, patch import or plugin failed.

## gma3_terminal_command

Runs a list of command lines in order on one station and returns, per command, the text it printed before the next
prompt (List tables, `OK: ...`, errors) and the prompt's user and default keyword. Commands are sent as typed and
are not checked or read back; on the local station prefer the structured tools for programming. `complete: false`
means the prompt did not come back within `timeout_ms` (a pop-up waiting for an answer, very long output); the
remaining commands of the call are then not sent (`notSent`). Use `/NoConfirmation` style options for commands
that would ask.

Terminal detail: app_terminal acts on a stdin line only when more input follows it. The tool sends empty lines
every 300 ms until the prompt returns; the Cmdline protocol prints nothing for an empty line. A login command is
never resent, because a second `cmdline <ip>` would run on the station as a command.
