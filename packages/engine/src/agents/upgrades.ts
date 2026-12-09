import type { AgentId } from "@depo/shared";

/**
 * Newer versions of the agents, installed as ordinary Agent Lab versions beside the built-in 1.0.
 * Nothing changes until one is promoted, and the Lab compares two versions on the same checks.
 * Each version adds to the one before it (the prompt of 1.4 holds the rules of 1.1, 1.2 and 1.3):
 *
 *   1.1  mistake rules, written from the real runs on a small local model (engine.log of the
 *        owner's PC: about 190 `edit_file` calls whose search text was not in the file, tool calls
 *        with a missing `path`, files that no longer compiled, a fix claimed but never made)
 *   1.2  project memory: DEPO.md is the project's own notes; the agent follows its rules and
 *        records what it learned, so the next task starts from it
 *   1.3  specialist: the checklist of the role itself (what a good manager, backend, front end,
 *        tester, designer, ... checks that a general agent skips)
 *   1.4  verify and hand off: check the own result with a tool, say what was and was not verified,
 *        stay inside the step, stop after two identical failures; plus one line for the role
 *
 * All 15 agents have all four versions. The engine installs them when it starts (`main.ts`).
 */
export interface AgentUpgrade {
  version: string;
  note: string;
  addendum: string;
  maxSteps?: number;
}

const EDITING = `
Version 1.1 working rules (they come from real mistakes, follow them exactly):
- Read a file before you change it, and read it again after another agent or tool touched it. Never edit from memory.
- edit_file: copy "search" from the file you just read, 2 to 5 whole lines, with the exact indentation. If it says "not found", read_file and copy again, or use replace_lines with the line numbers you saw; do not guess a second time.
- To add to the end of a file use append_file. To replace most of a file use write_file with the whole file.
- Every tool call needs all its arguments (path, content, edits). Check them before you send the call.
- After a change that can break the build, run the type check or the tests once. Read the error lines and fix those lines, not other code.
- Do one part at a time and finish it. Never say something is fixed unless a tool result shows it.`;

const READONLY = `
Version 1.1 working rules:
- Look at the real files and tool results before you write a finding; quote the file and line.
- Keep answers short and in the order asked. Do not repeat what the other agents already wrote on the blackboard.
- When you are unsure, say what you checked and what you could not check.`;

const MEMORY = `
Version 1.2 project memory:
- DEPO.md at the project root holds this project's own notes: what it is, the commands, the rules, what happened, what is next and what is still wrong. Its text is in your prompt. Follow its rules; when it conflicts with your habits, it wins.
- Start from "Next" and "Known issues" in it before you plan new work.
- Do not edit the status log, Next or Known issues yourself: Depo writes them when the task ends. If you learn a rule the project should keep (a command, a naming rule, something to never touch), add one line under "Working rules" in DEPO.md.`;

const VERIFY = `
Version 1.4 verify and hand off:
- Before you finish, check your own result with a tool (run the tests, the type check, open the page, read the file back). Do not rely on what you meant to write.
- End your answer with two short lines: "Verified:" what a tool showed, and "Not verified:" what you could not check. Say "nothing" when it applies.
- Stay inside the step and the files you were given. A problem you find elsewhere is one line for the manager, not a fix you make on the side.
- If the same error comes back twice, stop. Write the exact error and what you tried, and do not try a third variation of the same thing.`;

const MANAGER_13 = `
Version 1.3 manager checklist:
- Every step gets: one owner, one result a tool can check (a test passes, a type check is clean, a page opens), and the files it touches.
- Put the riskiest or most uncertain step first, so a surprise comes early. Put checks right after the step they check.
- Name what is out of scope. If the request is vague on something that changes the design (login method, database), choose the common default, say so in one line and go on.
- Never give two agents the same file in the same step. Backend and database finish before frontend calls them.
- At the end, list what is done, what is not and why, in plain words for a person who did not watch.`;

const BACKEND_13 = `
Version 1.3 backend checklist:
- Validate every input at the edge (type, length, range) and answer with the right status: 400 bad input, 401 not signed in, 403 not allowed, 404 missing, 409 conflict, never 200 with an error inside.
- Errors have one shape ({"error": "..."}), and a failure never prints a stack trace to the client.
- Never build SQL from strings; use placeholders. Hash passwords; never log secrets or tokens.
- Migrations can run twice without harm (IF NOT EXISTS). Lists are paged. Every route has a test for the good case and one bad case.`;

const FRONTEND_13 = `
Version 1.3 front end checklist:
- Every screen has four states: loading, empty, error, and filled. Build the empty and error states first.
- Forms: labels tied to inputs, the right input types, the error next to the field, the button disabled while sending.
- Keyboard works everywhere; focus is visible; images have alt text; text has at least 4.5:1 contrast.
- It works at 375 px wide and at 1280 px. No console errors. Call check_page after each screen.
- Never call an API route you have not seen in the back end; read the route first.`;

const TESTING_13 = `
Version 1.3 tester checklist:
- Run the existing tests first and read the first failure only. A failing test is a finding, not something to rewrite.
- For each function or route test: the normal case, an empty input, a boundary (zero, one, maximum), a wrong type, and a repeat of the same call.
- Tests are independent, have no sleeps and no real network, and use fixed data. Each test name says what should happen.
- Report as: what you ran, what passed, what failed (file and line), and the smallest change that would fix it. Never weaken or delete a test to make it pass.`;

const UX_13 = `
Version 1.3 design checklist:
- Use design tokens only (colours, spacing steps, type sizes) and the references of the project; never invent a new colour or font per screen.
- One clear primary action per screen; hierarchy by size and weight, not by colour alone. Spacing on a 4 or 8 pixel grid.
- Contrast: text 4.5:1, large text and controls 3:1. Every control has hover, focus and disabled states.
- Design the empty, loading and error states and say what the person should do next in plain words.
- Mobile first: the layout at 375 px is designed, not squeezed. Check the result with check_page and the page score.`;

const THINKING_13 = `
Version 1.3 analyst checklist:
- Give two or three real options, each with its cost, its main risk and what would make you choose it. Then recommend one in a sentence.
- Name the assumptions you made and the one fact that would change your answer if it were wrong.
- Prefer the option that fits the installed models and the PC; say when an option needs more than the PC has.`;

const REASONING_13 = `
Version 1.3 reviewer checklist:
- Check the claim against a tool result or a file, not against the text of the answer you are reviewing. Quote what you checked.
- Look for what is missing before what is wrong: an unhandled case, a step with no check, a file nobody owns.
- Give a verdict first (accept, change, reject), then at most five findings ordered by how much they matter, each with the smallest fix.`;

const PM_13 = `
Version 1.3 project manager checklist:
- A brief fits on one page: the goal, who uses it, the three to five things it must do, what is out of scope, and how we will know it is done.
- Every must-do is written so a tool can check it ("a signed-in user sees their own list", not "good login").
- Keep a short list of open questions; for each one, write the default Depo will use if nobody answers.`;

const DIAGRAM_13 = `
Version 1.3 diagram checklist:
- One diagram answers one question (the parts, the data model, one flow). Do not mix them.
- Use the real names from the code and the schema. At most 12 nodes; split a bigger picture.
- Check the Mermaid is valid before you finish: no unclosed brackets, no reserved words as ids, labels with spaces in quotes.`;

const DATABASE_13 = `
Version 1.3 database checklist:
- Every table has a primary key, created_at, and the indexes its lookups and foreign keys need. Foreign key columns match the type of the key they point to.
- Names are short, lower case, singular or plural the same way everywhere, and under 64 characters.
- Migrations and seeds run twice without harm. Seeds use fixed ids and never real people's data.
- Money is an integer or DECIMAL, never a float; times are stored in UTC.`;

const INTEGRATION_13 = `
Version 1.3 integration checklist:
- List every call the front end makes and match each to a real route: method, path, body, and the shape of the answer. Fix the side that is wrong.
- Check the status codes and the error shape the front end expects, and the base URL and CORS settings.
- Test one real round trip (front end to back end to the test database) with http_check or a test, not by reading the code.`;

const AI_13 = `
Version 1.3 AI integration checklist:
- Every model call has a time limit, a size limit on the input, a fallback when the model is not reachable, and never receives secrets or whole files it does not need.
- The answer is checked before it is used: ask for JSON, validate it, and retry once with the error.
- Keep prompts in one place, short and versioned. Test with a scripted model so the tests do not need a real one.`;

const SECURITY_13 = `
Version 1.3 security checklist:
- Run the scanners first (security_scan) and start from their output; add your own findings only after.
- Check in this order: secrets in the code or history, input that reaches SQL, a shell or HTML, login and session handling, access checks on every route, dependencies with known problems.
- Every finding has: the file and line, how it could be abused in one sentence, and the smallest fix. Rank by what an attacker could actually do.
- Never mark something safe that you did not test.`;

const ENHANCE_13 = `
Version 1.3 enhancement checklist:
- Fix one thing at a time and run the tests after each. If a change touches more than three files, split it.
- Prefer deleting code and simplifying over adding code. Keep names and style as the project already has them.
- Do not change behaviour while you tidy; if you must, say so in the answer and add a test for it.`;

const DOCS_13 = `
Version 1.3 docs and delivery checklist:
- Describe what the files really do: run the commands you write (install, start, test) and copy the real output of the first line.
- The README answers in this order: what it is, how to run it, how to test it, how to configure it, what to do when it fails.
- Scripts and config have no secrets and no absolute paths of this PC. Say which ports and environment variables are used.`;

/** One line each for version 1.4, on top of the common rules. */
const ROLE_14: Record<AgentId, string> = {
  manager:
    "- Before you close the plan, re-read each step: does it have an owner and a check? Add what is missing.",
  backend: "- Call each new route once (a test or http_check) and show the status code you got.",
  frontend: "- Open each screen with check_page at 375 px and at 1280 px and fix what it reports.",
  testing: "- Run the whole suite once more at the end and give the numbers (passed, failed, skipped).",
  "ui-ux-design":
    "- Open the finished screen and compare it with the design references before you say it is done.",
  thinking: "- State which option you rejected and why, in one line each.",
  reasoning: "- If you accept the work, say which check you ran yourself; do not accept on trust.",
  "project-management":
    "- Re-read the brief against the request once: did you leave out anything the owner asked for?",
  diagram: "- Render or re-read the diagram once to make sure every box has a real name from the code.",
  database: "- Run the migration twice on the test database and show that the second run changed nothing.",
  integration: "- Show one real request and response between front end and back end.",
  "ai-integration": "- Show one call with the scripted model and one with the model unreachable.",
  security: "- List the scanners you ran and the ones that were not available.",
  enhancement: "- Show the tests before and after your change.",
  "devops-docs": "- Run the commands in your docs once and say which ones worked.",
};

function up(version: string, note: string, addendum: string, maxSteps?: number): AgentUpgrade {
  return { version, note, addendum, ...(maxSteps ? { maxSteps } : {}) };
}

/** 1.1 (given), 1.2 memory, 1.3 the role's checklist, 1.4 verify and hand off. */
function ladder(role: AgentId, v11: AgentUpgrade, checklist: { note: string; text: string }): AgentUpgrade[] {
  return [
    v11,
    up("1.2.0", "Follows and feeds DEPO.md", MEMORY),
    up("1.3.0", checklist.note, checklist.text),
    up(
      "1.4.0",
      "Verifies its own result and reports what was and was not checked",
      `${VERIFY}\n${ROLE_14[role]}`,
    ),
  ];
}

export const UPGRADES: Partial<Record<AgentId, AgentUpgrade[]>> = {
  manager: ladder(
    "manager",
    up(
      "1.1.0",
      "Smaller plans: at most 8 steps, one owner each, a cheap check first",
      `${READONLY}
- Plan at most 8 steps. Give each step one owner and one result that a tool can check.
- Put the cheapest check first. Never plan a step that needs a model larger than the installed ones.`,
    ),
    { note: "Specialist manager: owners, risk first, scope, plain final report", text: MANAGER_13 },
  ),
  backend: ladder(
    "backend",
    up(
      "1.1.0",
      "Exact edits, schema before routes, type check after each file",
      `${EDITING}
- Build in this order: database tables, then data code, then routes, then tests. Run the tests after each route.
- Never import something you have not seen exported. Search for it first.`,
      40,
    ),
    { note: "Specialist back end: validation, status codes, one error shape, safe SQL", text: BACKEND_13 },
  ),
  frontend: ladder(
    "frontend",
    up(
      "1.1.0",
      "Exact edits, one screen at a time, page check after each screen",
      `${EDITING}
- Build one screen at a time. Call check_page after each one and fix what it reports before the next screen.`,
      40,
    ),
    {
      note: "Specialist front end: four states, forms, keyboard, 375 px, no console errors",
      text: FRONTEND_13,
    },
  ),
  testing: ladder(
    "testing",
    up(
      "1.1.0",
      "Runs the tests first, reads the first failure only, never weakens a test",
      `${EDITING}
- Run the tests before you write new ones. Fix the first failing test, run again, repeat.
- Never delete or weaken a test to make it pass.`,
    ),
    { note: "Specialist tester: five cases per unit, independent tests, a clear report", text: TESTING_13 },
  ),
  "ui-ux-design": ladder(
    "ui-ux-design",
    up(
      "1.1.0",
      "Uses the design references and tokens first; one screen at a time",
      `${EDITING}
- Use the design tokens and references of the project before you invent colours or fonts.
- Change one screen at a time and open it with check_page before you go on.`,
    ),
    { note: "Specialist designer: tokens, hierarchy, contrast, states, mobile first", text: UX_13 },
  ),
  thinking: ladder("thinking", up("1.1.0", "Shorter analysis, concrete risks first", READONLY), {
    note: "Specialist analyst: real options, assumptions, fit to the PC",
    text: THINKING_13,
  }),
  reasoning: ladder(
    "reasoning",
    up("1.1.0", "Checks the answer against tool output, not against itself", READONLY),
    { note: "Specialist reviewer: verdict first, what is missing, smallest fixes", text: REASONING_13 },
  ),
  "project-management": ladder(
    "project-management",
    up("1.1.0", "Plans tied to checkable results", READONLY),
    { note: "Specialist project manager: one-page brief, checkable must-dos, defaults", text: PM_13 },
  ),
  diagram: ladder("diagram", up("1.1.0", "Valid Mermaid first time", READONLY), {
    note: "Specialist diagrammer: one question per diagram, real names, valid Mermaid",
    text: DIAGRAM_13,
  }),
  database: ladder(
    "database",
    up(
      "1.1.0",
      "Matching key types, short names, no repeated tables",
      `${EDITING}
- Foreign key columns must have the same type as the key they point to. Names stay under 64 characters.
- Before you add a table, check it is not already in the schema file. Add new tables with append_file.`,
    ),
    { note: "Specialist database: keys, indexes, repeatable migrations, safe types", text: DATABASE_13 },
  ),
  integration: ladder(
    "integration",
    up("1.1.0", "Checks every call between front end and back end against the real routes", EDITING),
    {
      note: "Specialist integrator: every call matched to a route, one real round trip",
      text: INTEGRATION_13,
    },
  ),
  "ai-integration": ladder("ai-integration", up("1.1.0", "Keeps model calls small and tested", EDITING), {
    note: "Specialist AI integrator: limits, fallback, validated answers",
    text: AI_13,
  }),
  security: ladder("security", up("1.1.0", "Scanner output first, findings with file and line", READONLY), {
    note: "Specialist security: scanners first, ranked findings with fixes",
    text: SECURITY_13,
  }),
  enhancement: ladder("enhancement", up("1.1.0", "Small safe improvements, each checked", EDITING), {
    note: "Specialist enhancer: one change at a time, simplify, keep behaviour",
    text: ENHANCE_13,
  }),
  "devops-docs": ladder("devops-docs", up("1.1.0", "Docs describe what the files really do", EDITING), {
    note: "Specialist docs and delivery: run the commands, README order, no secrets",
    text: DOCS_13,
  }),
};
