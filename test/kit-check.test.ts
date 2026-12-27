// Integration tests for kit-check.ts. Run with: bun test
// Spawns the real CLI against throwaway fixture dirs, always with --no-github (no network).
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

const root = dirname(import.meta.dir);
const check = join(root, "kit-check.ts");

function run(args: string[]) {
  const p = Bun.spawnSync(["bun", check, ...args, "--no-github"]);
  return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
}
function today(): string {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function kit(name: string, fm: string | null, file = "SCOPE.md") {
  const d = join(kits, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, file), fm == null ? "# no frontmatter\n" : "---\n" + fm + "\n---\n# body\n");
  return d;
}
const OK = (name: string) => "kit: " + name + "\ntitle: ok\nstatus: active\ncreated: " + today() + "\nupdated: " + today();

let dir: string, kits: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "kit-check-")); kits = join(dir, "kits"); mkdirSync(kits); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("clean kit passes with exit 0", () => {
  kit("good", OK("good"));
  const r = run([kits]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("1 kit(s)");
  expect(r.out).toContain("0 error(s)");
});

test("missing frontmatter, missing required field, slug mismatch and bad status are ERRORs", () => {
  kit("nofm", null);
  kit("nofield", "kit: nofield\ntitle: x\nstatus: active\ncreated: 2026-01-01");
  kit("slug", OK("other"));
  kit("badstatus", OK("badstatus").replace("status: active", "status: analysis"));
  const r = run([kits]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("no YAML frontmatter");
  expect(r.out).toContain("missing required field: updated");
  expect(r.out).toContain("folder name");
  expect(r.out).toContain('status "analysis" not in schema enum');
});

test("deployed is a valid status and owner/next_step are accepted", () => {
  kit("dep", OK("dep").replace("status: active", "status: deployed\nowner: admin\nnext_step: watch alerts"));
  const r = run([kits]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("0 warning(s)");
});

test("STATE.md is a fallback lead file (WARN), missing lead file is an ERROR", () => {
  kit("statekit", null, "STATE.md");
  mkdirSync(join(kits, "empty"));
  const r = run([kits]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("using STATE.md as lead file");
  expect(r.out).toContain("no lead file");
});

test("rclone conflict copies are ERRORs, testdata named *conflict* is not", () => {
  const d = kit("conf", OK("conf"));
  writeFileSync(join(d, "PLAN.md..path1"), "a");
  const e = kit("testdata", OK("testdata"));
  mkdirSync(join(e, "cache"), { recursive: true });
  writeFileSync(join(e, "cache", "file_case_conflict.txt"), "x");
  const r = run([kits, "--json"]);
  const j = JSON.parse(r.out);
  const conf = j.findings.filter((f: any) => f.check === "conflict");
  expect(conf.length).toBe(1);
  expect(conf[0].kit).toBe("conf");
});

test("updated older than newest file is a WARN, warnings alone exit 0", () => {
  const d = kit("lag", OK("lag").replace(/updated: .*/, "updated: 2026-01-01").replace("status: active", "status: parked"));
  writeFileSync(join(d, "NOTES.md"), "later");
  const r = run([kits]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("older than newest file");
});

test("active kit older than --stale-days warns; parked is exempt", () => {
  kit("old", OK("old").replace(/updated: .*/, "updated: 2026-01-01"));
  kit("parked", OK("parked").replace(/updated: .*/, "updated: 2026-01-01").replace("status: active", "status: parked"));
  const j = JSON.parse(run([kits, "--json", "--stale-days", "14"]).out);
  const age = j.findings.filter((f: any) => f.message.includes("days ago"));
  expect(age.map((f: any) => f.kit)).toEqual(["old"]);
});

test("multiple roots are scanned and usage errors exit 2", () => {
  kit("a", OK("a"));
  const kits2 = join(dir, "kits2"); mkdirSync(kits2);
  mkdirSync(join(kits2, "b")); writeFileSync(join(kits2, "b", "SCOPE.md"), "---\n" + OK("b") + "\n---\n");
  const j = JSON.parse(run([kits, kits2, "--json"]).out);
  expect(j.kits).toBe(2);
  expect(run([]).code).toBe(2);
  expect(run([join(dir, "missing")]).code).toBe(2);
});
