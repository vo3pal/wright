// Composer attachments: upload, validation, moving into a chat, and retry.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaStore, cleanAttachmentName } from "./mediaStore.js";
import { parseHostCommand, validAttachments, MAX_ATTACHMENTS } from "./protocol.js";

let passed = 0;
async function check(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
  await run();
  passed++;
  console.log(`  ok   - ${name}`);
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest-of-image")]).toString("base64");
const command = (body: Record<string, unknown>) => parseHostCommand(JSON.stringify({ id: "1", ...body }));

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "wright-attach-"));
  try {
    const store = new MediaStore(dir);

    await check("a valid image upload parses", () =>
      assert.equal(command({ type: "stage_attachment", name: "a.png", mediaType: "image/png", data: PNG, width: 10, height: 10 })?.type, "stage_attachment"));
    await check("other media types and oversized text are rejected before staging", () => {
      assert.equal(command({ type: "stage_attachment", name: "a.gif", mediaType: "image/gif", data: PNG }), null);
      assert.equal(command({ type: "stage_attachment", name: "a.txt", mediaType: "text/plain", data: "x".repeat(256 * 1024 + 1) }), null);
      assert.equal(command({ type: "stage_attachment", name: " ", mediaType: "text/plain", data: "x" }), null);
    });

    const image = await store.stage({ name: "C:\\Users\\me\\shot.png", mediaType: "image/png", data: PNG, width: 640, height: 360 });
    await check("an image is staged with a clean name and its size", () => {
      assert.match(image.id, /^[a-f0-9]{24}$/);
      assert.equal(image.name, "shot.png");
      assert.equal(image.kind, "image");
      assert.equal(image.width, 640);
    });
    await check("bytes that are not the claimed image type are refused", () =>
      assert.rejects(store.stage({ name: "fake.png", mediaType: "image/png", data: Buffer.from("not a png").toString("base64") }), /not a valid PNG/));
    await check("text with NUL characters is refused as binary", () =>
      assert.rejects(store.stage({ name: "a.rbxm", mediaType: "text/plain", data: "<roblox!\u0000\u0001" }), /binary/));

    const text = await store.stage({ name: "Main.server.luau", mediaType: "text/plain", data: "print(1)\nprint(2)\n" });
    await check("a text file is staged with its line count", () => {
      assert.equal(text.kind, "text");
      assert.equal(text.lines, 2);
    });

    await check("a staged file is readable only after it moves into a chat", async () => {
      assert.equal(await store.readText("thread-a", text.id), undefined);
      assert.equal(await store.claim("thread-a", text), true);
      assert.equal(await store.readText("thread-a", text.id), "print(1)\nprint(2)\n");
      assert.equal(await store.claim("thread-a", image), true);
      assert.equal((await store.read("thread-a", image.id))?.data, PNG);
    });
    await check("resending in the same chat reuses the stored file", async () =>
      assert.equal(await store.claim("thread-a", text), true));
    await check("another chat cannot claim a file that was already moved", async () =>
      assert.equal(await store.claim("thread-b", text), false));
    await check("an unknown or malformed id cannot be claimed", async () => {
      assert.equal(await store.claim("thread-a", { ...text, id: "f".repeat(24) }), false);
      assert.equal(await store.claim("thread-a", { ...text, id: "../../x" }), false);
    });

    const stale = await store.stage({ name: "old.txt", mediaType: "text/plain", data: "old" });
    const fresh = await store.stage({ name: "new.txt", mediaType: "text/plain", data: "new" });
    const old = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(dir, "media", "staged", `${stale.id}.txt`), old, old);
    await store.sweepStaged();
    await check("uploads never sent are swept after a day; recent ones stay", () =>
      assert.deepEqual(readdirSync(join(dir, "media", "staged")), [`${fresh.id}.txt`]));

    await check("run attachments are validated", () => {
      assert.equal(validAttachments([image, text]), true);
      assert.equal(validAttachments([{ ...image, id: "nope" }]), false);
      assert.equal(validAttachments([{ ...image, kind: "video" }]), false);
      assert.equal(validAttachments(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => image)), false);
      assert.equal(command({ type: "run", threadId: "t", text: "", attachments: [image] })?.type, "run");
    });
    await check("display names lose paths and control characters", () => {
      assert.equal(cleanAttachmentName("../../etc/passwd"), "passwd");
      assert.equal(cleanAttachmentName("a\u0000b\nc.txt"), "abc.txt");
      assert.equal(cleanAttachmentName(""), "file");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nattachments.smoke: ${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
