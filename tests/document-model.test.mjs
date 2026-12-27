import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { streamSessionRecords } from "../lib/session-record-reader.mjs";
import { extractReadingText, normalizeReadableMessageText, omitInternalMemoryCitations } from "../lib/reading-content.mjs";
import { collectProjectableMessageAttachments } from "../lib/reading-asset-selection.mjs";

import {
  DOCUMENT_BLOCK_KIND,
  DOCUMENT_ROLE,
  MAX_DOCUMENT_LINK_TARGET_LENGTH,
  MAX_TABLE_COLUMNS,
  MAX_TITLE_SOURCE_LENGTH,
  classifyLinkTarget,
  createDocumentMessage,
  createSessionDocumentHeader,
  deriveDocumentTitle,
  inlineDisplayText,
  parseDocumentBlocks,
  shortenTitle,
  tableColumnShares,
} from "../lib/document-model.mjs";
import { DOCUMENT_TITLE_CASES, LOCAL_TARGET_MARKERS, unicodeTitleCases } from "./fixtures/document-titles.mjs";

test("reading text extraction never coerces invalid fields of known text content types", () => {
  const invalidValues = [42, true, false, null, { private_marker: "OBJECT_MUST_NOT_RENDER" }, {}, ["ARRAY_MUST_NOT_RENDER"], []];
  for (const type of ["input_text", "output_text", "text"]) {
    assert.equal(extractReadingText([{ type, text: "VISIBLE" }]), "VISIBLE");
    assert.equal(extractReadingText([{ type, text: "" }]), "");
    assert.equal(extractReadingText([{ type }]), "");
    for (const value of invalidValues) {
      assert.equal(extractReadingText([{ type, text: value, input_text: "ALTERNATE_MUST_NOT_RENDER", output_text: "ALTERNATE_MUST_NOT_RENDER" }]), "");
    }
  }
});

test("reading projection treats Raw-only immediate content as opaque subtrees", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "model-descriptor-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, "attachment.jsonl");
  await fs.writeFile(file, JSON.stringify({ image: "data:image/png;base64,AA==" }));
  const [record] = await Array.fromAsync(streamSessionRecords(file));
  const image = () => ({ type: "input_image", image_url: record.attachments[0] });
  const rawOnlyParts = [
    { name: "invalid object with nested image", part: { type: "output_text", text: { nested: image("invalid-object") } } },
    { name: "invalid object with nested text", part: { type: "output_text", text: { nested: { type: "output_text", text: "RAW_ONLY_TEXT" } } } },
    { name: "invalid object with image and text", part: { type: "output_text", text: { image: image("invalid-mixed"), text: "RAW_ONLY_TEXT" } } },
    { name: "invalid object with deep image", part: { type: "output_text", text: { one: { two: { three: image("invalid-deep") } } } } },
    { name: "invalid array with image", part: { type: "output_text", text: [image("invalid-array")] } },
    { name: "unknown content with image", part: { type: "future_content", nested: image("unknown") } },
    { name: "known Raw-only content with image", part: { type: "refusal", nested: image("known-raw") } },
  ];
  for (const fixture of rawOnlyParts) {
    assert.deepEqual(collectProjectableMessageAttachments([fixture.part]), [], fixture.name);
    assert.equal(extractReadingText([fixture.part]), "", fixture.name);
  }

  const validText = { type: "output_text", text: "VISIBLE_TEXT" };
  const validImage = image("visible-image");
  const invalid = rawOnlyParts[0].part;
  assert.equal(extractReadingText([invalid, validText]), "VISIBLE_TEXT");
  assert.deepEqual(collectProjectableMessageAttachments([invalid, validText]), []);
  assert.deepEqual(collectProjectableMessageAttachments([invalid, validImage]), [validImage.image_url]);
  assert.deepEqual(collectProjectableMessageAttachments([invalid, validText, validImage]), [validImage.image_url]);
});

test("document model preserves roles, block structure, links, and stable origins", () => {
  const sessionId = "11111111-1111-7111-8111-111111111111";
  const header = createSessionDocumentHeader({
    id: sessionId,
    displayTitle: "Umlaute äöü & XML <>",
    cwd: "C:\\Projects\\alpha",
    storage: "active",
    timestamp: "2026-08-24T10:00:00.000Z",
    updatedAt: "2026-08-24T10:01:00.000Z",
    models: ["gpt-5.5", "gpt-5.6-sol"],
  });
  assert.deepEqual(header.origin, { sessionId });
  assert.equal(header.metadata.sessionId, sessionId);
  assert.deepEqual(header.metadata.models, ["gpt-5.5", "gpt-5.6-sol"]);
  assert.equal(header.metadata.modelLabel, "Models");
  assert.equal(header.metadata.model, "gpt-5.5 → gpt-5.6-sol");
  assert.equal(Object.hasOwn(header, "rawSession"), false, "the document contract must not retain a complete Raw session");

  const message = createDocumentMessage({
    sessionId,
    recordOrdinal: 7,
    role: DOCUMENT_ROLE.UNCLASSIFIED,
    label: "Unclassified user-role record",
    timestamp: "2026-08-24T10:00:07.000Z",
    text: [
      "# Heading",
      "",
      "Paragraph with [safe link](https://example.invalid/a?x=1&y=2).",
      "",
      "- first",
      "- second",
      "",
      "1. ordered",
      "2. next",
      "",
      "```js",
      "const xml = '<tag>&';",
      "```",
      "",
      "[local](file:///C:/secret.txt), [drive](C:\\secret.txt), [UNC](\\\\server\\share), [script](javascript:alert(1)), [data](data:text/plain,secret), and [mail](mailto:test@example.com).",
    ].join("\n"),
    attachments: [{ sha256: "a".repeat(64), sourceSha256: "b".repeat(64), mediaType: "image/png", decodedBytes: 68 }],
  });

  assert.equal(message.role, DOCUMENT_ROLE.UNCLASSIFIED);
  assert.deepEqual(message.origin, { sessionId, recordOrdinal: 7 });
  assert.deepEqual(message.blocks.map((block) => block.kind), [
    DOCUMENT_BLOCK_KIND.HEADING,
    DOCUMENT_BLOCK_KIND.PARAGRAPH,
    DOCUMENT_BLOCK_KIND.LIST,
    DOCUMENT_BLOCK_KIND.LIST,
    DOCUMENT_BLOCK_KIND.CODE,
    DOCUMENT_BLOCK_KIND.PARAGRAPH,
  ]);
  assert.equal(message.blocks[2].ordered, false);
  assert.equal(message.blocks[3].ordered, true);
  assert.equal(message.blocks[4].language, "js");
  assert.equal(message.blocks[4].text, "const xml = '<tag>&';");
  const safeLink = message.blocks[1].inlines.find((inline) => inline.kind === "link");
  assert.equal(safeLink.target, "https://example.invalid/a?x=1&y=2");
  assert.equal(safeLink.blocked, false);
  const blockedLinks = message.blocks.at(-1).inlines.filter((inline) => inline.kind === "link");
  assert.deepEqual(blockedLinks.map((inline) => [inline.blocked, inline.reason, inline.target]), [
    [true, "file-link", ""],
    [true, "file-link", ""],
    [true, "network-path", ""],
    [true, "unsupported-protocol", ""],
    [true, "unsupported-protocol", ""],
    [true, "unsupported-protocol", ""],
  ]);
  assert.deepEqual(message.attachments[0].origin, { sessionId, recordOrdinal: 7, attachmentOrdinal: 1 });
  assert.ok(Object.isFrozen(message) && Object.isFrozen(message.blocks) && Object.isFrozen(message.attachments));
});

test("document model allows only canonical bounded HTTP and HTTPS targets", () => {
  assert.deepEqual(classifyLinkTarget("https://openai.com/"), { allowed: true, reason: "", target: "https://openai.com/" });
  assert.deepEqual(classifyLinkTarget("HTTP://Example.COM"), { allowed: true, reason: "", target: "http://example.com/" });
  assert.equal(classifyLinkTarget("https://exa mple.com/").reason, "invalid-link");
  assert.equal(classifyLinkTarget(`https://example.com/${"a".repeat(MAX_DOCUMENT_LINK_TARGET_LENGTH)}`).reason, "link-too-long");
  for (const target of ["javascript:alert(1)", "data:text/plain,secret", "ftp://example.com/", "mailto:test@example.com", "file:///C:/secret.txt", "\\\\server\\share", "C:\\secret.txt"]) {
    assert.equal(classifyLinkTarget(target).allowed, false, target);
  }
});

test("document model starts a link label at its own opening bracket", () => {
  const message = createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 3,
    role: DOCUMENT_ROLE.USER,
    text: "[27] user: Check the later - [notes.docx](C:\\Synthetic\\notes.docx) and [a [b] c](https://example.invalid/) end",
  });
  const inlines = message.blocks[0].inlines;
  assert.deepEqual(inlines.map(inline => [inline.kind, inline.text ?? inline.label, inline.blocked ?? null]), [
    ["text", "[27] user: Check the later - ", null],
    ["link", "notes.docx", true],
    ["text", " and ", null],
    ["link", "a [b] c", false],
    ["text", " end", null],
  ]);
});

test("document model matches link labels around escapes, code and unmatched brackets", () => {
  const inlinesOf = text => createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 4,
    role: DOCUMENT_ROLE.USER,
    text,
  }).blocks[0].inlines.map(inline => inline.kind === "link"
    ? ["link", inline.label, inline.blocked ? inline.reason : inline.target]
    : ["text", inline.text]);
  const cases = [
    [String.raw`[27] user: Check - [notes.docx](C:\Demo\notes.docx)`,
      [["text", "[27] user: Check - "], ["link", "notes.docx", "file-link"]]],
    [String.raw`[Docs \[draft](https://example.invalid/)`,
      [["link", String.raw`Docs \[draft`, "https://example.invalid/"]]],
    [String.raw`[27] user: [Docs \] draft](https://example.invalid/)`,
      [["text", "[27] user: "], ["link", String.raw`Docs \] draft`, "https://example.invalid/"]]],
    ["[Docs `[` x](https://example.invalid/)",
      [["link", "Docs `[` x", "https://example.invalid/"]]],
    ["[27] user: foo](https://example.invalid/)",
      [["text", "[27] user: foo](https://example.invalid/)"]]],
    ["[27] user: [a [b [c]] d](https://example.invalid/)",
      [["text", "[27] user: "], ["link", "a [b [c]] d", "https://example.invalid/"]]],
    ["[a](https://a.example.invalid/)[b](http://b.example.invalid/x) and [c](https://c.example.invalid/)",
      [["link", "a", "https://a.example.invalid/"], ["link", "b", "http://b.example.invalid/x"], ["text", " and "], ["link", "c", "https://c.example.invalid/"]]],
    ["[x] (y) z] [ok](https://example.invalid/)",
      [["text", "[x] (y) z] "], ["link", "ok", "https://example.invalid/"]]],
    [String.raw`[a \\[b](https://example.invalid/)`,
      [["text", String.raw`[a \\`], ["link", "b", "https://example.invalid/"]]],
    [String.raw`[a \\\[b](https://example.invalid/)`,
      [["link", String.raw`a \\\[b`, "https://example.invalid/"]]],
    [String.raw`\[a](https://example.invalid/)`,
      [["text", String.raw`\[a](https://example.invalid/)`]]],
    ["`[a](https://example.invalid/)` and [b](https://example.invalid/)",
      [["text", "`[a](https://example.invalid/)` and "], ["link", "b", "https://example.invalid/"]]],
    ["`` [x` `` [y](https://example.invalid/)",
      [["text", "`` [x` `` "], ["link", "y", "https://example.invalid/"]]],
    ["`open [a](https://example.invalid/)",
      [["text", "`open "], ["link", "a", "https://example.invalid/"]]],
    [String.raw`[share](\\server\share) [file](file:///C:/x) [web](http://example.invalid/w)`,
      [["link", "share", "network-path"], ["text", " "], ["link", "file", "file-link"], ["text", " "], ["link", "web", "http://example.invalid/w"]]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(inlinesOf(text), expected, text);
});

test("document model ends a link target at its matching parenthesis", () => {
  const inlinesOf = text => createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 5,
    role: DOCUMENT_ROLE.USER,
    text,
  }).blocks.flatMap(block => block.inlines).map(inline => inline.kind === "link"
    ? ["link", inline.label, inline.blocked ? inline.reason : inline.target]
    : ["text", inline.text]);
  const cases = [
    ["[Java](https://de.wikipedia.org/wiki/Java_(Programmiersprache)) end",
      [["link", "Java", "https://de.wikipedia.org/wiki/Java_(Programmiersprache)"], ["text", " end"]]],
    ["[x](https://example.invalid/a_(b_(c))_d) and [y](https://example.invalid/y)",
      [["link", "x", "https://example.invalid/a_(b_(c))_d"], ["text", " and "], ["link", "y", "https://example.invalid/y"]]],
    ["[a](https://example.invalid/a)) x",
      [["link", "a", "https://example.invalid/a"], ["text", ") x"]]],
    ["[a](https://a.example.invalid/ [b](https://example.invalid/b)",
      [["text", "[a](https://a.example.invalid/ "], ["link", "b", "https://example.invalid/b"]]],
    ["[a](https://a.example.invalid/ [b](https://example.invalid/b) [c](https://example.invalid/c)",
      [["text", "[a](https://a.example.invalid/ "], ["link", "b", "https://example.invalid/b"], ["text", " "], ["link", "c", "https://example.invalid/c"]]],
    ["see [a](https://example.invalid/",
      [["text", "see [a](https://example.invalid/"]]],
    [String.raw`[notes](C:\Demo\notes (draft).docx) end`,
      [["link", "notes", "file-link"], ["text", " end"]]],
    ["[a](https://example.invalid/(x\n) [b](https://example.invalid/b)",
      [["text", "[a](https://example.invalid/(x\n) "], ["link", "b", "https://example.invalid/b"]]],
    [String.raw`see [a](/srv/demo/a\(b.docx) end`,
      [["text", "see "], ["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](/srv/demo/a\(b\(c\).docx) and [w](https://example.invalid/w_(x))`,
      [["link", "a", "file-link"], ["text", " and "], ["link", "w", "https://example.invalid/w_(x)"]]],
    [String.raw`([a](/srv/demo/a\(b.docx) and [c](/srv/demo/c.docx))`,
      [["text", "("], ["link", "a", "file-link"], ["text", " and "], ["link", "c", "file-link"], ["text", ")"]]],
    [String.raw`[a](C:\Demo\(b.docx) and [c](C:\Demo\(x86)\c.docx) end`,
      [["link", "a", "file-link"], ["text", " and "], ["link", "c", "file-link"], ["text", " end"]]],
    [String.raw`[a](/srv/demo/a\(1\).docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`(see [folder](C:\(old\(new\\) today).`,
      [["text", "(see "], ["link", "folder", "file-link"], ["text", " today)."]]],
    [String.raw`[a](/srv/demo/a\).docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](/srv/demo/a\)/b/c.docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](/srv/demo/a\) b.docx) and [c](/srv/demo/c.docx)`,
      [["link", "a", "file-link"], ["text", " and "], ["link", "c", "file-link"]]],
    [String.raw`([a](/srv/demo/a\)/b.docx) today) end`,
      [["text", "("], ["link", "a", "file-link"], ["text", " today) end"]]],
    [String.raw`[a](/srv/demo/a(b\)c)d) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](file:///srv/a\).docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](C:/Demo/a\).docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](C:\Demo\a\).docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](C:\Demo\a\)\b\c.docx) end`,
      [["link", "a", "file-link"], ["text", " end"]]],
    [String.raw`[a](\\server\share\a\).docx) end`,
      [["link", "a", "network-path"], ["text", " end"]]],
    [String.raw`(see [folder](C:\Demo\) for details) end`,
      [["text", "(see "], ["link", "folder", "file-link"], ["text", " for details) end"]]],
    [String.raw`(see [drive](C:\), then [folder](\\server\share\)). a) b)`,
      [["text", "(see "], ["link", "drive", "file-link"], ["text", ", then "], ["link", "folder", "network-path"], ["text", "). a) b)"]]],
    [String.raw`[a](/srv/demo/a\) and [b](https://example.invalid/b))`,
      [["link", "a", "file-link"], ["text", " and "], ["link", "b", "https://example.invalid/b"], ["text", ")"]]],
    [String.raw`[w](https://example.invalid/a\)b) end`,
      [["link", "w", "https://example.invalid/a/"], ["text", "b) end"]]],
    [String.raw`[w](https://example.invalid/a\(b) end`,
      [["text", String.raw`[w](https://example.invalid/a\(b) end`]]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(inlinesOf(text), expected, text);
});

test("document model tells an escaped parenthesis in a Windows path from the last folder separator", () => {
  // Shows links as "<label>", so that visible parts of a path stand out.
  const shown = (text) => parseDocumentBlocks(text)[0].inlines.map((inline) => inline.kind === "link" ? `<${inline.label}>` : inline.text).join("");
  const cases = [
    // The path goes on after "\)", because the parentheses only match up that way.
    [String.raw`[a](C:\Demo\a\)(Draft)\plan.docx) end`, "<a> end"],
    [String.raw`[a](C:\Demo\a\)[old]\plan.docx) end`, "<a> end"],
    [String.raw`[a](C:\Demo\a\)Plan [final](1).docx) end`, "<a> end"],
    [String.raw`[a](C:\Demo\1\) Plans.docx) end`, "<a> end"],
    [String.raw`[a](C:\Demo\a\) new version) end`, "<a> end"],
    [String.raw`[a](C:\Demo\a\)b) end`, "<a> end"],
    [String.raw`(phase 2) see [a](C:\Demo\a\)-b.docx) end`, "(phase 2) see <a> end"],
    [String.raw`(see [a](C:\Demo\a\)-new version.docx) in the appendix) end`, "(see <a> in the appendix) end"],
    [String.raw`(see [a](C:\Demo\a\)-new version.docx) in phase 2) end`, "(see <a> in phase 2) end"],
    [String.raw`(see [a](C:\Demo\a\) new version.docx)) end`, "(see <a>) end"],
    [String.raw`(see [a](C:\Demo\a\)(Draft 2)\plans)) end`, "(see <a>) end"],
    [String.raw`(see [a](C:\Demo\a\)-b.docx)` + "\nin the appendix) end", "(see <a>\nin the appendix) end"],
    [String.raw`(see [a](C:\Demo\a\)\b.docx) end`, "(see <a> end"],
    // The path ends at "\)" and visible text follows.
    [String.raw`(see [a](C:\Demo\)-content before the move) end`, "(see <a>-content before the move) end"],
    [String.raw`(see [a](C:\Demo\)-plan.docx) end`, "(see <a>-plan.docx) end"],
    [String.raw`(see [a](C:\Demo\) and plan.docx) end`, "(see <a> and plan.docx) end"],
    ["(this line opens\nand " + String.raw`[a](C:\Demo\) for details) end`, "(this line opens\nand <a> for details) end"],
    [String.raw`((see [a](C:\Demo\)-content)) end`, "((see <a>-content)) end"],
    [String.raw`(see [a](C:\Demo\) for details) and 2) more :)`, "(see <a> for details) and 2) more :)"],
    [String.raw`(see [a](C:\Demo\), then C:\New\plan.docx) end`, "(see <a>, then C:\\New\\plan.docx) end"],
    [String.raw`[a](C:\Demo\)-content: a) plans, b) notes`, "<a>-content: a) plans, b) notes"],
    [String.raw`[a](C:\Demo\) and 1) plans`, "<a> and 1) plans"],
    [String.raw`[a](C:\Demo\) is ready :)`, "<a> is ready :)"],
    [String.raw`[a](C:\Demo\) is ready ;-)`, "<a> is ready ;-)"],
    ["[a](C:\\Demo\\) holds `x)` end", "<a> holds `x)` end"],
    [String.raw`[a](C:\Demo\)) end`, "<a>) end"],
    [String.raw`([a](C:\Demo\)/[b](C:\New)) end`, "(<a>/<b>) end"],
  ];
  for (const [text, expected] of cases) assert.equal(shown(text), expected, text);
});

test("document model keeps an unclosed link target from swallowing later links", () => {
  const inlinesOf = text => createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 6,
    role: DOCUMENT_ROLE.USER,
    text,
  }).blocks.flatMap(block => block.inlines).map(inline => inline.kind === "link"
    ? ["link", inline.label, inline.blocked ? inline.reason : inline.target]
    : ["text", inline.text]);
  const cases = [
    ["Quellen (siehe [A](https://a.invalid/ und [B](https://b.invalid/) sowie [C](https://c.invalid/)).",
      [["text", "Quellen (siehe [A](https://a.invalid/ und "], ["link", "B", "https://b.invalid/"], ["text", " sowie "], ["link", "C", "https://c.invalid/"], ["text", ")."]]],
    ["Siehe ([A](https://a.invalid/ oder [B](https://b.invalid/)).",
      [["text", "Siehe ([A](https://a.invalid/ oder "], ["link", "B", "https://b.invalid/"], ["text", ")."]]],
    ["[A](https://a.invalid/ dann [Option b) Start](https://b.invalid/) danach",
      [["text", "[A](https://a.invalid/ dann "], ["link", "Option b) Start", "https://b.invalid/"], ["text", " danach"]]],
    ["[A](https://a.invalid/ dann [Use `)`](https://b.invalid/) danach",
      [["text", "[A](https://a.invalid/ dann "], ["link", "Use `)`", "https://b.invalid/"], ["text", " danach"]]],
    ["Quellen (siehe [A](https://a.invalid/) und [B](https://b.invalid/) sowie [C](https://c.invalid/)).",
      [["text", "Quellen (siehe "], ["link", "A", "https://a.invalid/"], ["text", " und "], ["link", "B", "https://b.invalid/"], ["text", " sowie "], ["link", "C", "https://c.invalid/"], ["text", ")."]]],
    ["[Java](https://de.wikipedia.org/wiki/Java_(Programmiersprache))",
      [["link", "Java", "https://de.wikipedia.org/wiki/Java_(Programmiersprache)"]]],
    ["[x](https://example.invalid/a_(b_(c))_d?x=1&y=two#sec_(d))",
      [["link", "x", "https://example.invalid/a_(b_(c))_d?x=1&y=two#sec_(d)"]]],
    [String.raw`[notes](C:\Demo\notes (draft).docx)`, [["link", "notes", "file-link"]]],
    [String.raw`[notes](C:\Demo\(1).docx)`, [["link", "notes", "file-link"]]],
    [String.raw`[my notes](C:\My Docs\notes (draft) v2.docx) end`, [["link", "my notes", "file-link"], ["text", " end"]]],
    ["[Docs \\[draft](https://a.invalid/(x)) and [Use `)`](https://b.invalid/)",
      [["link", String.raw`Docs \[draft`, "https://a.invalid/(x)"], ["text", " and "], ["link", "Use `)`", "https://b.invalid/"]]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(inlinesOf(text), expected, text);
});

test("document model keeps local targets with brackets blocked and web targets with brackets whole", () => {
  const inlinesOf = text => createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 8,
    role: DOCUMENT_ROLE.USER,
    text,
  }).blocks.flatMap(block => block.inlines).map(inline => inline.kind === "link"
    ? ["link", inline.label, inline.blocked ? inline.reason : inline.target]
    : ["text", inline.text]);
  const blocked = [
    [String.raw`C:\My Docs\notes [draft].docx`, "file-link"],
    [String.raw`C:\My Docs\notes[draft].docx`, "file-link"],
    ["/home/demo/My Docs/[x].docx", "file-link"],
    [String.raw`C:\My Docs\[x].docx`, "file-link"],
    [String.raw`C:\Demo\(1).docx`, "file-link"],
    [String.raw`C:\My Docs\notes (draft) v2.docx`, "file-link"],
    [String.raw`C:\My Docs\notes [draft] (2).docx`, "file-link"],
    [String.raw`\\server\My Share\notes [draft] (2).docx`, "network-path"],
    ["//server/My Share/notes [draft].docx", "network-path"],
    ["file:///C:/My Docs/notes [draft] (2).docx", "file-link"],
  ];
  for (const [target, reason] of blocked) {
    const text = `see [notes](${target}) end`;
    assert.deepEqual(inlinesOf(text), [["text", "see "], ["link", "notes", reason], ["text", " end"]], text);
  }
  const web = [
    ["https://example.invalid/?filter[name]=a", "https://example.invalid/?filter[name]=a"],
    ["https://[2001:db8::1]/docs", "https://[2001:db8::1]/docs"],
  ];
  for (const [target, href] of web) {
    for (const [before, after] of [["", ""], [" ", ""], ["", " "], [" ", " "], ["\t", "\t"]]) {
      const text = `[web](${before}${target}${after}) end`;
      assert.deepEqual(inlinesOf(text), [["link", "web", href], ["text", " end"]], JSON.stringify(text));
    }
  }
});

test("document model keeps targets whole when a file name looks like a link label", () => {
  const inlinesOf = text => createDocumentMessage({
    sessionId: "11111111-1111-7111-8111-111111111111",
    recordOrdinal: 9,
    role: DOCUMENT_ROLE.USER,
    text,
  }).blocks.flatMap(block => block.inlines).map(inline => inline.kind === "link"
    ? ["link", inline.label, inline.target, inline.reason]
    : ["text", inline.text]);
  const local = [
    [String.raw`C:\My Docs\Plan [final](1).docx`, "file-link"],
    [String.raw`C:\My Docs\notes [draft](2).docx`, "file-link"],
    [String.raw`C:\My Docs\notes[draft](2).docx`, "file-link"],
    [String.raw`C:\My Docs\[x](1).docx`, "file-link"],
    ["/home/demo/My Docs/[x](1).docx", "file-link"],
    ["/home/demo/My Docs/Plan [final](1).docx", "file-link"],
    [String.raw`\\server\My Share\notes [draft](2).docx`, "network-path"],
    ["//server/My Share/notes [draft](2).docx", "network-path"],
    ["file:///C:/My Docs/notes [draft](2).docx", "file-link"],
  ];
  const web = [
    "https://example.invalid/Report[DE](1).pdf",
    "https://example.invalid/Report[final](2).docx",
    "https://example.invalid/a_[x](b_(c)).pdf",
  ];
  const cases = [
    ...local.flatMap(([target, reason]) => [["", ""], [" ", " "]].map(([before, after]) =>
      [`[notes](${before}${target}${after})`, [["link", "notes", "", reason]]])),
    ...web.flatMap(target => [["", ""], [" ", ""], ["", " "], [" ", " "], ["\t", "\t"], ["   ", ""]].map(([before, after]) =>
      [`[Bericht](${before}${target}${after})`, [["link", "Bericht", target, ""]]])),
    ["[Bericht]( https://example.invalid/Report[DE](1).pdf ) und [B](https://b.invalid/)",
      [["link", "Bericht", "https://example.invalid/Report[DE](1).pdf", ""], ["text", " und "], ["link", "B", "https://b.invalid/", ""]]],
    [String.raw`[notes](C:\My Docs\Plan [final](1).docx) und [B](https://b.invalid/)`,
      [["link", "notes", "", "file-link"], ["text", " und "], ["link", "B", "https://b.invalid/", ""]]],
    [String.raw`Siehe ([A](C:\My Docs\offen und [B](https://b.invalid/)).`,
      [["text", String.raw`Siehe ([A](C:\My Docs\offen und `], ["link", "B", "https://b.invalid/", ""], ["text", ")."]]],
    [String.raw`Siehe ([A](C:\My Docs\offen und [B]( https://b.invalid/ )).`,
      [["text", String.raw`Siehe ([A](C:\My Docs\offen und `], ["link", "B", "https://b.invalid/", ""], ["text", ")."]]],
    [String.raw`Siehe ([A](C:\My Docs\offen (1) [x](2) und [B](https://b.invalid/)).`,
      [["text", String.raw`Siehe ([A](C:\My Docs\offen (1) `], ["link", "x", "", "invalid-link"], ["text", " und "], ["link", "B", "https://b.invalid/", ""], ["text", ")."]]],
    ["Siehe ([A]( https://a.invalid/ und [B](https://b.invalid/)).",
      [["text", "Siehe ([A]( https://a.invalid/ und "], ["link", "B", "https://b.invalid/", ""], ["text", ")."]]],
    ["Siehe ([A](https://a.invalid/ und [B](docs/b.md)).",
      [["text", "Siehe ([A](https://a.invalid/ und "], ["link", "B", "", "invalid-link"], ["text", ")."]]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(inlinesOf(text), expected, JSON.stringify(text));
});

test("document model never continues a link target across a line break", () => {
  for (const lineBreak of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
    for (const source of [`[A](https://a.invalid/start${lineBreak}Ende) [B](https://b.invalid/)`, `[A](https://a.invalid/start${lineBreak}) [B](https://b.invalid/)`]) {
      const inlines = createDocumentMessage({
        sessionId: "11111111-1111-7111-8111-111111111111",
        recordOrdinal: 7,
        role: DOCUMENT_ROLE.USER,
        text: source,
      }).blocks.flatMap(block => block.inlines);
      const name = JSON.stringify(source);
      assert.deepEqual(inlines.filter(inline => inline.kind === "link").map(inline => [inline.label, inline.target, inline.blocked]), [["B", "https://b.invalid/", false]], name);
      const shown = inlines.map(inline => inline.kind === "link" ? "" : inline.text).join("");
      assert.ok(shown.startsWith("[A](https://a.invalid/start"), name);
      assert.ok(shown.endsWith(") "), name);
      assert.ok(!shown.includes("blocked"), name);
    }
  }
});

test("document model rejects ambiguous origins and unknown roles", () => {
  assert.throws(() => createSessionDocumentHeader({}), /session ID is required/);
  assert.throws(() => createDocumentMessage({ sessionId: "session", recordOrdinal: 0, role: DOCUMENT_ROLE.USER }), /positive integer/);
  assert.throws(() => createDocumentMessage({ sessionId: "session", recordOrdinal: 1, role: "GUESSED" }), /Unsupported document role/);
});

test("technical image markers require adjacent renderable image parts and preserve literal source", () => {
  const t = text => ({type:"input_text",text});
  const image = {type:"input_image",image_url:"synthetic-descriptor"};
  for (const marker of ["<image>","<image name=[Image #1]>"]) {
    const content=[t("Text — ‘source’ **bold**"),t(marker),image,t("</image>")];
    assert.equal(extractReadingText(content,p=>p===image),"Text — ‘source’ **bold**");
    assert.ok(extractReadingText(content,()=>false).includes(marker));
    assert.equal(content[1].text,marker);
  }
  for (const marker of ["<image name=[Image #0]>","<image name=[Image #x]>","<image> example","> <image>","    <image>","`<image>`"]) {
    assert.ok(extractReadingText([t(marker),image],()=>true).includes(marker));
  }
  assert.equal(extractReadingText([t("<image>"),t("ordinary text"),image],()=>true),"<image>\n\nordinary text");
  const fenced=[t("```text"),t("<image>"),image,t("</image>"),t("```")];
  assert.ok(extractReadingText(fenced,()=>true).includes("<image>"));
  for (const prefix of [" ", "  ", "   "]) {
    assert.ok(extractReadingText([t(`${prefix}~~~text`),t("<image>"),image,t("</image>"),t(`${prefix}~~~`)],()=>true).includes("<image>"));
  }
  assert.equal(extractReadingText([t("</image>")],()=>true),"</image>");
});

test("Readable normalization removes only canonical assistant memory citations", () => {
  const citation = [
    "<oai-mem-citation>",
    "<citation_entries>",
    "MEMORY.md:1-2|note=[synthetic]",
    "</citation_entries>",
    "<rollout_ids>",
    "11111111-1111-7111-8111-111111111111",
    "</rollout_ids>",
    "</oai-mem-citation>",
  ].join("\n");
  assert.equal(normalizeReadableMessageText(`before\n${citation}\nafter`, { role: "ASSISTANT" }), "before\nafter");
  assert.equal(normalizeReadableMessageText(citation, { role: "USER" }), citation, "a user-supplied literal must remain visible");
  for (const literal of [
    `\`${citation}\``,
    `> ${citation.split("\n").join("\n> ")}`,
    `\`\`\`xml\n${citation}\n\`\`\``,
  ]) assert.equal(omitInternalMemoryCitations(literal), literal);
  for (const ambiguous of [
    `${citation.slice(0, -"</oai-mem-citation>".length)}`,
    `<oai-mem-citation>\n<unknown/>\n</oai-mem-citation>`,
    citation.replace("<oai-mem-citation>", "<oai-mem-citation data-synthetic=\"1\">"),
    citation.replace("<citation_entries>", "<!-- literal comment -->\n<citation_entries>"),
    `prefix ${citation}`,
  ]) assert.equal(omitInternalMemoryCitations(ambiguous), ambiguous);
});

test("Readable typography changes natural prose only and retains technical text", () => {
  const source = [
    "Natural — prose and another — phrase.",
    "Inline `literal — code` remains — prose.",
    "A [natural — label](https://example.invalid/a—b/) remains linked.",
    "- List — prose",
    "— Unicode list marker — natural item",
    "https://example.invalid/a—b C:\\Temp\\a—b.txt id—0123456789abcdef",
    "const option = '—value';",
    "{\"value\":\"—\"}",
    "```text",
    "fenced — code",
    "```",
  ].join("\n");
  const rendered = normalizeReadableMessageText(source, { role: "USER" });
  assert.ok(rendered.includes("Natural – prose and another – phrase."));
  assert.ok(rendered.includes("Inline `literal — code` remains – prose."));
  assert.ok(rendered.includes("[natural – label](https://example.invalid/a—b/)"));
  assert.ok(rendered.includes("- List – prose"));
  assert.ok(rendered.includes("— Unicode list marker – natural item"));
  for (const literal of ["https://example.invalid/a—b", "C:\\Temp\\a—b.txt", "id—0123456789abcdef", "const option = '—value';", "{\"value\":\"—\"}", "fenced — code"]) {
    assert.ok(rendered.includes(literal), literal);
  }
  assert.equal(normalizeReadableMessageText(source, { role: "RUNTIME_CONTEXT" }), source);
});

test("Readable normalization removes incidental prose indentation and fences only structural trees", () => {
  const tree = ["root", "├── folder", "│   └── file", "└── other"].join("\n");
  const rendered = normalizeReadableMessageText(`\tNormal prose starts here.\n\n${tree}\n\nA single └ glyph remains prose.`, { role: "ASSISTANT" });
  assert.ok(rendered.startsWith("Normal prose starts here."));
  assert.ok(rendered.includes("```text\n├── folder\n│   └── file\n└── other\n```"));
  assert.ok(rendered.includes("A single └ glyph remains prose."));
  assert.equal(normalizeReadableMessageText("    const value = 1;", { role: "ASSISTANT" }), "    const value = 1;");
});

test("document model separates Unicode bullets, tracks announcements, nesting, and hard lines", () => {
  const message = createDocumentMessage({
    sessionId: "readable-structure",
    recordOrdinal: 1,
    role: DOCUMENT_ROLE.USER,
    text: [
      "# Heading",
      "Following heading",
      "",
      "– first",
      "– second",
      "",
      "Normal after list",
      "",
      "Introduction:",
      "- announced",
      "  * nested",
      "",
      "Colon inside a sentence: does not announce",
      "- standalone",
      "",
      "Inline code `value:`",
      "- not announced by code",
      "",
      "> quoted introduction:",
      "- not announced by quote",
      "",
      "> quote",
      "",
      "```text",
      "code",
      "```",
      "After code line one",
      "After code line two",
      "",
      "1. ordered",
      "2. next",
      "",
      "1. restarted",
    ].join("\n"),
  });
  const lists = message.blocks.filter((block) => block.kind === DOCUMENT_BLOCK_KIND.LIST);
  assert.deepEqual(lists[0].items.map((item) => [item.marker, item.level]), [["–", 0], ["–", 0]]);
  assert.equal(lists[0].announced, false);
  assert.equal(lists[1].announced, true);
  assert.deepEqual(lists[1].items.map((item) => [item.marker, item.level]), [["-", 0], ["*", 1]]);
  assert.equal(lists[2].announced, false, "a colon inside a sentence must not announce a list");
  assert.equal(lists[3].announced, false, "a colon inside inline code must not announce a list");
  assert.equal(lists[4].announced, false, "a quoted colon must not announce a list");
  assert.equal(lists.at(-2).start, 1);
  assert.equal(lists.at(-1).start, 1);
  const afterCode = message.blocks.find((block) => block.kind === DOCUMENT_BLOCK_KIND.PARAGRAPH
    && block.inlines.some((inline) => inline.kind === "text" && inline.text.startsWith("After code")));
  assert.equal(afterCode.inlines[0].text, "After code line one\nAfter code line two");
});

test("document titles hide the link targets that the message text hides", () => {
  const shorten = (text) => {
    const compact = text.replace(/\s+/gu, " ").trim();
    return compact.length > 96 ? `${compact.slice(0, 95).trimEnd()}…` : compact;
  };
  const filler = "word ".repeat(MAX_TITLE_SOURCE_LENGTH);
  const cases = [
    ...DOCUMENT_TITLE_CASES,
    { name: "label across lines", prompt: "See [my\nnotes](C:\\Private Docs\\a.md)", title: "See my notes" },
    { name: "CRLF before links", prompt: "First\r\n\r\n# Heading\r\n1. [a](/srv/Private Docs/a.md)\r\n2. [b](/srv/Private Docs/b.md) end", title: "First # Heading 1. a 2. b end" },
    { name: "backticks in separate paragraphs", prompt: "One ` tick\n\n[a](/srv/Private Docs/a.md)\n\nanother ` tick", title: "One ` tick a another ` tick" },
    { name: "same text in code and as a link", prompt: "Use `[a](/x)` and [a](/x)", title: "Use `[a](/x)` and a" },
    { name: "blank label", prompt: "[ ](C:\\Private Docs\\a.md)", title: "[local file not included]" },
    { name: "web links only", prompt: "Read [a](https://example.invalid/a) and [b](https://example.invalid/b)", title: "Read [a](https://example.invalid/a) and [b](https://example.invalid/b)" },
    { name: "target across the search limit", prompt: `Check [notes](C:/${"Private Docs/".repeat(MAX_TITLE_SOURCE_LENGTH)}a.md) and more`, title: "Check notes and more" },
    { name: "local target after an open web address at the search limit", prompt: `[a](https://example.invalid/[b](C:/${"Private Docs/".repeat(MAX_TITLE_SOURCE_LENGTH)}a.md)`, title: "[a](https://example.invalid/b" },
    { name: "local link after a long message part", prompt: `[a](/srv/Private Docs/a.md) ${filler}`, title: shorten(`a ${filler}`) },
    { name: "local link after more white space than is searched", prompt: `${" ".repeat(MAX_TITLE_SOURCE_LENGTH + 1)}[a](/srv/Private Docs/a.md)`, title: "a" },
    { name: "label across lines and the search limit", prompt: `${"x".repeat(100)} ${filler}[my\nnotes](/srv/Private Docs/a.md)`, title: `${"x".repeat(95)}…` },
    ...[-1, 0, 1].map((offset) => {
      const start = String.raw`Check [notes](/srv/Private Docs/plan\(draft.docx) today. `;
      return { name: `line that ends ${offset} units after the search limit`, prompt: start + "x".repeat(MAX_TITLE_SOURCE_LENGTH + offset - start.length), title: `Check notes today. ${"x".repeat(76)}…` };
    }),
  ];
  for (const { name, prompt, title } of unicodeTitleCases(96)) assert.equal(deriveDocumentTitle(prompt, (text) => shortenTitle(text, 96)), title, name);
  for (const { name, prompt, title } of cases) {
    const actual = deriveDocumentTitle(prompt, shorten);
    assert.equal(actual, title, name);
    for (const marker of LOCAL_TARGET_MARKERS) assert.ok(!actual.includes(marker), name);
  }
});

function tableMessage(text, options = {}) {
  return createDocumentMessage({ sessionId: "tables", recordOrdinal: 1, role: DOCUMENT_ROLE.ASSISTANT, text: Array.isArray(text) ? text.join("\n") : text, ...options });
}
const cellText = cell => cell.inlines.map(inlineDisplayText).join("");
const tableText = table => table.rows.map(row => row.map(cellText));

test("Markdown tables become table blocks with alignment and complete rows", () => {
  const { blocks } = tableMessage([
    "Before", "| Name | Count | Note |", "|:---|---:|:-:|", "| a | 1 | x |", "| short |", "| b | 2 | y | extra |", "c | 3 | z", "After",
  ]);
  assert.deepEqual(blocks.map(block => block.kind), [DOCUMENT_BLOCK_KIND.PARAGRAPH, DOCUMENT_BLOCK_KIND.TABLE, DOCUMENT_BLOCK_KIND.PARAGRAPH]);
  const table = blocks[1];
  assert.deepEqual(table.alignments, ["left", "right", "center"]);
  assert.deepEqual(tableText(table), [
    ["Name", "Count", "Note"], ["a", "1", "x"], ["short", "", ""], ["b", "2", "y | extra"], ["c", "3", "z"],
  ], "missing cells stay empty and surplus text stays visible");
  assert.ok(Object.isFrozen(table) && Object.isFrozen(table.rows) && table.rows.every(Object.isFrozen));
  assert.deepEqual(table.rows[1][0].inlines[0].origin, { sessionId: "tables", recordOrdinal: 1, blockOrdinal: 2, inlineOrdinal: 1 });
});

test("text that is no complete table stays unchanged text", () => {
  const wide = count => [Array(count).fill("h"), Array(count).fill("-"), Array(count).fill("c")].map(cells => `|${cells.join("|")}|`);
  for (const lines of [
    ["a | b", "no delimiter"], ["| a | b |", "|---|"], ["| a |", "| x-- |"], ["a", "---"], ["a", "| --- |"], ["| a | b |"], wide(MAX_TABLE_COLUMNS + 1),
  ]) {
    const { blocks } = tableMessage(lines);
    assert.equal(blocks.some(block => block.kind === DOCUMENT_BLOCK_KIND.TABLE), false, lines[0]);
    assert.equal(blocks.map(block => block.inlines.map(inlineDisplayText).join("")).join("\n"), lines.join("\n"));
  }
  assert.equal(tableMessage(wide(MAX_TABLE_COLUMNS)).blocks[0].kind, DOCUMENT_BLOCK_KIND.TABLE);
  const fenced = tableMessage(["```", "| a | b |", "|---|---|", "```"]).blocks;
  assert.deepEqual(fenced.map(block => [block.kind, block.text]), [[DOCUMENT_BLOCK_KIND.CODE, "| a | b |\n|---|---|"]]);
  const followed = tableMessage(["| a | b |", "|---|---|", "| 1 | 2 |", "- item | x", "", "# Heading | y"]).blocks;
  assert.deepEqual(followed.map(block => block.kind), [DOCUMENT_BLOCK_KIND.TABLE, DOCUMENT_BLOCK_KIND.LIST, DOCUMENT_BLOCK_KIND.HEADING]);
});

test("rows without a cell never form a table", () => {
  const kinds = lines => tableMessage(lines).blocks.map(block => block.kind);
  for (const lines of [
    ["|", "|", "| Text |"], ["|", "|"], ["|"], ["|", "|", "|", "|"], ["  |", "|  "], ["|  ", "  |  ", "| Text |"], ["|\t", "|\t"], ["||", "||"], ["| |", "| |", "| Text |"],
    ["|", "|---|", "| Text |"], ["Text", "|", "|", "Text"], ["|", "| Text |"],
  ]) {
    const { blocks } = tableMessage(lines);
    assert.equal(blocks.some(block => block.kind === DOCUMENT_BLOCK_KIND.TABLE), false, JSON.stringify(lines));
    assert.equal(blocks.map(block => block.inlines.map(inlineDisplayText).join("")).join("\n"), lines.join("\n"));
  }
  for (const lines of [["| A |", "|---|", "| Text |"], ["|A|", "|-|", "|Text|"], ["A |", "--- |", "Text |"], ["  | A |  ", " | :-: | ", "| Text"]]) {
    assert.deepEqual(kinds(lines), [DOCUMENT_BLOCK_KIND.TABLE], lines[0]);
    assert.deepEqual(tableText(tableMessage(lines).blocks[0]), [["A"], ["Text"]]);
  }
  for (const bar of ["|", "  | ", "|\t"]) {
    const { blocks: [table, ...rest] } = tableMessage(["| A | B |", "|---|---|", "| apple | banana |", bar, "Text after | it"]);
    assert.deepEqual(tableText(table), [["A", "B"], ["apple", "banana"]]);
    assert.equal(rest.map(block => block.inlines.map(inlineDisplayText).join("")).join("\n"), `${bar}\nText after | it`, "a single bar ends the table and stays visible");
    assert.equal(tableMessage(["| A |", "|---|", bar]).blocks.at(-1).inlines.map(inlineDisplayText).join(""), bar);
  }
  assert.deepEqual(tableText(tableMessage(["| A | B |", "|---|---|", "| | |", "||", "| x |"]).blocks[0]), [["A", "B"], ["", ""], ["", ""], ["x", ""]], "a row of empty cells is a row");
  assert.deepEqual(kinds(["|", "|", "", "| A |", "|---|", "| Text |"]), [DOCUMENT_BLOCK_KIND.PARAGRAPH, DOCUMENT_BLOCK_KIND.TABLE]);
});

test("table cells keep escaped bars, code, links and line breaks, and show bold and italic", () => {
  const { blocks: [table] } = tableMessage([
    "| A | B |", "|---|---|",
    "| x \\| y | `p \\| q` |",
    "| one<br>two<br/>three | <broken> \\*plain\\* |",
    "| **bold** and *soft* ***both*** | 2 * 3 * 4 ** open |",
    "| [a|b](https://example.invalid/?x=1|2) | [secret](C:\\\\Private\\\\file.txt) **[docs](https://example.invalid/d)** |",
  ]);
  const rows = tableText(table);
  assert.deepEqual(rows[1], ["x | y", "`p | q`"]);
  assert.deepEqual(rows[2], ["one\ntwo\nthree", "<broken> \\*plain\\*"]);
  assert.deepEqual(rows[3], ["bold and soft both", "2 * 3 * 4 ** open"], "asterisks without a partner stay visible");
  const styles = table.rows[3][0].inlines.map(({ text, bold = false, italic = false }) => [text, bold, italic]);
  assert.deepEqual(styles, [["bold", true, false], [" and ", false, false], ["soft", false, true], [" ", false, false], ["both", true, true]]);
  const [linkCell, mixedCell] = table.rows[4];
  assert.equal(linkCell.inlines[0].label, "a|b");
  assert.equal(linkCell.inlines[0].kind, "link", "a bar inside a link does not split the cell");
  assert.match(cellText(mixedCell), /^secret \[local file not included\] docs \(https:\/\/example\.invalid\/d\)$/);
  assert.equal(JSON.stringify(table).includes("Private"), false, "blocked link targets never reach the document");
  assert.equal(mixedCell.inlines.at(-1).bold, true);
});

test("column shares follow the content, stay positive and add up to the page width", () => {
  const shares = lines => tableColumnShares(tableMessage(lines).blocks[0]);
  const total = values => values.reduce((sum, value) => sum + value, 0);
  const uneven = shares(["| Nr | Text |", "|---|---|", `| 1 | ${"long text ".repeat(60)}|`]);
  assert.ok(uneven[0] < 0.1 && uneven[1] > 0.9);
  const crowded = shares([`|${"h|".repeat(12)}`, `|${"-|".repeat(12)}`, `|${`${"w".repeat(300)}|`.repeat(12)}`]);
  assert.ok(crowded.every(share => Math.abs(share - 1 / 12) < 1e-9));
  for (const values of [uneven, crowded, shares(["|||", "|---|---|"].map((line, index) => index ? line : "| | |"))]) {
    assert.ok(values.every(value => value > 0));
    assert.ok(Math.abs(total(values) - 1) < 1e-9);
  }
});

test("many backtick runs of different lengths are parsed in linear time", () => {
  const runs = Array.from({ length: 2896 }, (_, index) => `${"`".repeat(index + 1)}a`).join("");
  const link = "[docs](https://example.invalid/)";
  const linkInline = ["link", "docs", "https://example.invalid/"];
  const summary = (inlines) => inlines.map((inline) => inline.kind === "link" ? ["link", inline.label, inline.target] : ["text", inline.text]);
  const started = Date.now();
  const [paragraph] = parseDocumentBlocks(`${link} ${runs} ${link}`);
  assert.deepEqual(summary(paragraph.inlines), [linkInline, ["text", ` ${runs} `], linkInline]);
  const { blocks: [table] } = tableMessage(["| a | b |", "|---|---|", `| 1 | ${runs} |`]);
  assert.equal(tableText(table)[1][1], runs);
  assert.ok(Date.now() - started < 5000);

  // Each code span ends at the next run of the same length. An escaped backtick does not count.
  for (const code of ["`", "``"]) {
    const other = code === "`" ? "``" : "`";
    const span = `${code} ${link} ${other} ${link} ${code} `;
    assert.deepEqual(summary(parseDocumentBlocks(span + link)[0].inlines), [["text", span], linkInline]);
    assert.deepEqual(summary(parseDocumentBlocks(`\\\`${span}${link}`)[0].inlines), [["text", `\\\`${span}`], linkInline]);
    assert.deepEqual(summary(parseDocumentBlocks(`${code} ${link} ${other}`)[0].inlines), [["text", `${code} `], linkInline, ["text", ` ${other}`]]);
  }
});

test("titles hide the same link targets as the message at any distance from the search limit", () => {
  const target = String.raw`[my notes](/srv/Private Docs/plan\(draft.docx) end`;
  for (const lineBreak of ["\n", "\r\n"]) {
    for (let before = MAX_TITLE_SOURCE_LENGTH - target.length - 4; before < MAX_TITLE_SOURCE_LENGTH + 4; before += 1) {
      const prompt = `${"a ".repeat(before / 2)}${lineBreak}${target}${lineBreak}${lineBreak}${target}`;
      const shown = deriveDocumentTitle(prompt, (text) => text.slice(-60));
      for (const marker of LOCAL_TARGET_MARKERS) assert.ok(!shown.includes(marker), `${before}: ${shown}`);
    }
  }
});

test("many escaped parentheses in link targets are parsed in linear time", () => {
  const started = Date.now();
  for (const part of ["[a](\\(", "[a](/x\\(", "[a](https://example.invalid/\\(", "[a](/x\\(y) ", "\\\\[a](/x\\\\\\("]) {
    const text = part.repeat(100000);
    for (const end of ["", ")".repeat(100000)]) assert.ok(parseDocumentBlocks(text + end).length);
  }
  assert.ok(Date.now() - started < 10000);
});

test("many Windows paths with an escaped closing parenthesis are parsed in linear time", () => {
  const started = Date.now();
  for (const part of ["[a](C:\\x\\)y ", "([a](C:\\x\\)y.md) ", "([a](\\\\x\\)y z"]) {
    const text = part.repeat(50000);
    for (const end of ["", ")".repeat(100000)]) assert.ok(parseDocumentBlocks(text + end).length);
  }
  assert.ok(Date.now() - started < 10000);
});

test("large or hostile tables are parsed in linear time without losing text", () => {
  const started = Date.now();
  const rows = tableMessage(["| a | b |", "|---|---|", ...Array(20000).fill("| 1 | 2 |")]).blocks[0].rows;
  assert.equal(rows.length, 20001);
  for (const cell of ["*a **b ".repeat(20000), "*a **b ".repeat(32000), "*a **b ".repeat(200000), "`".repeat(60000), "[".repeat(60000), "<br".repeat(30000), "\\".repeat(60000)]) {
    const { blocks: [table] } = tableMessage(["| a | b |", "|---|---|", `| 1 | ${cell}`]);
    assert.equal(tableText(table)[1][1], cell.trimEnd());
  }
  const [, [, styled]] = tableMessage(["| a | b |", "|---|---|", `| 1 | ${"**b** *i* ".repeat(100000)}|`]).blocks[0].rows;
  assert.equal(styled.inlines.length, 399999);
  assert.equal(cellText(styled), "b i ".repeat(100000).trimEnd());
  assert.ok(Date.now() - started < 15000);
});
