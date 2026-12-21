import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { taskCompletionTitle } = await jiti.import("./task-completion-title.ts");
const { sessionRowTitle, SESSION_TITLE_MAX_CODE_POINTS } = await jiti.import("./session-row-title.ts");
const { sessionRowTitle: sidebarTitle } = await jiti.import("../components/SessionTree.tsx");
const { catalogFirstMessage } = await jiti.import("./session-reader.ts");
const { skillExpansionToCommand } = await jiti.import("./slash-display.ts");

const ID = "01234567-89ab-cdef-0123-456789abcdef";
const message = (role, content) => ({ type: "message", message: { role, content } });
const user = (content) => message("user", content);
const text = (value) => ({ type: "text", text: value });
const image = { type: "image", data: "fixture-only", mimeType: "image/png" };
const manager = (entries = [], name) => ({
  getSessionId: () => ID,
  getSessionName: () => name,
  getEntries: () => entries,
});
const skill = (args = "") => '<skill name="review" location="/fixture/skills/review/SKILL.md">\n'
  + "References are relative to /fixture/skills/review.\n\n"
  + "Synthetic expanded instructions. ".repeat(1_000) + "\n</skill>"
  + (args ? `\n\n${args}` : "");
const reference = '<session-reference title="Prior &quot;chat&quot; 🚀" id="fixture-reference" path="/fixture/session.jsonl" messages="2">\n'
  + "User: Synthetic private quoted transcript. ".repeat(1_000) + "\n</session-reference>";
const points = (value) => Array.from(value).slice(0, SESSION_TITLE_MAX_CODE_POINTS).join("");

test("shared helper and sidebar export preserve the exact old UI title rule", () => {
  const cases = [
    { name: "Named", firstMessage: "first user" },
    { name: "🚀".repeat(80), firstMessage: "ignored" },
    { name: " \u0000 ", firstMessage: "unchanged UI behavior" },
    { name: "", firstMessage: "a".repeat(80) },
    { firstMessage: `${"a".repeat(49)}🚀more` },
    { firstMessage: " \n\t keep UI whitespace unchanged " },
    { firstMessage: skill("the diff") },
    { firstMessage: skill() },
    { firstMessage: '<skill name="not-an-envelope">keep this</skill>' },
    { firstMessage: catalogFirstMessage(reference) },
    { firstMessage: "" },
    { firstMessage: "(no messages)" },
  ];
  for (const extra of cases) {
    const session = { id: ID, ...extra };
    const oldTitle = session.name
      || Array.from(skillExpansionToCommand(session.firstMessage) ?? session.firstMessage).slice(0, 50).join("")
      || session.id.slice(0, 12);
    assert.equal(sessionRowTitle(session), oldTitle);
    assert.equal(sidebarTitle(session), oldTitle);
  }
});

test("an explicit name never even reads the entries getter and is bounded too", () => {
  for (const name of ["Named fixture", `\u0000 \"Quoted\"\n${"🚀".repeat(80)}\u007f`]) {
    const named = {
      getSessionId: () => ID,
      getSessionName: () => name,
      get getEntries() { throw new Error("named completion must not access entries"); },
    };
    const title = taskCompletionTitle(named);
    const cleanName = name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
    assert.equal(title, points(cleanName).trim());
    assert.ok(Array.from(title).length <= 50);
    assert.equal(title.isWellFormed(), true);
  }
});

test("an unnamed plain title uses the first user, not the latest prompt", () => {
  const first = "Complete the synthetic fixture. " + "Bounded visible title. ".repeat(100);
  const title = taskCompletionTitle(manager([user(first), user("Later prompt must not name this session.")]));
  assert.equal(title, sessionRowTitle({ id: ID, firstMessage: catalogFirstMessage(first) }).trim());
  assert.equal(title, points(first));
  assert.equal(Array.from(title).length, 50);
});

test("runtime text blocks are joined with spaces, ignoring images and empty blocks", () => {
  const title = taskCompletionTitle(manager([user([
    text("First"), image, text(""), text("second"), text("third 🚀"),
  ])]));
  assert.equal(title, "First second third 🚀");
  assert.equal(title, sidebarTitle({ id: ID, firstMessage: catalogFirstMessage("First second third 🚀") }));
});

test("SDK-expanded skills use the catalogue command summary, never the expanded body", () => {
  for (const args of ["", "the diff", "🚀".repeat(80)]) {
    const title = taskCompletionTitle(manager([user(skill(args))]));
    assert.equal(title, points(`/skill:review${args ? ` ${args}` : ""}`));
    assert.doesNotMatch(title, /Synthetic expanded instructions|<skill|References are relative/);
  }
});

test("#session expansions use their decoded summary title, not the quoted transcript", () => {
  assert.equal(catalogFirstMessage(reference), '#Prior "chat" 🚀');
  assert.equal(taskCompletionTitle(manager([user(reference)])), '#Prior "chat" 🚀');
  const prompt = `Compare these\n\n${reference}\n\nwith this fixture.`;
  const title = taskCompletionTitle(manager([user(prompt)]));
  assert.equal(title, 'Compare these #Prior "chat" 🚀 with this fixture.');
  assert.doesNotMatch(title, /Synthetic private|session-reference|fixture\/session/);
});

test("skill arguments with expanded #sessions collapse both layers before any title cut", () => {
  const prompt = skill(`Compare ${reference}`);
  const catalog = '/skill:review Compare\n\n#Prior "chat" 🚀';
  const compact = '/skill:review Compare #Prior "chat" 🚀';
  assert.equal(catalogFirstMessage(prompt), catalog);
  assert.equal(taskCompletionTitle(manager([user(prompt)])), compact);
  assert.equal(sidebarTitle({ id: ID, firstMessage: catalogFirstMessage(prompt) }).replace(/\s+/gu, " "), compact);
  assert.doesNotMatch(catalog, /<skill|session-reference|Synthetic|fixture\/session/);
});

test("images-only, empty first user and no user return undefined, never an English placeholder or id", () => {
  for (const entries of [
    [], [user([image])], [user([])], [user("")],
    [user([image]), user("A later user is not the sidebar's first message.")],
    [message("assistant", [text("Assistant-only fixture.")])],
  ]) assert.equal(taskCompletionTitle(manager(entries)), undefined);
  // This is real user text, not a synthetic catalogue placeholder.
  assert.equal(taskCompletionTitle(manager([user("(no messages)")])), "(no messages)");
});

test("whitespace/control-only text or names clean to empty and permit short-id fallback", () => {
  for (const empty of [" \n\t\r ", "\u0000\u0007\u007f\u0085", "\u200b\u202e\u2066\ufeff"]) {
    assert.equal(taskCompletionTitle(manager([user(empty)])), undefined);
    assert.equal(taskCompletionTitle(manager([user([text(empty), image])])), undefined);
    assert.equal(taskCompletionTitle(manager([], empty)), undefined);
    assert.equal(taskCompletionTitle(manager([user("First user fallback")], empty)), "First user fallback");
  }
});

test("display cleanup preserves quotes and whole emoji within the 50-code-point budget", () => {
  const clean = `"Quoted" ${"a".repeat(40)}🚀`;
  assert.equal(Array.from(clean).length, 50);
  const prompt = `\u0000\t"Quoted"\n${"a".repeat(40)}🚀\u007f ignored tail`;
  const title = taskCompletionTitle(manager([user(prompt)]));
  assert.equal(title, clean);
  assert.equal(title.isWellFormed(), true);
  assert.doesNotMatch(title, /[\p{Cc}\p{Cf}]/u);
});

test("catalogue's 500-code-unit bound is applied before generating the display title", () => {
  const prompt = " ".repeat(500) + "Outside the catalogue summary budget";
  assert.equal(catalogFirstMessage(prompt), " ".repeat(500));
  assert.equal(taskCompletionTitle(manager([user(prompt)])), undefined);
});

test("assistant, toolResult and custom bodies are not read, even before the first user", () => {
  const unread = () => { throw new Error("non-user body must not be read"); };
  const entries = [
    { type: "custom", customType: "fixture", get data() { return unread(); } },
    { type: "custom_message", customType: "fixture", get content() { return unread(); } },
    ...["assistant", "toolResult", "custom"].map((role) => ({
      type: "message", message: { role, get content() { return unread(); } },
    })),
  ];
  assert.equal(taskCompletionTitle(manager(entries)), undefined);
  assert.equal(taskCompletionTitle(manager([...entries, user("Only the actual user names this task.")])), "Only the actual user names this task.");
});

test("real SDK manager: clearing the latest name falls back to its first user title", () => {
  const sdk = SessionManager.inMemory("/fixture");
  sdk.appendMessage({ role: "user", content: [text("First"), image, text("SDK prompt 🚀")], timestamp: 1 });
  sdk.appendCustomMessageEntry("fixture", "Custom body must not become the title.", true);
  sdk.appendSessionInfo("Old name");
  sdk.appendSessionInfo("Latest name");
  assert.equal(taskCompletionTitle(sdk), "Latest name");
  sdk.appendSessionInfo("");
  assert.equal(sdk.getSessionName(), undefined);
  assert.equal(taskCompletionTitle(sdk), "First SDK prompt 🚀");
  sdk.appendMessage({ role: "user", content: "Later prompt", timestamp: 2 });
  assert.equal(taskCompletionTitle(sdk), "First SDK prompt 🚀");
});
