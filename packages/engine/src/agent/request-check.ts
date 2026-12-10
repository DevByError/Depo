import fs from "node:fs";
import path from "node:path";
import { namedFiles } from "./step-prompt";

/**
 * What the owner's request names that is not in the code yet: API routes ("GET /api/skills/search")
 * and, in a Next.js app, pages ("- /skills/[id] : …"). Small models stop after the first part of a
 * long request (the tables) and say they are done; Depo lists what is still missing and asks them
 * to go on. A route counts as there when its path appears in a source file; a page when its
 * page file exists.
 */

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".data",
  "dist",
  "build",
  "out",
  ".depo",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
]);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|php|java|kt|cs)$/i;
const MAX_FILES = 3000;

export interface RequestedParts {
  routes: { method: string; path: string }[];
  pages: string[];
}

/** The routes and pages a request names. */
export function requestedParts(request: string): RequestedParts {
  const routes = new Map<string, { method: string; path: string }>();
  for (const m of request.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+`?(\/[^\s?`'"),;]*)/g)) {
    const p = (m[2] ?? "").replace(/[.:]+$/, "");
    if (p.length < 2) continue;
    routes.set(`${m[1]} ${p}`, { method: m[1] ?? "GET", path: p });
  }
  const pages = new Set<string>();
  // A list item that starts with a page path followed by " : " or " - " ("- /skills/[id] : name, …").
  for (const m of request.matchAll(/^[ \t]*[-*][ \t]+`?(\/[\w\-[\]/.]*)`?[ \t]+[:–—-][ \t]/gm)) {
    const p = m[1] ?? "";
    if (/^\/api(\/|$)/.test(p)) continue;
    pages.add(p.length > 1 ? p.replace(/\/+$/, "") : p);
  }
  return { routes: [...routes.values()], pages: [...pages] };
}

/** Source files of the copy (not dependencies, builds or Depo's data), up to a limit. */
function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_FILES || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1);
      } else if (SOURCE.test(e.name)) out.push(path.join(dir, e.name));
    }
  };
  walk(root, 0);
  return out;
}

/** Next.js app router folders (`app` with a layout or page), relative to the root. */
export function appDirs(root: string): string[] {
  const found: string[] = [];
  for (const rel of [
    "app",
    "src/app",
    "fe/app",
    "fe/src/app",
    "frontend/app",
    "frontend/src/app",
    "web/app",
    "web/src/app",
    "client/app",
  ]) {
    const dir = path.join(root, rel);
    if (
      ["layout", "page"].some((f) =>
        [".tsx", ".jsx", ".ts", ".js"].some((x) => fs.existsSync(path.join(dir, f + x))),
      )
    )
      found.push(dir);
  }
  return found;
}

/** Does a page file for `route` exist under one of the app folders (route groups like (shop) allowed)? */
export function hasPage(dirs: string[], route: string): boolean {
  const parts = route.split("/").filter(Boolean);
  const matchDir = (dir: string, i: number): boolean => {
    if (i === parts.length)
      return [".tsx", ".jsx", ".ts", ".js", ".mdx"].some((x) => fs.existsSync(path.join(dir, `page${x}`)));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    const want = (parts[i] ?? "").toLowerCase();
    // [id] in the request matches any dynamic folder ([id], [slug]).
    const dynamic = /^\[.+\]$/.test(want);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const n = e.name.toLowerCase();
      if (/^\(.+\)$/.test(n) && matchDir(path.join(dir, e.name), i)) return true;
      if (n === want || (dynamic && /^\[.+\]$/.test(n))) {
        if (matchDir(path.join(dir, e.name), i + 1)) return true;
      }
    }
    return false;
  };
  return dirs.some((d) => matchDir(d, 0));
}

/**
 * Does the app gate pages behind a sign-in? (so a page the user should see after logging in has to
 * be linked or redirected to, not just exist). Looks for the usual auth markers in the code.
 */
export function hasAuth(code: string): boolean {
  return (
    /\b(RequireAuth|requireAuth|useSession|getServerSession|next-auth|signIn|withAuth|isAuthenticated|login_required|useAuth)\b/.test(
      code,
    ) ||
    /\bDepends\(\s*require\b/.test(code) ||
    /["'`]\/(login|signin|sign-in)(?![\w-])/.test(code)
  );
}

/**
 * Is there a link, redirect or navigation to `route` anywhere in the code *outside the route's own
 * page folder*? A page that only its own files mention is built but unreachable: after login the
 * user never gets there. Dynamic routes (`/skills/[id]`) match by their fixed prefix (`/skills`),
 * so a `/skills/${id}` link from the list counts. The home page `/` is always reachable.
 */
export function pageReachable(root: string, route: string): boolean {
  if (route === "/") return true;
  const fixed = (route.split(/[[:{*]/)[0] ?? route).replace(/\/+$/, "");
  if (!fixed || fixed === "/") return false;
  const esc = fixed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(?:href\\s*=\\s*[{(]?\\s*['"\`]|(?:router\\.)?(?:push|replace)\\s*\\(\\s*['"\`]|(?:permanentR|R|r)edirect\\s*\\(\\s*['"\`]|navigate\\s*\\(\\s*['"\`]|to\\s*=\\s*['"\`])${esc}(?![\\w-])`,
  );
  const own = appDirs(root).map((d) => path.join(d, ...route.split("/").filter(Boolean)));
  for (const f of sourceFiles(root)) {
    if (own.some((o) => f === o || f.startsWith(o + path.sep))) continue;
    try {
      const st = fs.statSync(f);
      if (st.size <= 512 * 1024 && re.test(fs.readFileSync(f, "utf8"))) return true;
    } catch {
      // unreadable: skip
    }
  }
  return false;
}

/** The copy's source code, joined (files over 512 KB left out). */
export function sourceCode(root: string): string {
  let code = "";
  for (const f of sourceFiles(root)) {
    try {
      const st = fs.statSync(f);
      if (st.size <= 512 * 1024) code += `${fs.readFileSync(f, "utf8")}\n`;
    } catch {
      // unreadable: skip
    }
  }
  return code;
}

/**
 * Is the route's path in the code? The fixed start of the path counts: "/api/users/:id" is there
 * when "/api/users/" is. A path with no parameters must appear whole ("/api/skill" is not
 * "/api/skills/search").
 */
export function routeIn(code: string, routePath: string): boolean {
  const fixed = routePath.split(/[:{[*]/)[0] ?? routePath;
  const exact = fixed === routePath;
  const re = new RegExp(`${fixed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${exact ? "(?![\\w/-])" : ""}`);
  return re.test(code);
}

/** What the "not done" list says when a request to build or change something changed no file. */
export const NOTHING_CHANGED = "the change itself: no file has changed in this task yet";

/**
 * Does the request ask for something to be built or changed (not only a question)? Design
 * references count: they come to be built with.
 */
export function asksForChange(request: string, hasReferences = false): boolean {
  if (hasReferences) return true;
  const text = request.trim();
  if (!text) return false;
  // "How do I add a page?" asks for an answer, not a change.
  if (QUESTION.test(text) && /\?\s*$/.test(text)) return false;
  return CHANGE_VERB.test(text);
}

const QUESTION =
  /^(how|what|why|where|when|which|who|can|could|does|do|is|are|should|would|will|explain|tell me)\b/i;

const CHANGE_VERB =
  /\b(build|add|create|make|implement|write|change|update|fix|style|theme|design|redesign|refactor|remove|delete|rename|move|replace|use|follow|convert|set ?up|connect|improve|translate|turn)\b/i;

/**
 * The "not done" list for the loop: the request's missing routes and pages, or, when it asks
 * for a change and no file changed in this run, the change itself.
 */
export function stillToDo(
  request: string,
  root: string,
  changed: string[],
  o: { latest?: string; hasReferences?: boolean } = {},
): string[] {
  const missing = [...missingParts(request, root), ...missingFunctions(o.latest ?? request, root, changed)];
  if (missing.length) return missing;
  const misplaced = misplacedFiles(request, root, changed);
  if (misplaced.length) return misplaced;
  const untouched = untouchedTargets(o.latest ?? request, root, changed);
  if (untouched.length) return untouched;
  const noTest = missingTest(o.latest ?? request, changed);
  if (noTest.length) return noTest;
  // A follow-up is judged by its own words: "how does the login work?" after "build a login"
  // asks for no change.
  return !changed.length && asksForChange(o.latest ?? request, o.hasReferences) ? [NOTHING_CHANGED] : [];
}

/**
 * The request names a file that exists ("add multiply to src/math.ts") and the run wrote a file
 * with the same name somewhere else (be/src/math.ts) instead of changing the named one. A small
 * model does this when it is unsure of a path; the owner then gets a copy in the wrong folder and
 * the named file untouched. Returns one line per such file, for the "not done" note.
 */
export function misplacedFiles(request: string, root: string, changed: string[]): string[] {
  if (!changed.length) return [];
  const out: string[] = [];
  const norm = (p: string) => p.replace(/\\/g, "/");
  const done = new Set(changed.map(norm));
  for (const named of namedFiles(root, request)) {
    if (done.has(named)) continue;
    const base = path.posix.basename(named);
    const elsewhere = [...done].filter((c) => c !== named && path.posix.basename(c) === base);
    if (elsewhere.length)
      out.push(
        `${named} (the request names it and it exists, but you wrote ${elsewhere.join(", ")} instead: read ${named} and make the change there, then delete ${elsewhere.join(", ")})`,
      );
  }
  return out;
}

/**
 * Files the request says to put work "in" or "to" ("add multiply to src/math.ts", "a test for it
 * in src/math.test.ts") as paths with a folder. A file that does not exist yet must be written.
 */
export function targetFiles(request: string): string[] {
  const out: string[] = [];
  const re = /\b(?:to|in|into|inside)\s+[`'"(]?((?:[\w.@[\]-]+\/)+[\w.@[\]-]+\.\w{1,5})\b/gi;
  for (const m of request.matchAll(re)) {
    const rel = (m[1] ?? "").replace(/^\.\//, "");
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

/**
 * A request that names a file to change or write ("a test in src/math.test.ts") and a run that
 * never touched it (or never created it): the step must not count as done. A small model writes
 * the first file and forgets the second. Returns one line per file for the "not done" note.
 */
export function untouchedTargets(request: string, root: string, changed: string[]): string[] {
  if (!changed.length || !asksForChange(request)) return [];
  const norm = (p: string) => p.replace(/\\/g, "/");
  const done = new Set(changed.map(norm));
  const out: string[] = [];
  for (const rel of targetFiles(request)) {
    if (done.has(rel)) continue;
    const exists = fs.existsSync(path.join(root, rel));
    out.push(
      exists
        ? `${rel} (the request names it and it has not been changed: read it and make the change there; to add a new test or function put it at the end of the file with append_file and keep what is already there)`
        : `${rel} (the request names it and it does not exist: write it)`,
    );
  }
  return out;
}

const NOT_FUNCTION_NAMES = new Set([
  "function",
  "method",
  "call",
  "fn",
  "def",
  "func",
  "return",
  "if",
  "for",
]);

/**
 * Functions the request names with their parameters ("add divide(a, b)"): each one has to be
 * declared somewhere in the code once the run changed something. A passing test run does not show
 * it: a model can test an old function under the new name.
 */
export function missingFunctions(request: string, root: string, changed: string[]): string[] {
  if (!changed.length || !asksForChange(request)) return [];
  const names = new Map<string, string>();
  for (const m of request.matchAll(
    /(?:^|[\s`'"(])([A-Za-z_]\w{2,})\(\s*([a-z_]\w{0,15}(?:\s*,\s*[a-z_]\w{0,15})*)\s*\)/g,
  )) {
    const name = m[1] ?? "";
    if (!NOT_FUNCTION_NAMES.has(name.toLowerCase())) names.set(name, `${name}(${m[2]})`);
  }
  if (!names.size) return [];
  const code = sourceCode(root);
  const out: string[] = [];
  for (const [name, shown] of names) {
    const declared = new RegExp(
      `\\b(?:function\\*?|const|let|var|def|class|fn|func|fun)\\s+${name}\\b|\\b${name}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\()|^\\s*(?:public |private |static |async )*${name}\\s*\\([^)]*\\)\\s*\\{`,
      "m",
    );
    if (!declared.test(code))
      out.push(
        `the function ${shown} (it is not defined in the code: write it, not only a test. Add it at the end of the source file the request names with append_file, and do not change the functions that are already there)`,
      );
  }
  return out;
}

const TEST_PATH =
  /(^|\/)(test|tests|__tests__|spec)\/|[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/i;

/**
 * The request asks for tests to be written ("with a test", "and tests for it", "add unit tests")
 * and the run changed code but no test file. "Run the tests" does not count as asking.
 */
export function missingTest(request: string, changed: string[]): string[] {
  if (!changed.length || !asksForChange(request)) return [];
  const asks =
    /\b(?:with|and|plus|add|write|include|create)\s+(?:a\s+|an\s+|some\s+|its\s+|their\s+)?(?:new\s+)?(?:unit\s+|extra\s+)?(?:tests?|specs?)\b/i.test(
      request,
    );
  if (!asks) return [];
  if (changed.some((f) => TEST_PATH.test(f.replace(/\\/g, "/")))) return [];
  return ["a test for it (the request asks for one and no test file has been written or changed)"];
}

/** The parts of the request that are not in the code yet, as short lines for the model. */
export function missingParts(request: string, root: string): string[] {
  return requestStatus(request, root)
    .filter((p) => !p.ok)
    .map((p) => p.text);
}

/** Each route and page the request names that Depo can check, and whether the code has it. */
export function requestStatus(request: string, root: string): { text: string; ok: boolean }[] {
  const { routes, pages } = requestedParts(request);
  if (!routes.length && !pages.length) return [];
  const status: { text: string; ok: boolean }[] = [];
  if (routes.length) {
    const code = sourceCode(root);
    for (const r of routes)
      status.push({ text: `the route ${r.method} ${r.path}`, ok: routeIn(code, r.path) });
  }
  const dirs = appDirs(root);
  if (dirs.length) {
    const auth = pages.length ? hasAuth(sourceCode(root)) : false;
    for (const p of pages) {
      const rel = path.relative(root, dirs[0] ?? root).replace(/\\/g, "/");
      const exists = hasPage(dirs, p);
      status.push({ text: `the page ${p} (${rel}${p === "/" ? "" : p}/page.tsx)`, ok: exists });
      // T7: a page can exist and still be unreachable — nothing links or redirects to it, so after
      // signing in the user never gets there. Only check once it exists and the app has a sign-in.
      if (exists && auth && !pageReachable(root, p))
        status.push({
          text: `a link or redirect to the page ${p} (it is built but nothing navigates to it, so no one reaches it after signing in: add a <Link href="${p}"> in the navigation, or redirect to ${p} after login)`,
          ok: false,
        });
    }
  }
  return status;
}

/**
 * The note that asks the model to go on with what is missing; with `first`, to build only the
 * first part (a larger model that takes over for one part).
 */
export function notDoneNote(missing: string[], blocks: boolean, first = false): string {
  const how = `read the files it touches, then ${blocks ? "write the code as file blocks" : "write and edit the files"}`;
  if (missing.length === 1 && missing[0] === NOTHING_CHANGED)
    return [
      "Not done yet: no file has changed, so nothing the request asks for is built.",
      `Make the change now: ${how}. A tool name that does not exist runs nothing; use only your tools${blocks ? " or file blocks" : ""}.`,
      "When the files are changed, say briefly what you changed.",
    ].join("\n");
  if (first)
    return [
      "Not done yet. The request asks for these, and they are not in the code:",
      ...missing.slice(0, 12).map((m) => `- ${m}`),
      `Build ${missing[0]} now (${how}). When it exists, say briefly what you built.`,
    ].join("\n");
  const list = missing.slice(0, 12).map((m) => `- ${m}`);
  if (missing.length > 12) list.push(`- and ${missing.length - 12} more`);
  return [
    "Not done yet. The request asks for these, and they are not in the code:",
    ...list,
    `Build the first one now (${how}), then the next. Finish only when all of them exist, and say briefly what you built.`,
  ].join("\n");
}
