import "../lib/scratch-git.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { jobs, readYaml, workflows } from "./workflows.mjs";

const platforms = ["macos", "linux", "windows"];
const { ci, release } = workflows;
const path = (file) => new URL("../../" + file, import.meta.url);
const normalize = (needs) => [needs ?? []].flat();

test("all workflow dependencies, local calls and pinned external actions resolve", () => {
  for (const [name, { jobs }] of Object.entries(workflows)) {
    const text = readFileSync(path(".github/workflows/" + name + ".yml"), "utf8");
    assert.doesNotMatch(text, /^\s*#|\b(?:packages|apps\/(?:browser|iphone|cli)|\.agents\/skills|crates\/ardia-[\w-]+)\/|\bgpui\b/im, name);
    for (const [id, job] of Object.entries(jobs)) {
      for (const need of normalize(job.needs)) assert.ok(jobs[need] && need !== id, name + "/" + id);
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (!uses) continue;
        if (uses.startsWith("./.github/")) assert.ok(existsSync(path(uses.endsWith(".yml") ? uses : uses + "/action.yml")), uses);
        if (!uses.startsWith("./")) assert.match(uses, /@[a-f0-9]{40}$/);
      }
    }
  }
});

test("every desktop and mobile caller grants the permissions of every called job", () => {
  const levels = ["none", "read", "write"];
  for (const { name, id, job } of jobs) {
    if (!job.uses?.startsWith("./.github/workflows/")) continue;
    const called = workflows[job.uses.split("/").at(-1).replace(/\.yml$/, "")];
    const granted = job.permissions ?? workflows[name].permissions;
    for (const [target, child] of Object.entries(called.jobs)) {
      for (const [scope, needed] of Object.entries(child.permissions ?? called.permissions)) {
        assert.ok(levels.indexOf(granted[scope] ?? "none") >= levels.indexOf(needed), [name, id, target, scope, needed].join(" "));
      }
    }
  }
});

test("only Rust lanes format, and every lane uses the scoped lint runners", () => {
  const { steps } = readYaml("../actions/checks/action.yml").runs;
  const format = steps.find((step) => step.run === "GPUI_CHECKS_HERE=1 scripts/check.sh fmt");
  assert.equal(format.if, "inputs.rust == 'true'");
  for (const command of ["tools/checks/lint-patterns.sh --test", "node tools/checks/lint-render-reach.mjs"]) {
    assert.equal(steps.find((step) => step.run?.split("\n").includes(command)).if, undefined);
  }
  assert.doesNotMatch(JSON.stringify(steps), /ast-grep scan|cargo fmt --all/);
});

test("shared checks have the history needed to verify Windows engine pins", () => {
  for (const job of [ci.jobs.checks, release.jobs["generalized-tests"]]) {
    assert.equal(job.steps.find((step) => step.uses?.startsWith("actions/checkout@")).with["fetch-depth"], 0);
  }
});

test("Linux and Windows build versioned release hosts and consume the prepared blocker", () => {
  for (const os of ["linux", "windows"]) {
    const { env, jobs } = workflows["_os-" + os];
    assert.equal(env.VERSION, "${{ inputs.version }}");
    assert.equal(release.jobs[os].with.version, "${{ inputs.version }}");
    const host = jobs.build.steps.find((step) => /linux-build app-lib|cargo build.*-p app-host/.test(step.run));
    assert.ok(host.run.split(/linux-build app-lib|cargo build/)[0].includes('export ARDIA_RELEASE_VERSION="$VERSION"'));
    for (const { steps } of Object.values(jobs)) {
      for (const [index, step] of steps.entries()) {
        if (step.run?.includes("fetch-engine.ps1")) assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
        if (!step.run?.includes("seed.mjs --check") && !step.run?.includes("windows-script.ps1 assemble")) continue;
        const before = steps.slice(0, index);
        assert.ok(before.some((step) => step.id === "ubo" && step.uses === "./.github/actions/ubo"));
        assert.equal(step.env.UBO, "${{ steps.ubo.outputs.ext_dir }}");
        if (os === "windows") assert.ok(step.run.includes("-UboDir $env:UBO"));
        else assert.ok(before.some((step) => step.uses === "./.github/actions/ubo-seed"));
      }
    }
  }
  assert.ok(workflows["_os-linux"].jobs["package-and-sign"].steps.some((step) => step.run?.includes('seed.mjs --check --blocker "$UBO"')));
});

test("mobile and Arch jobs reference checked-in release inputs", () => {
  const ios = workflows._mobile.jobs.ios.steps.find((step) => step.uses === "./.github/actions/rust-env");
  assert.equal(ios.with.target, "aarch64-apple-ios-sim");
  const android = "apps/android/scripts/androidRelease.ts";
  assert.ok(existsSync(path(android)) && JSON.stringify(workflows["release-mobile"]).includes(android));
  const arch = release.jobs.publish.steps.find((step) => step.run?.includes("/linux/arch/build-package.sh"));
  const key = "scripts/linux/linux-update.pem";
  assert.ok(existsSync(path(key)) && arch.run.includes('$PWD/' + key + ':/' + key + ':ro'));
});

test("one path classifier controls all CI lanes", () => {
  assert.deepEqual(Object.keys(ci.on), ["pull_request", "push"]);
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.equal(ci.jobs.gate.steps.filter((step) => step.id === "plan").length, 1);
  for (const lane of [...platforms, "mobile", "web", "cli"]) {
    assert.ok(ci.jobs[lane].if.includes("needs.gate.outputs." + lane + " == 'true'"));
    assert.ok(ci.jobs.gate.outputs[lane].includes("steps.plan.outputs." + lane));
  }
  assert.deepEqual(ci.jobs.web.strategy.matrix.app, ["site", "docs", "dashboard", "bot", "vault"]);
});

for (const os of platforms) {
  test(os + " uses the same build and test graph in CI and release", () => {
    const file = "_os-" + os;
    const { jobs, on } = workflows[file];
    assert.deepEqual(Object.keys(on), ["workflow_call"]);
    for (const [caller, mode] of [[ci, "ci"], [release, "release"]]) {
      assert.equal(caller.jobs[os].uses, "./.github/workflows/" + file + ".yml");
      assert.equal(caller.jobs[os].with.mode, mode);
    }
    assert.equal(release.jobs[os].needs, "generalized-tests");
    const signing = os === "linux" ? "package-and-sign" : "sign";
    assert.equal(jobs[signing].needs, "build");
    assert.match(jobs[signing].if, /inputs.mode == 'release' && github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main'/);
    assert.deepEqual(jobs.test.needs, ["build", signing]);
    assert.ok(jobs.test.if.includes("inputs.mode == 'ci' || needs." + signing + ".result == 'success'"));
    assert.doesNotMatch(JSON.stringify(jobs.build), /secrets\./);
    for (const cpu of ["x64", "arm64"]) assert.ok(jobs.build.strategy.matrix.cpu.includes(cpu));
  });
}

test("release gates only permit an explicit performance skip after all platform tests succeed", () => {
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  const { inputs } = release.on.workflow_dispatch;
  assert.equal(inputs.dry_run.default, true);
  assert.equal(inputs.skip_perf.default, false);
  const { publish, "perf-gate": perf } = release.jobs;
  assert.deepEqual(perf.needs, platforms);
  assert.deepEqual(publish.needs, ["generalized-tests", ...platforms, "perf-gate"]);
  assert.equal(inputs.from_run.default, "");
  assert.ok(publish.if.includes("needs.generalized-tests.result == 'success'"));
  assert.ok(publish.if.includes("inputs.from_run != '' && !inputs.dry_run && needs.generalized-tests.outputs.tag_sha != ''"));
  for (const os of platforms) assert.ok(publish.if.includes("needs." + os + ".result == 'success'"));
  assert.match(publish.if, /needs.perf-gate.result == 'success' \|\| \(inputs.skip_perf && needs.perf-gate.result == 'skipped'\)/);
  for (const step of publish.steps.filter((step) => step.run?.includes("git push origin"))) assert.match(step.if, /!inputs.dry_run/);
  const assets = publish.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with.name);
  assert.deepEqual(assets.sort(), ["linux-arm64", "linux-x64", "macos-arm64", "macos-x64", "windows"]);
});

test("a single workspace lock determines the Cargo cache on each runner", () => {
  const setup = jobs.flatMap(({ job }) => job.steps ?? []).filter((step) => step.uses === "./.github/actions/rust-env");
  assert.ok(setup.length >= 7);
  for (const { with: inputs } of setup) {
    assert.equal(inputs.lock_hash, "${{ hashFiles('Cargo.lock') }}");
    assert.ok(inputs.cache_prefix.startsWith("workspace-${{ runner.os }}-${{ runner.arch }}"));
    assert.doesNotMatch(inputs.components ?? "", /,/);
  }
  const check = readYaml("../actions/checks/action.yml");
  const rust = check.runs.steps.find((step) => step.run?.includes("cargo test"));
  assert.match(rust.run, /--workspace/);
  assert.equal(rust.env.ARDIA_REQUIRE_IMPORT_CROSSCHECK, "rust");
});

test("seed generations continue sequentially and a resume cannot wipe its own tree", () => {
  const { jobs } = workflows["engine-seed"];
  for (const [kind, count] of [["tree", 3], ["mac", 4]]) {
    for (let n = 1; n <= count; n++) {
      const job = jobs[kind + "-" + n];
      assert.ok(normalize(job.needs).includes("plan"));
      if (n > 1) assert.ok(job.needs.includes(kind + "-" + (n - 1)));
      assert.equal(job.steps.at(-1).uses, "./.github/actions/engine-seed-" + kind);
    }
  }
  const wipe = readYaml("../actions/engine-seed-tree/action.yml").runs.steps.find((step) => step.run?.includes("sudo find"));
  assert.equal(wipe.if, "inputs.fresh == 'true' && inputs.first == 'true'");
});

test("CLI packaging validates three platforms and never publishes a dry run", () => {
  const cli = workflows["release-plugins"];
  assert.deepEqual(cli.on.push.tags, ["cli-v*"]);
  assert.equal(cli.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.deepEqual(cli.jobs.build.strategy.matrix.include.map(({ runner }) => runner), ci.jobs.cli.strategy.matrix.runner);
  assert.equal(cli.jobs.sign["runs-on"], "macos-26");
  assert.deepEqual(cli.jobs.publish.needs, ["validate", "sign"]);
  assert.match(cli.jobs.publish.steps.at(-1).if, /!inputs.dry_run/);
  assert.equal(workflows.maintenance.jobs["update-cua-driver"].if, "github.event.schedule == '0 13 * * *'");
});

test("release ubo-seed publishes a directory only after a successful nonempty engine fetch", (t) => {
  const job = workflows["_os-linux"].jobs["package-and-sign"];
  const step = job.steps.find((s) => s.id === "engine");
  const dir = mkdtempSync(join(tmpdir(), "ubo-fetch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetch = join(dir, "engine/scripts/fetch-engine.sh");
  mkdirSync(dirname(fetch), { recursive: true });
  writeFileSync(fetch, '#!/bin/bash\n[[ "$*" == "--arch linux-x86_64" ]] || exit 2\necho "$RESULT"\nexit "$STATUS"\n', { mode: 0o755 });
  const output = join(dir, "output");
  for (const [status, result] of [[42, "/partial"], [0, ""], [0, "/engine path"]]) {
    writeFileSync(output, "");
    const run = spawnSync("bash", ["-ec", step.run], {
      cwd: dir, encoding: "utf8", env: { ...process.env, ENGINE_ARCH: "linux-x86_64", GITHUB_OUTPUT: output, STATUS: String(status), RESULT: result },
    });
    const ok = status === 0 && result !== "";
    assert.equal(run.status === 0, ok, `fetch returned ${status} and '${result}': ${run.stderr}`);
    assert.equal(readFileSync(output, "utf8"), ok ? `dir=${result}\n` : "");
  }
});

test("release packaging checks out all engine inputs", () => {
  for (const job of [workflows["_os-linux"].jobs["package-and-sign"], workflows["_os-macos"].jobs.sign, workflows["_os-windows"].jobs.sign]) {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.ok(checkout);
    assert.equal(checkout.with?.["sparse-checkout"], undefined);
  }
});

test("Windows verifies signatures in CI and checks the release installer hash before all seven shards", () => {
  const { build, test, signpath } = workflows["_os-windows"].jobs;
  for (const job of [build, signpath]) assert.ok(job.steps.some((step) => step.run === "scripts/build/windows/verify-authenticode.test.ps1"));
  assert.deepEqual(JSON.parse(test.strategy.matrix.shard.match(/'([^']*?,[^']*)'/)[1]), ["1,6,7", "2", "5", "3,4"]);
  assert.equal(test.env.CHECK_SHARD, "${{ matrix.shard }}");
  const run = test.steps.map((step) => step.run).join("\n");
  assert.match(run, /Get-FileHash .* -Algorithm SHA256[\s\S]*-cne .*throw[\s\S]*installer-check\.ps1 .* -Shard \(\$env:CHECK_SHARD -split ","\)/);
});
