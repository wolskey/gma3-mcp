import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { Gma3Bridge } from "../src/bridge.ts";
import { autostartMode, makeAutostart } from "../src/autostart.ts";
import { FakeBridge } from "./helpers/fake-bridge.ts";

test("autostart: OSC once per interval; off sends nothing", async () => {
  let t = 0;
  const sent: string[] = [];
  const a = makeAutostart({ mode: "osc", send: async (c) => void sent.push(c), now: () => t, sleep: async () => {}, minIntervalMs: 20000 });
  assert.equal(await a.hook("cmd"), true);
  assert.equal(await a.hook("cmd"), false, "within the interval");
  t = 25000;
  assert.equal(await a.hook("ping"), true);
  assert.deepEqual(sent, ['Plugin "gma3_mcp_bridge"', 'Plugin "gma3_mcp_bridge"']);
  assert.equal(a.state.attempts, 2);
  const off = makeAutostart({ mode: "off", send: async () => assert.fail("off sends nothing") });
  assert.equal(await off.hook("cmd"), false);
  assert.equal(autostartMode({ GMA3_BRIDGE_AUTOSTART: "off" }), "off");
  assert.equal(autostartMode({}), "osc");
});

test("a request that cannot connect starts the plugin and connects once more", async () => {
  // A free port: nothing listens until the hook "starts the plugin" there.
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const fake = new FakeBridge();
  fake.on("ping", () => ({ pong: true }));
  let hooked = 0;
  const bridge = new Gma3Bridge({
    host: "127.0.0.1", port, requestTimeoutMs: 400, connectTimeoutMs: 1000,
    onUnreachable: async () => {
      hooked++;
      await fake.listen(port);
      return true;
    },
  });
  try {
    assert.deepEqual(await bridge.request("ping"), { pong: true });
    assert.equal(hooked, 1);
  } finally {
    bridge.close();
    await fake.close();
  }
});
