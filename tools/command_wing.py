"""
grandMA3 command wing emulator: a separate desktop window with a wing-style keypad.

Talks to the gma3_mcp_bridge plugin inside onPC (JSON lines over TCP, 127.0.0.1:9800 by default; see
src/bridge.ts) - the same bridge gma3-mcp uses, so start the plugin first:  Plugin "gma3_mcp_bridge".

Keys build a command line the way the wing does: keyword keys add the keyword, digits and dots join into
numbers, Please sends the line ("cmd" op) and shows the console's answer. Keys that act on their own on the
wing (Go+, Go-, Pause, Clear, Oops, Blind, Highlight, Freeze, ...) send at once. Esc and Backspace edit the
line here and send nothing. The line can also be typed; Enter is Please.

Standard library only:  python tools/command_wing.py [--host 127.0.0.1] [--port 9800]
"""

import argparse
import json
import queue
import socket
import threading
import tkinter as tk
from tkinter import font as tkfont

# Wing layout: (label, kind, value). kind "word" appends a keyword, "digit" joins a number,
# "now" sends a command at once, "please" sends the line, "esc"/"back" edit the line locally.
OBJECTS = [
    ("Fixture", "word", "Fixture"), ("Group", "word", "Group"), ("Preset", "word", "Preset"),
    ("Sequ", "word", "Sequence"), ("Cue", "word", "Cue"), ("Exec", "word", "Executor"),
    ("Macro", "word", "Macro"), ("Page", "word", "Page"), ("Attribute", "word", "Attribute"),
    ("Part", "word", "Part"), ("DataPool", "word", "DataPool"), ("Layout", "word", "Layout"),
]
FUNCTIONS = [
    ("Store", "word", "Store"), ("Update", "word", "Update"), ("Delete", "word", "Delete"),
    ("Copy", "word", "Copy"), ("Move", "word", "Move"), ("Edit", "word", "Edit"),
    ("Assign", "word", "Assign"), ("Label", "word", "Label"), ("Set", "word", "Set"),
    ("Goto", "word", "Goto"), ("Select", "word", "Select"), ("Off", "word", "Off"),
    ("On", "word", "On"), ("Fade", "word", "Fade"), ("Delay", "word", "Delay"),
    ("Time", "word", "Time"),
]
TOGGLES = [
    ("Blind", "now", "Blind"), ("Highlt", "now", "Highlight"), ("Freeze", "now", "Freeze"),
    ("Solo", "now", "Solo"), ("Prvw", "now", "Preview"), ("Oops", "now", "Oops"),
]
SELECTION = [
    ("Prev", "now", "Previous"), ("Set", "now", "Set"), ("Next", "now", "Next"), ("All", "now", "All"),
    ("Up", "now", "Up"), ("Down", "now", "Down"),
]
PLAYBACK = [
    ("Go-", "now", "Go-"), ("Pause", "now", "Pause"), ("Go+", "now", "Go+"),
]
KEYPAD = [
    [("7", "digit", "7"), ("8", "digit", "8"), ("9", "digit", "9"), ("+", "word", "+")],
    [("4", "digit", "4"), ("5", "digit", "5"), ("6", "digit", "6"), ("Thru", "word", "Thru")],
    [("1", "digit", "1"), ("2", "digit", "2"), ("3", "digit", "3"), ("-", "word", "-")],
    [("0", "digit", "0"), (".", "digit", "."), ("If", "word", "If"), ("At", "word", "At")],
    [("Full", "word", "Full"), ("Clear", "now", "Clear"), ("Esc", "esc", ""), ("<-", "back", "")],
]

COLORS = {
    "bg": "#16181c", "panel": "#1f2228", "key": "#2c3038", "keyfg": "#e6e6e6", "word": "#33415c",
    "now": "#5a3b2c", "please": "#2f6b3a", "esc": "#4a4a4a", "line": "#0d0f12", "linefg": "#f0c674",
    "ok": "#8fd18f", "err": "#ff7b72", "dim": "#8b929c",
}


class Bridge:
    """JSON-lines client for the bridge; replies arrive on a reader thread and go to a queue."""

    def __init__(self, host, port, replies):
        self.host, self.port, self.replies = host, port, replies
        self.sock = None
        self.lock = threading.Lock()
        self.next_id = 1
        self.pending = {}  # request id -> tag

    def connected(self):
        return self.sock is not None

    def connect(self):
        s = socket.create_connection((self.host, self.port), timeout=3)
        s.settimeout(None)
        self.sock = s
        threading.Thread(target=self._read, args=(s,), daemon=True).start()

    def close(self):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None

    def send(self, op, args, tag):
        """Send one request; its reply is queued as (tag, ok, result_or_error). Returns False when not sent."""
        with self.lock:
            if not self.sock:
                try:
                    self.connect()
                except OSError as e:
                    self.replies.put((tag, False, f"bridge not reachable at {self.host}:{self.port}: {e}"))
                    return False
            rid = str(self.next_id)
            self.next_id += 1
            self.pending[rid] = tag
            try:
                self.sock.sendall((json.dumps({"id": rid, "op": op, "args": args}) + "\n").encode("utf-8"))
            except OSError as e:
                self.pending.pop(rid, None)
                self.close()
                self.replies.put((tag, False, f"bridge write failed: {e}"))
                return False
            return True

    def _read(self, s):
        buf = b""
        try:
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except ValueError:
                        continue
                    tag = self.pending.pop(str(msg.get("id")), None)
                    if tag is None:
                        continue
                    if msg.get("ok"):
                        self.replies.put((tag, True, msg.get("result")))
                    else:
                        self.replies.put((tag, False, str(msg.get("error", "unknown bridge error"))))
        except OSError:
            pass
        if self.sock is s:
            self.sock = None
            for rid, tag in list(self.pending.items()):
                self.replies.put((tag, False, "bridge connection closed while waiting for the reply"))
            self.pending.clear()


class Wing(tk.Tk):
    def __init__(self, host, port):
        super().__init__()
        self.title("grandMA3 command wing")
        self.configure(bg=COLORS["bg"])
        self.replies = queue.Queue()
        self.bridge = Bridge(host, port, self.replies)
        self.line = tk.StringVar()
        self.status = tk.StringVar(value=f"connecting to {host}:{port} ...")
        self.state = tk.StringVar(value="")
        self.key_font = tkfont.Font(family="Segoe UI", size=10, weight="bold")
        self._build()
        self.bind("<Return>", lambda e: self.please())
        self.bind("<KP_Enter>", lambda e: self.please())
        self.bind("<Escape>", lambda e: self.line.set(""))
        self.after(50, self._drain)
        self.after(200, self._poll)

    # ---- layout -------------------------------------------------------------------------------
    def _key(self, parent, label, kind, value, r, c, w=1, h=1):
        bg = {"word": COLORS["word"], "now": COLORS["now"], "please": COLORS["please"],
              "esc": COLORS["esc"], "back": COLORS["esc"]}.get(kind, COLORS["key"])
        b = tk.Button(parent, text=label, font=self.key_font, bg=bg, fg=COLORS["keyfg"], activebackground="#5c6370",
                      activeforeground="white", relief="flat", bd=0, width=7, height=2,
                      command=lambda: self.press(kind, value, label))
        b.grid(row=r, column=c, columnspan=w, rowspan=h, padx=3, pady=3, sticky="nsew")
        return b

    def _panel(self, title):
        f = tk.Frame(self, bg=COLORS["panel"], padx=6, pady=6)
        tk.Label(f, text=title, bg=COLORS["panel"], fg=COLORS["dim"], font=("Segoe UI", 8)).grid(
            row=0, column=0, columnspan=8, sticky="w")
        return f

    def _grid(self, frame, keys, cols, row0=1):
        for i, (label, kind, value) in enumerate(keys):
            self._key(frame, label, kind, value, row0 + i // cols, i % cols)

    def _build(self):
        top = tk.Frame(self, bg=COLORS["bg"], padx=8, pady=8)
        top.grid(row=0, column=0, columnspan=3, sticky="ew")
        top.columnconfigure(0, weight=1)
        entry = tk.Entry(top, textvariable=self.line, font=("Consolas", 14), bg=COLORS["line"], fg=COLORS["linefg"],
                         insertbackground=COLORS["linefg"], relief="flat")
        entry.grid(row=0, column=0, sticky="ew", ipady=6)
        tk.Label(top, textvariable=self.status, bg=COLORS["bg"], fg=COLORS["ok"], font=("Consolas", 10), anchor="w",
                 justify="left", wraplength=720).grid(row=1, column=0, sticky="ew", pady=(6, 0))
        tk.Label(top, textvariable=self.state, bg=COLORS["bg"], fg=COLORS["dim"], font=("Consolas", 9),
                 anchor="w").grid(row=2, column=0, sticky="ew")
        self.status_label = top.grid_slaves(row=1, column=0)[0]

        left = tk.Frame(self, bg=COLORS["bg"])
        left.grid(row=1, column=0, sticky="n", padx=(8, 4), pady=(0, 8))
        p = self._panel("Objects")
        p.grid(in_=left, row=0, column=0, sticky="ew", pady=(0, 6))
        self._grid(p, OBJECTS, 4)
        p = self._panel("Functions")
        p.grid(in_=left, row=1, column=0, sticky="ew")
        self._grid(p, FUNCTIONS, 4)

        mid = tk.Frame(self, bg=COLORS["bg"])
        mid.grid(row=1, column=1, sticky="n", padx=4, pady=(0, 8))
        p = self._panel("Masters / modes")
        p.grid(in_=mid, row=0, column=0, sticky="ew", pady=(0, 6))
        self._grid(p, TOGGLES, 3)
        p = self._panel("Selection")
        p.grid(in_=mid, row=1, column=0, sticky="ew", pady=(0, 6))
        self._grid(p, SELECTION, 4)
        p = self._panel("Playback (selected sequence)")
        p.grid(in_=mid, row=2, column=0, sticky="ew")
        self._grid(p, PLAYBACK, 3)

        right = self._panel("Keypad")
        right.grid(row=1, column=2, sticky="n", padx=(4, 8), pady=(0, 8))
        for r, row in enumerate(KEYPAD):
            for c, (label, kind, value) in enumerate(row):
                self._key(right, label, kind, value, r + 1, c)
        self._key(right, "Please", "please", "", len(KEYPAD) + 1, 0, w=4)

    # ---- behaviour ----------------------------------------------------------------------------
    def press(self, kind, value, label):
        text = self.line.get()
        if kind == "digit":
            joined = text and (text[-1].isdigit() or text[-1] == ".")
            self.line.set(text + value if joined or not text else text + " " + value)
        elif kind == "word":
            self.line.set((text.rstrip() + " " + value).strip())
        elif kind == "esc":
            self.line.set("")
        elif kind == "back":
            self.line.set(text[:-1])
        elif kind == "please":
            self.please()
        elif kind == "now":
            self.send_command(value)

    def please(self):
        cmd = self.line.get().strip()
        if not cmd:
            return
        if self.send_command(cmd):
            self.line.set("")

    def send_command(self, cmd):
        self._show(f"> {cmd}", True)
        return self.bridge.send("cmd", {"command": cmd}, ("cmd", cmd))

    def _show(self, text, ok):
        self.status.set(text)
        self.status_label.configure(fg=COLORS["ok"] if ok else COLORS["err"])

    def _poll(self):
        if not any(t[0] == "poll" for t in self.bridge.pending.values()):
            self.bridge.send("feedback.read", {"readers": ["lastCommand", "blind", "highlight", "selectedSequence"]},
                             ("poll", None))
        self.after(1000, self._poll)

    def _drain(self):
        try:
            while True:
                (kind, detail), ok, res = self.replies.get_nowait()
                if kind == "cmd":
                    if ok:
                        fb = res.get("feedback") if isinstance(res, dict) else res
                        self._show(f"{detail}  ->  {fb if fb not in (None, '') else 'sent'}",
                                   not str(fb).lower().startswith(("syntax", "illegal", "error", "failed")))
                    else:
                        self._show(f"{detail}  ->  {res}", False)
                elif kind == "poll":
                    self._state(ok, res)
        except queue.Empty:
            pass
        self.after(50, self._drain)

    def _state(self, ok, res):
        if not ok:
            self.state.set(f"offline: {res}")
            return
        items = {i.get("name"): i for i in (res or {}).get("items", [])}

        def val(name):
            it = items.get(name) or {}
            return it.get("value") if it.get("available") else None

        seq = val("selectedSequence")
        seq_txt = seq.get("name") if isinstance(seq, dict) else (seq or "-")
        flags = [n.capitalize() for n in ("blind", "highlight") if val(n) is True]
        self.state.set(f"selected: {seq_txt}   {' '.join(flags)}   last: {val('lastCommand') or '-'}")


def main():
    ap = argparse.ArgumentParser(description="grandMA3 command wing emulator (gma3_mcp_bridge)")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=9800)
    a = ap.parse_args()
    Wing(a.host, a.port).mainloop()


if __name__ == "__main__":
    main()
