import { projectScriptToolDraft } from "./toolDraft.js";

let failed = false;
function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ok   - ${label}`);
  } else {
    failed = true;
    console.error(`  FAIL - ${label}`);
  }
}

const createPartial = projectScriptToolDraft(
  "create_script",
  '{"parentPath":"ServerScriptService","name":"Main","scriptType":"Script","source":"local message = \\"hello\\"\\npri',
);
check(
  "create_script projects decoded source before its JSON string is complete",
  createPartial?.operation === "create" &&
    createPartial.revision > 0 &&
    createPartial.complete === false &&
    createPartial.parentPath === "ServerScriptService" &&
    createPartial.name === "Main" &&
    createPartial.source === 'local message = "hello"\npri',
);

const writePartial = projectScriptToolDraft(
  "write_script",
  '{"path":"ServerScriptService.Main","source":"print(\\"live',
);
check(
  "write_script projects its allowlisted live source",
  writePartial?.operation === "write" &&
    writePartial.path === "ServerScriptService.Main" &&
    writePartial.source === 'print("live',
);
check(
  "write_script marks the source complete as soon as its JSON string closes",
  projectScriptToolDraft("write_script", '{"path":"ServerScriptService.Main","source":"print(1)",')?.complete === true,
);

const patchPartial = projectScriptToolDraft(
  "patch_script",
  '{"path":"StarterPlayer.StarterPlayerScripts.Controller","patches":[{"old":"local speed = 10","new":"local speed = 2',
);
check(
  "patch_script projects live old/new hunks",
  patchPartial?.operation === "patch" &&
    patchPartial.path === "StarterPlayer.StarterPlayerScripts.Controller" &&
    patchPartial.patches?.[0]?.old === "local speed = 10" &&
    patchPartial.patches[0]?.new === "local speed = 2" &&
    patchPartial.patches[0]?.newComplete === false &&
    patchPartial.patches[0]?.id === "0",
);
check(
  "patch_script marks the diff complete as soon as its patch array closes",
  projectScriptToolDraft("patch_script", '{"path":"ServerScriptService.Main","patches":[{"old":"a","new":"b"}],')?.complete === true,
);

const singlePatch = projectScriptToolDraft("patch_script", '{"path":"ServerScriptService.Main","old":"a","new":"b",');
check(
  "patch_script projects the simpler single old/new form",
  singlePatch?.complete === true && singlePatch.patches?.[0]?.old === "a" && singlePatch.patches[0]?.new === "b",
);

check(
  "unrecognized tools never project argument content",
  projectScriptToolDraft("write_secret_test", '{"source":"do not expose"}') === undefined,
);

if (failed) process.exitCode = 1;
