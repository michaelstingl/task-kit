#!/usr/bin/env bun
// kit-check.ts — read-only health check over one or more kit roots (0.10).
// Reports, per kit, what is broken (ERROR) or worth a look (WARN):
//   structure  lead file (SCOPE.md, or STATE.md as fallback), frontmatter, required fields,
//              kit == folder, ISO dates, sync-conflict copies (*..path1, *..path2, *conflict*)
//   schema     status in the kit.schema.json enum; contribution fields checked when `type` is set
//   staleness  `updated` older than the newest file in the kit; active kit untouched > --stale-days
//   github     ONLY frontmatter `links:` + `repos[].refs` (never prose): own PR merged/closed while
//              the kit is still active/submitted, ref moved after `updated`, changes requested, #0
// Exit code 1 only on ERROR; warnings alone exit 0. Never writes anything.
//
// Usage:
//   bun kit-check.ts <kitsDir> [kitsDir...] [--json] [--no-github] [--lint] [--stale-days N]
import { readdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { parseRepos, ownRefs, refsFromText } from "./watch.ts";

const here = import.meta.dir;
const schema = JSON.parse(readFileSync(join(here, "kit.schema.json"), "utf8"));
const props: Record<string, any> = schema.properties ?? {};
const REQUIRED: string[] = schema.required ?? ["kit", "title", "status", "created", "updated"];
const STATUS_ENUM: string[] = props.status?.enum ?? [];
// Statuses where "untouched for N days" is expected and not reported.
const AGE_EXEMPT = new Set(["parked", "reference", "done", "closed", "merged", "deployed"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".cache"]);
// rclone bisync conflict copies: "<name>..path1" / "<name>..path2". A bare "conflict" in a name is NOT one (Go testdata has such files).
const CONFLICT_RE = /\.\.(path1|path2)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type Severity = "ERROR" | "WARN";
export type Finding = { severity: Severity; root: string; kit: string; check: string; message: string };

// CLI behind a guard so tests can import the parsers without running a scan (same as watch.ts).
async function main() {
  // ---- args ----
  const argv = process.argv.slice(2);
  const jsonOut = argv.includes("--json");
  const noGithub = argv.includes("--no-github");
  const withLint = argv.includes("--lint");
  let staleDays = 14;
  const sd = argv.indexOf("--stale-days");
  if (sd >= 0) {
    staleDays = Number(argv[sd + 1]);
    if (!Number.isFinite(staleDays) || staleDays < 0) { console.error("--stale-days needs a non-negative number"); process.exit(2); }
  }
  const roots = argv.filter((a, i) => !a.startsWith("--") && !(sd >= 0 && i === sd + 1));
  if (!roots.length) {
    console.error("usage: bun kit-check.ts <kitsDir> [kitsDir...] [--json] [--no-github] [--lint] [--stale-days N]");
    process.exit(2);
  }
  for (const r of roots) if (!existsSync(r) || !statSync(r).isDirectory()) { console.error(`not a directory: ${r}`); process.exit(2); }

  // ---- frontmatter (flat keys, inline [arrays]; nested `repos:` is read by parseRepos) ----
  type FM = Record<string, any>;
  function unquote(s: string): string {
    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    return s;
  }
  function splitInline(inner: string): string[] {
    // split on commas outside quotes
    const out: string[] = []; let cur = ""; let q = "";
    for (const ch of inner) {
      if (q) { cur += ch; if (ch === q) q = ""; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === ",") { out.push(cur); cur = ""; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out.map(unquote).filter((x) => x !== "");
  }
  function frontmatterBlock(text: string): string | null {
    const t = text.replace(/^\uFEFF/, "");
    if (!/^---\r?\n/.test(t)) return null;
    const end = t.search(/\r?\n---\s*(\r?\n|$)/);
    if (end < 0) return null;
    return t.slice(t.indexOf("\n") + 1, end);
  }
  function parseFrontmatter(text: string): FM | null {
    const body = frontmatterBlock(text);
    if (body == null) return null;
    const fm: FM = {};
    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (/^[ \t]/.test(line) || line.trimStart().startsWith("-")) continue;
      const m = line.match(/^([A-Za-z_]\w*):\s*(.*)$/);
      if (!m) continue;
      let raw = m[2];
      const t = raw.trim();
      if (!t.startsWith('"') && !t.startsWith("'")) raw = raw.replace(/\s+#.*$/, "");
      raw = raw.trim();
      if (raw === "") {
        // block list?
        const items: string[] = [];
        for (let j = i + 1; j < lines.length && /^\s+-\s+/.test(lines[j]); j++) items.push(unquote(lines[j].replace(/^\s+-\s+/, "").replace(/\s+#.*$/, "")));
        fm[m[1]] = items.length ? items : null;
      } else if (raw === "null" || raw === "~") fm[m[1]] = null;
      else if (raw === "true") fm[m[1]] = true;
      else if (raw === "false") fm[m[1]] = false;
      else if (raw.startsWith("[") && raw.endsWith("]")) fm[m[1]] = splitInline(raw.slice(1, -1));
      else fm[m[1]] = unquote(raw);
    }
    return fm;
  }

  function isIsoDate(v: any): boolean {
    if (typeof v !== "string" || !DATE_RE.test(v)) return false;
    const d = new Date(v + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }
  function localDate(ms: number): string {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const today = localDate(Date.now());
  function daysBetween(a: string, b: string): number {
    return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  }

  type Walk = { newest: { date: string; file: string } | null; conflicts: string[] };
  function walk(dir: string, rel = ""): Walk {
    const out: Walk = { newest: null, conflicts: [] };
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      let st; try { st = statSync(p); } catch { continue; }
      if (CONFLICT_RE.test(name)) { out.conflicts.push(r); if (st.isDirectory()) continue; continue; }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        const sub = walk(p, r);
        out.conflicts.push(...sub.conflicts);
        if (sub.newest && (!out.newest || sub.newest.date > out.newest.date)) out.newest = sub.newest;
      } else if (st.isFile() && name !== ".DS_Store") {
        const date = localDate(st.mtimeMs);
        if (!out.newest || date > out.newest.date) out.newest = { date, file: r };
      }
    }
    return out;
  }

  // ---- contribution fields (only when `type` is set) ----
  const CONTRIB_FIELDS = ["upstream", "issue_url", "type", "reproduced", "repro_feasible", "spec_anchor", "verdict", "owned_upstream", "priority", "upstream_pr", "internal_issue"];
  function checkContribution(fm: FM): string[] {
    const errs: string[] = [];
    for (const k of CONTRIB_FIELDS) {
      const v = fm[k];
      if (v == null || !(k in fm)) continue;
      const p = props[k];
      if (!p) continue;
      if (p.enum && !p.enum.includes(v)) errs.push(`${k}="${v}" not in [${p.enum.join(", ")}]`);
      if (p.pattern && typeof v === "string" && !new RegExp(p.pattern).test(v)) errs.push(`${k}="${v}" is not org/repo#n`);
      if (k === "owned_upstream" && !(v === false || (typeof v === "string" && v.length > 0))) errs.push(`owned_upstream must be false or a non-empty string`);
    }
    for (const k of ["upstream", "type"]) if (fm[k] == null) errs.push(`contribution kit missing ${k}`);
    return errs;
  }

  // ---- GitHub ----
  type GhInfo = { state: string; updated: string; pr: boolean; review: string } | null;
  const ghCache = new Map<string, GhInfo>();
  let ghBroken = false;
  function gh(args: string[]): any {
    const p = Bun.spawnSync(["gh", ...args], { stderr: "pipe" });
    if (p.exitCode !== 0) return null;
    try { return JSON.parse(p.stdout.toString()); } catch { return null; }
  }
  function ghLookup(ref: string): GhInfo {
    if (ghCache.has(ref)) return ghCache.get(ref)!;
    const [orr, n] = ref.split("#");
    const [o, r] = orr.split("/");
    const d = gh(["api", `repos/${o}/${r}/issues/${n}`, "--jq", "{state:.state,updated:.updated_at,pr:(.pull_request!=null)}"]);
    let info: GhInfo = null;
    if (d) {
      let state = d.state;
      let review = "";
      if (d.pr && d.state === "closed") {
        const pr = gh(["api", `repos/${o}/${r}/pulls/${n}`, "--jq", "{merged:.merged}"]);
        if (pr?.merged) state = "merged";
      }
      if (d.pr && state === "open") {
        const rv = gh(["pr", "view", n, "--repo", `${o}/${r}`, "--json", "reviewDecision"]);
        review = rv?.reviewDecision ?? "";
      }
      info = { state, updated: String(d.updated ?? "").slice(0, 10), pr: !!d.pr, review };
    }
    ghCache.set(ref, info);
    return info;
  }

  /** Refs declared in frontmatter only: `links:` entries (org/repo#n or GitHub issue/PR URLs) and `repos[].refs`. */
  function frontmatterRefs(text: string, fm: FM): { refs: string[]; invalid: string[] } {
    const repos = parseRepos(text);
    const links: string[] = Array.isArray(fm.links) ? fm.links.map(String) : typeof fm.links === "string" ? [fm.links] : [];
    const refs = new Set<string>();
    const invalid: string[] = [];
    for (const l of links) for (const r of refsFromText(l, repos[0]?.repo)) refs.add(r);
  // contribution kits record their upstream issue/PR in frontmatter fields rather than links:
  for (const k of ["upstream", "upstream_pr", "internal_issue"]) {
    const v = fm[k];
    if (typeof v !== "string") continue;
    const up = typeof fm.upstream === "string" ? fm.upstream.split("#")[0] : undefined;
    for (const r of refsFromText(v, repos[0]?.repo ?? up)) refs.add(r);
  }
    for (const e of repos) for (const r of e.refs) refs.add(r);
    for (const r of refs) if (/#0$/.test(r)) invalid.push(r);
    for (const l of links) if (/(^|[^\d])#0$/.test(l.trim())) invalid.push(l.trim());
    return { refs: [...refs].filter((r) => !/#0$/.test(r)).sort(), invalid: [...new Set(invalid)] };
  }

  // ---- scan ----
  const findings: Finding[] = [];
  const kitsSeen: { root: string; kit: string }[] = [];
  function add(severity: Severity, root: string, kit: string, check: string, message: string) {
    findings.push({ severity, root, kit, check, message });
  }

  if (!noGithub) {
    const v = Bun.spawnSync(["gh", "auth", "status"], { stderr: "pipe" });
    if (v.exitCode !== 0) { ghBroken = true; }
  }

  for (const rootArg of roots) {
    const root = resolve(rootArg);
    const rootLabel = basename(resolve(root, "..")) + "/" + basename(root);
    for (const name of readdirSync(root).sort()) {
      if (name.startsWith(".")) continue;
      const dir = join(root, name);
      let st; try { st = statSync(dir); } catch { continue; }
      if (!st.isDirectory() || name.endsWith("-worktree")) continue;
      kitsSeen.push({ root: rootLabel, kit: name });
      const w = walk(dir);
      if (w.conflicts.length) {
        const shown = w.conflicts.slice(0, 4).join(", ") + (w.conflicts.length > 4 ? `, … (${w.conflicts.length} total)` : "");
        add("ERROR", rootLabel, name, "conflict", `sync-conflict copies present: ${shown} — resolve manually, do not delete without review`);
      }
      const leadName = existsSync(join(dir, "SCOPE.md")) ? "SCOPE.md" : existsSync(join(dir, "STATE.md")) ? "STATE.md" : null;
      if (!leadName) { add("ERROR", rootLabel, name, "structure", "no lead file (SCOPE.md, or STATE.md as fallback)"); continue; }
      if (leadName === "STATE.md") add("WARN", rootLabel, name, "structure", "no SCOPE.md; using STATE.md as lead file");
      const text = readFileSync(join(dir, leadName), "utf8");
      const fm = parseFrontmatter(text);
      if (!fm) { add("ERROR", rootLabel, name, "structure", `${leadName}: no YAML frontmatter`); continue; }

      for (const k of REQUIRED) if (fm[k] == null || fm[k] === "") add("ERROR", rootLabel, name, "schema", `missing required field: ${k}`);
      if (fm.kit && fm.kit !== name) add("ERROR", rootLabel, name, "structure", `kit "${fm.kit}" ≠ folder name "${name}"`);
      for (const k of ["created", "updated"]) if (fm[k] && !isIsoDate(fm[k])) add("ERROR", rootLabel, name, "schema", `${k}="${fm[k]}" is not a YYYY-MM-DD date`);
      const status = typeof fm.status === "string" ? fm.status : "";
      if (status && STATUS_ENUM.length && !STATUS_ENUM.includes(status)) add("ERROR", rootLabel, name, "schema", `status "${status}" not in schema enum`);
      for (const k of ["owner", "next_step"]) if (k in fm && fm[k] != null && typeof fm[k] !== "string") add("WARN", rootLabel, name, "schema", `${k} should be a single-line string`);
      if (fm.links != null && !Array.isArray(fm.links)) add("WARN", rootLabel, name, "schema", "links should be a list");
      if ("type" in fm && fm.type != null) for (const e of checkContribution(fm)) add("WARN", rootLabel, name, "contribution", e);

      // repos[] shape
      const repoPat = props.repos?.items?.properties?.repo?.pattern && new RegExp(props.repos.items.properties.repo.pattern);
      parseRepos(text).forEach((e, i) => { if (repoPat && !repoPat.test(e.repo)) add("WARN", rootLabel, name, "schema", `repos[${i}] repo "${e.repo}" is not owner/name`); });

      // staleness
      const updated = isIsoDate(fm.updated) ? fm.updated : null;
      if (updated && w.newest && w.newest.date > updated)
        add("WARN", rootLabel, name, "stale", `updated ${updated} is older than newest file ${w.newest.file} (${w.newest.date})`);
      if (updated && status && !AGE_EXEMPT.has(status)) {
        const age = daysBetween(updated, today);
        if (age > staleDays) add("WARN", rootLabel, name, "stale", `status ${status}, last updated ${updated} (${age} days ago > ${staleDays})`);
      }

      // github drift — frontmatter refs only
      const { refs, invalid } = frontmatterRefs(text, fm);
      for (const r of invalid) add("WARN", rootLabel, name, "github", `invalid placeholder ref ${r}`);
      if (noGithub || ghBroken) continue;
      const own = new Set(ownRefs(text));
      const ownPrStates: string[] = [];
      let ownAllResolved = true;
      for (const ref of refs) {
        const info = ghLookup(ref);
        if (!info) { add("WARN", rootLabel, name, "github", `${ref} not found or no access`); if (own.has(ref)) ownAllResolved = false; continue; }
        const terminal = info.state === "merged" || info.state === "closed";
        if (own.has(ref) && info.pr) ownPrStates.push(info.state);
        // Only the kit's OWN PRs (repos[] entry with a branch) say something about the kit's status;
        // a merged PR in links: is usually just a reference.
        if (info.pr && terminal && own.has(ref) && (status === "active" || status === "submitted"))
          add("WARN", rootLabel, name, "github", `own PR ${ref} is ${info.state}, kit still ${status}`);
        if (info.review === "CHANGES_REQUESTED") add("WARN", rootLabel, name, "github", `${ref}: changes requested`);
        if (updated && info.updated && info.updated > updated) add("WARN", rootLabel, name, "github", `${ref} moved ${info.updated}, after kit updated ${updated}`);
      }
    }

    if (withLint) {
      const p = Bun.spawnSync(["bun", join(here, "lint.ts"), root], { stderr: "pipe" });
      const out = p.stdout.toString();
      let cur = "";
      for (const line of out.split("\n")) {
        const k = line.match(/^✗\s+(\S+)/);
        if (k) { cur = k[1]; continue; }
        const v = line.match(/^\s{4}(\S.*)$/);
        if (v && cur) add("WARN", rootLabel, cur, "lint", v[1].replace(/\s+/g, " "));
      }
    }
  }

  if (ghBroken) findings.unshift({ severity: "WARN", root: "-", kit: "-", check: "github", message: "gh not authenticated — GitHub drift checks skipped (use --no-github to silence)" });

  const errors = findings.filter((f) => f.severity === "ERROR");
  const warns = findings.filter((f) => f.severity === "WARN");
  if (jsonOut) {
    console.log(JSON.stringify({ schema_version: schema.version, checked_at: new Date().toISOString(), roots, kits: kitsSeen.length, stale_days: staleDays, github: !noGithub && !ghBroken, errors: errors.length, warnings: warns.length, findings }, null, 2));
  } else {
    const byKit = new Map<string, Finding[]>();
    for (const f of findings) { const key = `${f.root} · ${f.kit}`; if (!byKit.has(key)) byKit.set(key, []); byKit.get(key)!.push(f); }
    for (const sev of ["ERROR", "WARN"] as Severity[]) {
      const keys = [...byKit.keys()].filter((k) => byKit.get(k)!.some((f) => f.severity === sev));
      const n = sev === "ERROR" ? errors.length : warns.length;
      console.log(`\n${sev} (${n})`);
      if (!n) { console.log("  none"); continue; }
      for (const k of keys) {
        const fs = byKit.get(k)!.filter((f) => f.severity === sev);
        console.log(`  ${k}`);
        for (const f of fs) console.log(`    [${f.check}] ${f.message}`);
      }
    }
    const kitsWithErrors = new Set(errors.map((f) => f.root + f.kit)).size;
    console.log(`\n${kitsSeen.length} kit(s) in ${roots.length} root(s) · ${errors.length} error(s) in ${kitsWithErrors} kit(s) · ${warns.length} warning(s) · schema v${schema.version} · kit-check.ts`);
  }
  process.exit(errors.length ? 1 : 0);

}

if (import.meta.main) await main();
