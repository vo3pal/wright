import assert from "node:assert/strict";
import {
  clampPercent,
  formatVersionTag,
  shouldAutoDownloadUpdate,
  shouldAutoUpdatePlugin,
  updatePillPresentation,
  updateSettingsSummary,
} from "./updaterModel";

assert.equal(formatVersionTag("0.1.3"), "v0.1.3");
assert.equal(formatVersionTag("v0.2.0"), "v0.2.0");
assert.equal(formatVersionTag("  "), "");

assert.equal(clampPercent(-5), 0);
assert.equal(clampPercent(42.6), 43);
assert.equal(clampPercent(150), 100);
assert.equal(clampPercent(null), null);

assert.equal(shouldAutoDownloadUpdate(true, "available"), true);
assert.equal(shouldAutoDownloadUpdate(false, "available"), false);
assert.equal(shouldAutoDownloadUpdate(true, "ready"), false);

assert.equal(shouldAutoUpdatePlugin(true, "outdated"), true);
assert.equal(shouldAutoUpdatePlugin(true, "missing"), false);
assert.equal(shouldAutoUpdatePlugin(true, "installed"), false);
assert.equal(shouldAutoUpdatePlugin(false, "outdated"), false);

const hidden = updatePillPresentation({ status: "idle", availableVersion: null, percent: null });
assert.equal(hidden.visible, false);

const available = updatePillPresentation({ status: "available", availableVersion: "0.1.3", percent: null });
assert.equal(available.visible, true);
assert.equal(available.label, "Update available");
assert.equal(available.action, "download");
assert.equal(available.busy, false);

const downloading = updatePillPresentation({ status: "downloading", availableVersion: "0.1.3", percent: 48 });
assert.equal(downloading.visible, true);
assert.equal(downloading.label, "Updating 48%");
assert.equal(downloading.progress, 48);
assert.equal(downloading.action, "none");
assert.equal(downloading.busy, true);

const ready = updatePillPresentation({ status: "ready", availableVersion: "0.1.3", percent: 100 });
assert.equal(ready.visible, true);
assert.equal(ready.label, "Restart to update v0.1.3");
assert.equal(ready.action, "install");
assert.equal(ready.busy, false);

const installing = updatePillPresentation({ status: "installing", availableVersion: "0.1.3", percent: 100 });
assert.equal(installing.visible, true);
assert.equal(installing.label, "Restarting…");
assert.equal(installing.busy, true);

assert.match(
  updateSettingsSummary({
    status: "ready",
    currentVersion: "0.1.0",
    availableVersion: "0.1.3",
    percent: 100,
    error: null,
    lastCheckedAt: 1,
  }),
  /Wright v0\.1\.3 is downloaded and verified/,
);

console.log("ok - updaterModel");
