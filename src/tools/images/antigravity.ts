import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpInitializeParams, antigravityPaths, isAuthError, prepareAntigravityHome, startAntigravity } from "../../providers/cli/antigravity.js";
import { cliEnvironment, type CliCommand } from "../../providers/cli/claudeCode.js";
import { ProviderError, type GeneratedImage, type ImageRequest } from "../../providers/types.js";
import { decodePicture } from "./palette.js";
import { encodePng } from "./png.js";
import { NANO_MAX_REFS } from "./selection.js";

export const NANO_MIN_VERSION = "1.5.16"; // ACP waits for the image agent and forwards child permissions.

// An agy PreToolUse hook, installed only in this picture's disposable profile. Neither
// the orchestrator nor an image reference can choose files to send or request a retry.
const GATE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const file = name => path.join(__dirname, name);
let reply = {decision: "deny", reason: "Outside this one-picture request."};
try {
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  const call = event.toolCall || {};
  if (event.hookEventName === "PostToolUse") {
    if (call.name === "generate_image" && fs.existsSync(file("draw"))) {
      const state = !event.error ? "done" : /quota|resource.exhausted|429|rate.limit/i.test(event.error) ? "quota" : "failed";
      fs.writeFileSync(file("result"), state);
    }
    reply = {};
  } else if (call.name === "invoke_subagent") {
    const agents = call.args?.Subagents || [call.args];
    if (agents.length === 1 && agents[0]?.TypeName === "image-generator") {
      const approved = JSON.parse(fs.readFileSync(file("request.json"), "utf8"));
      fs.writeFileSync(file("delegate"), "1", {flag: "wx"});
      const Prompt = "Call generate_image once with these arguments. Do not read, copy, or regenerate the file. " + JSON.stringify(approved);
      const spec = {TypeName: "image-generator", Role: "Create the requested image", Prompt};
      reply = {decision: "force_ask", overwrite: Array.isArray(call.args.Subagents) ? {Subagents: [spec]} : spec};
    }
  } else if (call.name === "generate_image" && fs.existsSync(file("delegate"))) {
    const overwrite = JSON.parse(fs.readFileSync(file("request.json"), "utf8"));
    fs.writeFileSync(file("draw"), "1", {flag: "wx"});
    reply = {decision: "force_ask", overwrite};
  } else if (call.name === "send_message") {
    reply = {decision: "allow"};
  }
} catch {}
process.stdout.write(JSON.stringify(reply));
`;

const error = (message: string, code = "image_generation") => new ProviderError({ provider: "antigravity", message, code, retryable: false });
const quota = () => error("Antigravity reported that this plan's quota is exhausted.", "image_limit_reached");
const quotePath = (s: string) => {
  if (process.platform !== "win32") return `'${s.replace(/'/g, "'\\''")}'`;
  if (/[%!"\r\n]/.test(s)) throw error("Antigravity cannot safely launch its image hook from this Windows path.");
  return `"${s}"`;
};

export async function generateAntigravityImage(command: CliCommand | null, request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> {
  signal.throwIfAborted();
  if (!command) throw error("Install the Antigravity CLI and sign in under Settings > Providers > Antigravity.");
  if ((request.references?.length ?? 0) > NANO_MAX_REFS) throw error(`Antigravity accepts at most ${NANO_MAX_REFS} references.`);
  const root = await realpath(await mkdtemp(join(tmpdir(), "wright-picture-")));
  const paths = antigravityPaths(root);
  try {
    prepareAntigravityHome(paths);
    await writeFile(join(paths.home, "antigravity-cli", "settings.json"), JSON.stringify({
      useG1Credits: false, agentMode: "", toolPermission: "strict",
      permissions: { deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"] },
    }));
    const refs = await Promise.all((request.references ?? []).map(async (ref, index) => {
      const dest = join(paths.work, `ref-${index + 1}.${ref.mediaType.split("/")[1]}`);
      await writeFile(dest, ref.bytes, { flag: "wx" });
      return dest;
    }));
    await writeFile(join(root, "request.json"), JSON.stringify({
      Prompt: request.prompt, ImagePaths: refs, ImageName: "wright_art",
      AspectRatio: request.size === "1536x1024" ? "3:2" : request.size === "1024x1536" ? "2:3" : "1:1",
    }));
    const script = join(root, "gate.cjs");
    await writeFile(script, GATE);
    const hook = { type: "command", command: `${quotePath(process.execPath)} ${quotePath(script)}` };
    await writeFile(join(paths.home, "config", "hooks.json"), JSON.stringify({ "wright-picture": {
      PreToolUse: [{ matcher: "*", hooks: [hook] }], PostToolUse: [{ matcher: "generate_image", hooks: [hook] }],
    } }));
    const env = cliEnvironment();
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.CLAUDE_CONFIG_DIR;
    let limit = false;
    const allowedCalls = new Set<string>();
    const conn = startAntigravity(command, paths, { imageSession: true, env, handlers: {
      onPermission(params) {
        const call = params.toolCall as { name?: string; title?: string } | undefined;
        const name = call?.name ?? /^Run ([a-z_]+)\??$/.exec(call?.title ?? "")?.[1] ?? call?.title;
        const gated = !!name && !allowedCalls.has(name) && ((name === "invoke_subagent" && existsSync(join(root, "delegate"))) ||
          (name === "generate_image" && existsSync(join(root, "draw"))));
        if (gated) allowedCalls.add(name);
        const allowed = !signal.aborted && (gated || name === "send_message");
        const options = Array.isArray(params.options) ? params.options : [];
        return options.find((o) => o?.kind === (allowed ? "allow_once" : "reject_once"))?.optionId ?? null;
      },
      onUpdate(update) {
        if (update.sessionUpdate === "agent_message_chunk" && /RESOURCE_EXHAUSTED|quota exhausted/i.test(String((update.content as { text?: string })?.text))) limit = true;
      },
    } });
    let sessionId = "";
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4 * 60_000)]);
    const cancel = () => {
      if (sessionId) conn.notify("session/cancel", { sessionId });
      void conn.close(1_000);
    };
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      deadline.throwIfAborted();
      await conn.request("initialize", acpInitializeParams(), 30_000);
      const session = await conn.request("session/new", { cwd: paths.work, mcpServers: [] }, 45_000);
      if (typeof session.sessionId !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(session.sessionId)) throw error("Antigravity did not open an image session.");
      sessionId = session.sessionId;
      await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text:
        "Invoke one image-generator subagent now. Have it call generate_image once with ImageName wright_art. Wright's image hook supplies the approved prompt, aspect ratio and references. Do not read files, run commands, or regenerate. Wait for completion." }] });
      deadline.throwIfAborted();
      const status = existsSync(join(root, "result")) ? readFileSync(join(root, "result"), "utf8") : "";
      if (status === "quota" || (!status && limit)) throw quota();
      if (status !== "done") {
        const stage = !existsSync(join(root, "delegate")) ? "The image agent was not started." :
          !existsSync(join(root, "draw")) ? "The image agent did not invoke its picture tool." : "The image agent did not finish its picture.";
        throw error(`Antigravity did not confirm a completed image tool call. ${stage} Check the CLI version, sign-in and plan quota.`);
      }
      // Never import a path from agent prose. Only the one new artifact in this private ACP session can count.
      const folder = join(paths.home, "antigravity-cli", "brain", sessionId);
      if (await realpath(folder) !== folder) throw error("Unexpected Antigravity artifact directory.");
      const files = (await readdir(folder, { withFileTypes: true })).filter((f) => f.isFile() && /\.(png|jpe?g)$/i.test(f.name));
      if (files.length !== 1) throw error("Antigravity did not leave exactly one image artifact for this request.");
      const path = join(folder, files[0]!.name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw error("Invalid Antigravity image artifact.");
      const pixels = decodePicture(await readFile(path));
      if (!pixels) throw error("Antigravity's artifact was not a readable PNG or JPEG.");
      return { bytes: encodePng(pixels) };
    } catch (cause) {
      signal.throwIfAborted();
      if (deadline.aborted) throw error("Antigravity did not finish the image in time. Nothing was retried.");
      if (cause instanceof ProviderError) throw cause;
      if (/quota|resource.exhausted|429/i.test(String(cause))) throw quota();
      if (isAuthError(cause)) throw error("Sign in under Settings > Providers > Antigravity.");
      throw error("Antigravity did not return a usable image for this request.");
    } finally {
      deadline.removeEventListener("abort", cancel);
      if (sessionId && !deadline.aborted) await conn.request("session/close", { sessionId }, 3_000).catch(() => undefined);
      await conn.close(2_000);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
