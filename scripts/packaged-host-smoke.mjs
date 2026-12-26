/** Offline check of the portable host, or the actual layout with --installed <directory>. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
assert(!args.length || (args.length === 2 && args[0] === "--installed" && args[1]), "Usage: npm run test:packaged-host -- --installed <directory>");
const installed = args.length ? resolve(args[1]) : null;
assert(installed || process.env.WRIGHT_HOST_TEST_BIN, "Set WRIGHT_HOST_TEST_BIN to the packaged Node runtime, or pass --installed <directory>.");
const binary = installed ? join(installed, "wright-host.exe") : resolve(process.env.WRIGHT_HOST_TEST_BIN);
const script = installed ? join(installed, "wright-host.cjs") : resolve(process.env.WRIGHT_HOST_TEST_SCRIPT ?? join(dirname(binary), "wright-host.cjs"));
const portable = await mkdtemp(join(tmpdir(), "wright portable host "));
const runtimeCopy = join(portable, process.platform === "win32" ? "wright-host.exe" : "wright-host");
const scriptCopy = join(portable, "wright-host.cjs");
const checksum = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");
try {
  if (installed) {
    for (const name of ["wright.exe", "LICENSE", "THIRD_PARTY_NOTICES.md", "node-LICENSE.txt", "licenses/Geist.txt", "licenses/Geist-Mono.txt", "licenses/Lucide.txt",
      "skills/roblox-brain/LICENSE", "skills/roblox-brain/gameplay/roblox-gui/SKILL.md", "skills/wright/wright-ui/SKILL.md",
      "skills/wright/wright-profiling/SKILL.md", "skills/wright/wright-profiling/references/full.md",
      ...["item-lantern.png", "sticker-turn.png", "badge-comet.png"].map((name) => `skills/wright/wright-icon-art/references/${name}`)]) {
      const file = await stat(join(installed, name));
      assert(file.isFile() && file.size > 0, `Missing or empty installed resource: ${name}`);
    }
    const plugin = await readFile(join(installed, "Wright.rbxmx"), "utf8");
    assert.match(plugin, /PLUGIN_VERSION\s*=\s*["']\d+\.\d+\.\d+["']/);
    for (const name of ["ProfileTools", "ScriptProfile", "MicroProfile", "LibMP", "LibMPLicenses"]) {
      assert(plugin.includes(`<string name="Name">${name}</string>`), `Missing bundled profiling component: ${name}`);
    }
  } else {
    await copyFile(binary, runtimeCopy);
    await copyFile(script, scriptCopy);
    assert.equal(await checksum(runtimeCopy), await checksum(process.execPath), "The shipped runtime must remain byte-for-byte identical to Node.");
  }
  const env = {};
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "COMSPEC", "USERPROFILE", "LOCALAPPDATA", "HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // No PATH, NODE_OPTIONS, NODE_PATH, provider keys, or repository dotenv file.
  Object.assign(env, {
    APPDATA: portable, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: join(portable, "state"),
    DOTENV_CONFIG_PATH: join(portable, "absent-fixture.env"), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
  });
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  env.WRIGHT_BRIDGE_PORT = String(probe.address().port);
  await new Promise((done) => probe.close(done));
  const start = performance.now();
  const child = spawn(installed ? binary : runtimeCopy, ["--", installed ? script : scriptCopy], {
    cwd: portable, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let readyMs;
  let shutdownAck = false;
  let skills = [];
  const send = (id, type) => child.stdin.write(JSON.stringify({ id, type }) + "\n");
  const lines = createInterface({ input: child.stdout });
  const exited = new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  const timeout = setTimeout(() => child.kill(), 30_000);
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  lines.on("line", (line) => {
    const event = JSON.parse(line);
    if (event.type === "ready") {
      readyMs = Math.round(performance.now() - start);
      if (installed) send("installed-skills", "get_skills");
      else send("portable-shutdown", "shutdown");
    }
    if (event.type === "ack" && event.id === "installed-skills") {
      skills = event.data?.skills ?? [];
      send("portable-shutdown", "shutdown");
    }
    if (event.type === "ack" && event.id === "portable-shutdown") shutdownAck = event.ok === true;
  });
  child.once("spawn", () => child.stdin.write(JSON.stringify({
    type: "provider_bootstrap",
    provider: { id: "offline-fixture", kind: "compatible", name: "Offline fixture", baseUrl: "http://127.0.0.1:1/v1", model: "local-fixture" },
    apiKey: null,
  }) + "\n"));
  try {
    assert.equal(await exited, 0, stderr);
    assert(readyMs !== undefined, "The relocated packaged host must report readiness.");
    assert(shutdownAck, "The relocated host must acknowledge graceful shutdown.");
    if (installed) {
      for (const name of ["wright-ui", "wright-icon-art", "wright-profiling", "roblox-gui"]) assert(skills.some((s) => s.name === name && s.enabled), `Host did not discover installed ${name}`);
    }
    console.log(`ok - ${installed ? "installed resources and host" : "portable host"} ready in ${readyMs} ms; clean shutdown without credentials or system Node`);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode === null) { child.kill(); await exited.catch(() => {}); }
  }
} finally {
  await rm(portable, { recursive: true, force: true });
}
