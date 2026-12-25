// Package exactly the staged runtime. Fail instead of silently omitting edits
// or files that have not yet been added to Git.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const notices = ["LICENSE", "NOTICE"];
const inputs = ["extension/", ...notices];
const unstaged = git("diff", "--name-only", "--", ...inputs);
const untracked = git("ls-files", "--others", "--exclude-standard", "--", ...inputs);
if (unstaged || untracked) {
  throw new Error("Review and stage runtime changes before packaging.\n" + [unstaged, untracked].filter(Boolean).join("\n"));
}

const tree = git("write-tree", "--prefix=extension/");
const manifest = JSON.parse(git("show", tree + ":manifest.json"));
const files = new Set(git("ls-tree", "-r", "--name-only", tree).split("\n"));
const required = [
  manifest.background.service_worker,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap(script => [...script.js, ...(script.css ?? [])]),
  ...manifest.web_accessible_resources.flatMap(group => group.resources.filter(name => !name.includes("*"))),
  "content/fonts/mono.woff2", "content/fonts/serif.woff2", "content/fonts/OFL.txt"
];
for (const file of required) {
  if (!files.has(file)) throw new Error("Missing extension file " + file);
}

const output = path.join(root, "release");
fs.mkdirSync(output, { recursive: true });
const zip = path.join(output, "Rapidplay-" + manifest.version + ".zip");
// The subtree has no root .gitattributes. Keep the staged LF bytes on Windows.
git("-c", "core.autocrlf=false", "archive", "-9", "--format=zip", "--output=" + zip,
  ...notices.map(file => "--add-file=" + file), tree);
fs.copyFileSync(zip, path.join(output, "Rapidplay-design-test.zip"));
console.log("Packaged " + files.size + " runtime files from Git tree " + tree + " in " + zip);
