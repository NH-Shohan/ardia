import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedFiles, plan } from "./plan.mjs";
import "../lib/scratch-git.mjs";

const lanes = (files, options) => {
  const result = plan(files, options);
  return ["macos", "linux", "windows", "mobile", "web"].filter((name) => result[name]);
};

const desktop = ["macos", "linux", "windows"];
for (const [files, expected] of [
  [["README.md"], []],
  [["Cargo.toml", "Cargo.lock", ".config/sgconfig.yml", "crates/ui/src/lib.rs", "crates/shell-migration/src/lib.rs", "engine/desktop/a.cc", "packaging/cli/a.sh"], desktop],
  [["engine/linux/a.cc", "packaging/nix/packages.json"], ["linux"]],
  [["packaging/windows/a.ps1", "engine/windows/a.cc"], ["windows"]],
  [["packaging/macos/build.sh", ".github/workflows/_os-macos.yml"], ["macos"]],
  [["apps/site/server/feedback.ts", "apps/docs/a", "apps/bot/a", "apps/dashboard/a", "apps/vault/a", "infra/lib.sh", "integrations/raycast/a"], ["web"]],
  [["spec/data/tlds.ts"], [...desktop, "web"]],
  [["mobile/core/a", "mobile/shared/a", "crates/mobile-ux/src/lib.rs", "crates/import-ffi/src/lib.rs", "apps/android/a", "apps/ios/a"], ["mobile"]],
]) {
  for (const file of files) test(file, () => assert.deepEqual(lanes([file]), expected));
}

test("CLI builds cover all native targets without compiling the desktop", () => {
  const files = ["plugins/cli/ts/src/a.ts"];
  assert.equal(plan(files).cli, true);
  assert.equal(plan(files).rust, false);
  assert.deepEqual(lanes(files), []);
});

test("phone apps select one native build and shared mobile code selects both", () => {
  for (const files of [[], ["apps/ios/a"], ["apps/android/a"], ["apps/ios/a", "apps/android/a"], ["crates/mobile-store/a"]]) {
    const { ios, android, mobile } = plan(files);
    assert.equal(ios, files.includes("apps/ios/a") || files.includes("crates/mobile-store/a"));
    assert.equal(android, files.includes("apps/android/a") || files.includes("crates/mobile-store/a"));
    assert.equal(mobile, ios || android);
  }
});

test("drafts defer native builds and full-ci never expands an unrelated change into mobile", () => {
  const files = ["apps/android/a", "crates/ui/a"];
  assert.deepEqual(lanes(files, { draft: true }), []);
  assert.deepEqual(lanes(files, { draft: true, full: true }), [...desktop, "mobile", "web"]);
  assert.deepEqual(lanes([], { full: true }), [...desktop, "web"]);
  assert.equal(plan([], { main: true }).arm64, true);
  assert.equal(plan(["engine/windows/arm64.cc"]).arm64, true);
  assert.equal(plan(["apps/site/a"]).rust, false);
});

test("a rename spanning two lanes reports both paths even with embedded newlines", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  const original = process.cwd();
  t.after(() => {
    process.chdir(original);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = () => {
    git("add", ".");
    git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  writeFileSync("old path", "a");
  const before = commit();
  renameSync("old path", "new\npath");
  const sha = commit();
  const both = ["new\npath", "old path"];
  assert.deepEqual(changedFiles({ before }), both);
  assert.deepEqual(changedFiles({ pull_request: { base: { sha: before }, head: { sha } } }), both);
  assert.deepEqual(changedFiles({ before: "0".repeat(40) }), ["new\npath"]);
});
