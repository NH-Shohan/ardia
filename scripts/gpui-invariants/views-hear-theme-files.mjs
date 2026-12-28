import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { functionBody, matches, production, read, root, rust, ui } from "../lib/gpui-source.mjs";
import { closingBrace } from "../lib/rust-structure.mjs";

const deafToThemeFiles = {
  [`${ui}/import/mod.rs`]: "#11867",
  [`${ui}/little_search.rs`]: "#11866",
  [`${ui}/onboarding/mod.rs`]: "#11871",
};

const literal = /\bb?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\n])'/g;
const code = (path) => production(read(path)).replace(literal, (token) => token.replace(/[^\n]/g, " "));

function hearsThemeFiles(home, tree = home) {
  const themed = /\bHostTopics::(?:PLUGINS|ALL)\b/;
  const [, topics, handler] = /\bHostLink::new\(\s*[^,]+,([^,]+),\s*window,\s*cx,\s*Self::(\w+)/.exec(home) ?? [];
  const reaches = (name, depth) => {
    let body = functionBody(tree, name) ?? "";
    for (const branch of [...body.matchAll(/\bif\b([^{;]*)\{/g)].reverse()) {
      if (!/\bHostTopics::/.test(branch[1]) || themed.test(branch[1])) continue;
      const open = branch.index + branch[0].length - 1;
      const close = closingBrace(body, open);
      const leaves = branch[1].includes("!") && /\breturn\b/.test(body.slice(open, close));
      body = leaves ? body.slice(0, branch.index) : body.slice(0, open) + body.slice(close + 1);
    }
    return /\blook\s*\.refresh\(/.test(body)
      || (depth > 0 && matches(body, /\bself\s*\.(\w+)\(/g).some((callee) => reaches(callee, depth - 1)));
  };
  return themed.test(topics ?? "") && reaches(handler, 3);
}

test("every view that refreshes a stored Look also refreshes it when a theme file changes", () => {
  const deaf = rust(ui).filter((path) => {
    if (!/\blook\s*\.refresh\(|\blet look = Look::new\([^;]*\bwindow\.appearance\(\)/.test(code(path))) return false;
    const home = [path, `${dirname(path)}/mod.rs`, `${dirname(path)}.rs`]
      .find((file) => existsSync(join(root, file)) && code(file).includes("HostLink::new(")) ?? path;
    const folder = home.replace(/(?:\/mod)?\.rs$/, "");
    return !hearsThemeFiles(code(home), [home, ...(existsSync(join(root, folder)) ? rust(folder) : [])].map(code).join("\n"));
  });
  assert.deepEqual(deaf, Object.keys(deafToThemeFiles).sort(), "a theme file edit is announced only as HostTopics::PLUGINS, so a HostLink on it must lead to look.refresh");
});

test("the theme file rule follows the handler and skips what only other topics reach", () => {
  const view = (body) => `HostLink::new(signal, HostTopics::SITE | HostTopics::PLUGINS, window, cx, Self::heard) fn heard() { ${body} }`;
  assert.ok(hearsThemeFiles(view("if topics.contains(HostTopics::PLUGINS) { self.restyle(); } } fn restyle() { self.look.refresh();")));
  assert.ok(!hearsThemeFiles(view("if topics.contains(HostTopics::SITE) { self.look.refresh(); }")));
  assert.ok(!hearsThemeFiles(view("if !topics.contains(HostTopics::SITE) { return; } self.look.refresh();")));
});
