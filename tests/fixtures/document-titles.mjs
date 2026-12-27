// Synthetic first messages for titles of Word and PDF documents. Every local
// path contains "SecretShare" or "Private Docs", which appear nowhere else.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import JSZip from "jszip";
import xmlJs from "xml-js";

import { MAX_TITLE_SOURCE_LENGTH } from "../../lib/document-model.mjs";

export const LOCAL_TARGET_MARKERS = ["SecretShare", "Private Docs", "Private%20Docs"];

const LONG_FOLDER = "Private Docs/".repeat(40);

// `title` is what Word and PDF show; all other output keeps the recorded text.
// `body` is the message text in Word, where it matters that no text is lost.
// `web` is a web link that has to stay clickable in Word and PDF.
export const DOCUMENT_TITLE_CASES = [
  { name: "Windows path with spaces and a label-like file name", prompt: "Please check [notes](C:\\Private Docs\\Plan [final](1).docx)", title: "Please check notes" },
  { name: "POSIX path", prompt: "Please check [notes](/srv/Private Docs/plan.md) today", title: "Please check notes today" },
  { name: "UNC path", prompt: "Please check [notes](\\\\files\\SecretShare\\plan.docx)", title: "Please check notes" },
  { name: "file: address", prompt: "Please check [notes](file:///C:/Private%20Docs/plan.docx)", title: "Please check notes" },
  { name: "relative path", prompt: "Please check [notes](Private Docs/plan.docx)", title: "Please check notes" },
  { name: "escaped parenthesis in a path", prompt: "Please check [notes](/srv/Private Docs/plan\\(draft.docx) today", title: "Please check notes today" },
  { name: "escaped closing parenthesis in a path", prompt: "Please check [notes](/srv/plan\\)/Private Docs/draft.docx) today", title: "Please check notes today" },
  { name: "text directly after a folder with a trailing separator", prompt: "(see [archive](C:\\Private Docs\\)-content before the move) today", title: "(see archive-content before the move) today", body: "(see archive [local file not included]-content before the move) today" },
  { name: "file name and smiley after a folder with a trailing separator", prompt: "(see [folder](C:\\Private Docs\\) and README.md) Thanks :)", title: "(see folder and README.md) Thanks :)", body: "(see folder [local file not included] and README.md) Thanks :)" },
  { name: "list markers around a folder with a trailing separator", prompt: "(first a) test and b) [folder](C:\\Private Docs\\) copy) today", title: "(first a) test and b) folder copy) today", body: "(first a) test and b) folder [local file not included] copy) today" },
  { name: "file pattern after a folder with a trailing separator", prompt: "Only delete the logs ([logs](C:\\Private Docs\\)\\*.log, no subfolders).", title: "Only delete the logs (logs\\*.log, no subfolders).", body: "Only delete the logs (logs [local file not included]\\*.log, no subfolders)." },
  { name: "network path after a folder with a trailing separator", prompt: "(copy [local](C:\\Private Docs\\)→\\\\server\\backup) then check", title: "(copy local→\\\\server\\backup) then check", body: "(copy local [local file not included]→\\\\server\\backup) then check" },
  { name: "web link directly after a folder with a trailing separator", prompt: "Sources ([local](C:\\Private Docs\\)/[src\\app.js](https://example.invalid/app.js))", title: "Sources (local/[src\\app.js](https://example.invalid/app.js))", body: "Sources (local [local file not included]/src\\app.js", web: "https://example.invalid/app.js" },
  { name: "folder with a leading slash before the drive letter", prompt: "(back up [logs](/C:/Private Docs\\) before you delete them) and go on", title: "(back up logs before you delete them) and go on", body: "(back up logs [local file not included] before you delete them) and go on" },
  { name: "web link after an escaped closing parenthesis in a path", prompt: "(see [notes](/srv/Private Docs\\)/[b](https:/example.invalid/b)) today", title: "(see notes/[b](https:/example.invalid/b)) today", body: "(see notes [local file not included]/b", web: "https://example.invalid/b" },
  { name: "open parenthesis after a folder separator", prompt: "Please check [notes](C:\\Private Docs\\(draft.docx) today", title: "Please check notes today" },
  { name: "several local links", prompt: "Compare [a](C:\\Private Docs\\a.md), [b](/srv/Private Docs/b.md) and [c](\\\\files\\SecretShare\\c.md)", title: "Compare a, b and c" },
  { name: "local link and web link", prompt: "Compare [a](C:\\Private Docs\\a.md) with [b](https://example.invalid/b)", title: "Compare a with [b](https://example.invalid/b)" },
  { name: "target far beyond the title limit", prompt: `Please check [notes](C:/${LONG_FOLDER}plan.docx) before Friday`, title: "Please check notes before Friday" },
  { name: "message that only consists of a link", prompt: "[notes](C:\\Private Docs\\plan.docx)", title: "notes" },
  { name: "link in a list item", prompt: "- [first](/srv/Private Docs/one.md)", title: "- first" },
  { name: "message without a link", prompt: "Compare C:\\Projects\\a.md with [draft] (see below)", title: "Compare C:\\Projects\\a.md with [draft] (see below)" },
];

// Characters around the places where a title of `limit` UTF-16 units is cut and
// where the searched part of a message reaches its limit. `recorded` is the title that all
// other output keeps, if it is not the start of the message.
export function unicodeTitleCases(limit) {
  const link = "[a](/test) ";
  const cases = [];
  for (const [name, character] of [["emoji", "\u{1F600}"], ["musical symbol", "\u{1D11E}"]]) {
    const count = limit - 4;
    const searched = (length) => `[a](/${"Private Docs/".repeat(1300)}`.slice(0, length - 2) + ") ";
    cases.push(
      { name: `${name} across the title limit`, prompt: `${link}${"A".repeat(count)}${character} end`, title: `a ${"A".repeat(count)}…` },
      { name: `${name} one unit before the title limit`, prompt: `${link}${"A".repeat(count - 1)}${character} end`, title: `a ${"A".repeat(count - 1)}${character}…` },
      { name: `${name} one unit after the title limit`, prompt: `${link}${"A".repeat(count + 1)}${character} end`, title: `a ${"A".repeat(count + 1)}…` },
      { name: `${name} that ends at the title limit`, prompt: `${link}${"A".repeat(count)}${character}`, title: `a ${"A".repeat(count)}${character}` },
      { name: `${name} across the title limit without a link`, prompt: `${"A".repeat(limit - 2)}${character} end`, title: `${"A".repeat(limit - 2)}…`, recorded: `${"A".repeat(limit - 2)}…` },
      { name: `${name} across the search limit`, prompt: `${searched(MAX_TITLE_SOURCE_LENGTH - 1)}${character} end`, title: `a ${character} end` },
      { name: `${name} one unit before the search limit`, prompt: `${searched(MAX_TITLE_SOURCE_LENGTH - 2)}${character} end`, title: `a ${character} end` },
      { name: `${name} one unit after the search limit`, prompt: `${searched(MAX_TITLE_SOURCE_LENGTH)}${character} end`, title: `a ${character} end` },
    );
  }
  for (const character of ["A", "ä"]) {
    cases.push({ name: `only ${character}`, prompt: `${link}${character.repeat(limit)} end`, title: `a ${character.repeat(limit - 3)}…` });
  }
  return cases;
}

const REQUEST = "Check [notes](/srv/Private Docs/Plan.docx) today";
const CUT_REQUEST = "Check [notes](/srv/Private Docs/Pl";
const WEB_LINK = "[API](https://example.invalid/)";
const LONG_LABEL_LINE = `[[${"my ".repeat(MAX_TITLE_SOURCE_LENGTH / 2)}]`;

// Titles in the Codex session index next to the first message. `chosen` marks a
// title that the user gave, so it stays as it is.
export const INDEX_TITLE_CASES = [
  { name: "label line before the request", prompt: `[Plan]\n${REQUEST}`, indexed: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "several technical and blank lines", prompt: `\n[Plan]\n\n[Phase 2]\n  \n<step>\n${REQUEST}`, indexed: `${CUT_REQUEST}...`, title: "Check notes today" },
  { name: "CRLF line breaks", prompt: `[Plan]\r\n\r\n${REQUEST}\r\nThanks`, indexed: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "tag line before the request", prompt: `<task kind="review">\n${REQUEST}`, indexed: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "request marker and label line", prompt: `# Files mentioned by the user:\n\n## My request for Codex:\n[Plan]\n${REQUEST}`, indexed: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "target cut without a mark", prompt: `[Plan]\n${REQUEST}`, indexed: CUT_REQUEST, title: "Check notes today" },
  { name: "cut right after the opening parenthesis", prompt: `[Plan]\n${REQUEST}`, indexed: "Check [notes](…", title: "Check notes today" },
  { name: "index title with the label line", prompt: `[Plan]\n${REQUEST}`, indexed: `[Plan]\n${CUT_REQUEST}…`, recorded: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "index title with all lines in one", prompt: `[Plan]\n${REQUEST}`, indexed: `[Plan] ${CUT_REQUEST}…`, title: "[Plan] Check notes today" },
  { name: "index title with the request marker in one line", prompt: `# Files\n\n## My request for Codex:\n${REQUEST}`, indexed: `# Files ## My request for Codex: ${CUT_REQUEST}…`, title: "# Files ## My request for Codex: Check notes today" },
  { name: "index title from a skipped line", prompt: "[Plan]\n[notes](/srv/Private Docs/a.md) today [urgent]\nThanks", indexed: "[notes](/srv/Private Docs/a…", title: "notes today [urgent]" },
  { name: "index title from before the request marker", prompt: `[Plan]\n${REQUEST}\n\n## My request for Codex:\nThanks`, indexed: `${CUT_REQUEST}…`, title: "Check notes today" },
  { name: "cut mark across the title limit", prompt: `Check [notes](/srv/Private Docs/${"part ".repeat(17)}one.docx) today`, indexed: `Check [notes](/srv/Private Docs/${"part ".repeat(17)}o...`, recorded: `Check [notes](/srv/Private Docs/${"part ".repeat(17)}o.…`, title: "Check notes today" },
  { name: "complete index title", prompt: `[Plan]\n${REQUEST}`, indexed: REQUEST, title: "Check notes today" },
  { name: "no index title", prompt: `[Plan]\n${REQUEST}`, recorded: REQUEST, title: "Check notes today" },
  { name: "chosen title with a label line", prompt: `[Plan]\n${REQUEST}`, indexed: "Read [notes](/srv/Private Docs/Pl…", title: "Read [notes](/srv/Private Docs/Pl…", chosen: true },
  { name: "label that looks like a technical line", prompt: "[[Plan]](/srv/Private Docs/a.md)\nMore", recorded: "[[Plan]](/srv/Private Docs/a.md)", title: "[Plan]" },
  { name: "label that starts on a technical line", prompt: "[[my]\nnotes](/srv/Private Docs/a.md) today", recorded: "notes](/srv/Private Docs/a.md) today", title: "notes today" },
  { name: "label that starts on a long technical line", prompt: `${LONG_LABEL_LINE}\nnotes](/srv/Private Docs/a.md) today`, recorded: "notes](/srv/Private Docs/a.md) today", title: "notes today" },
  { name: "cut index title with a label that starts on a long technical line", prompt: `${LONG_LABEL_LINE}\nnotes](/srv/Private Docs/a.md) today`, indexed: "notes](/srv/Private Docs/a…", title: "notes today" },
  { name: "web link", prompt: `See ${WEB_LINK} and then the internal plan`, indexed: `See ${WEB_LINK}`, title: `See ${WEB_LINK}` },
  { name: "cut after a web link", prompt: `See ${WEB_LINK} and then the internal plan`, indexed: `See ${WEB_LINK} and…`, title: `See ${WEB_LINK} and…` },
  { name: "cut inside a web link", prompt: `See ${WEB_LINK} and then the internal plan`, indexed: "See [API](https://example.inv…", title: "See [API](https://example.inv…" },
  { name: "several web links", prompt: `See ${WEB_LINK}, [b](https://example.invalid/b) and then the internal plan`, indexed: `See ${WEB_LINK}, [b](https://example.invalid/b)...`, title: `See ${WEB_LINK}, [b](https://example.invalid/b)...` },
  { name: "shortened plain text", prompt: "Improve the parser and then the internal plan", indexed: "Improve the parser", title: "Improve the parser" },
  { name: "link in a code span", prompt: "Use `[a](/srv/example/a.md)` and then the internal plan", indexed: "Use `[a](/srv/example/a.md)`", title: "Use `[a](/srv/example/a.md)`" },
  { name: "cut inside a code span", prompt: "Use `[a](/srv/example/a.md) and more` for the internal plan", indexed: "Use `[a](/srv/example/a.md) and…", title: "Use `[a](/srv/example/a.md) and…" },
  { name: "local and web link", prompt: `Compare [a](/srv/Private Docs/a.md) with ${WEB_LINK} and then the internal plan`, indexed: `Compare [a](/srv/Private Docs/a.md) with ${WEB_LINK}`, title: `Compare a with ${WEB_LINK}` },
  { name: "cut after a local and a web link", prompt: `Compare [a](/srv/Private Docs/a.md) with ${WEB_LINK} and then the internal plan`, indexed: `Compare [a](/srv/Private Docs/a.md) with ${WEB_LINK} and…`, title: `Compare a with ${WEB_LINK} and…` },
  { name: "web link before a local link that the title leaves out", prompt: `See ${WEB_LINK} and [notes](/srv/Private Docs/a.md)`, indexed: `See ${WEB_LINK}`, title: `See ${WEB_LINK}` },
  { name: "web link before a cut local link", prompt: `See ${WEB_LINK} and [notes](/srv/Private Docs/a.md) today`, indexed: `See ${WEB_LINK} and [notes](/srv/Priv…`, title: `See ${WEB_LINK} and notes today` },
  { name: "two lines in one index title", prompt: "Please\ncheck [notes](/srv/Private Docs/a.md) today\nThanks", indexed: "Please check [notes](/srv/Private Docs/a.md)", title: "Please check notes" },
  { name: "heading", prompt: "# Check [notes](/srv/Private Docs/a.md) today", indexed: "# Check [notes](/srv/Private Docs/a.md)", title: "# Check notes" },
  { name: "chosen title with a web link", prompt: `See ${WEB_LINK} and then the internal plan`, indexed: `My ${WEB_LINK}`, title: `My ${WEB_LINK}`, chosen: true },
  ...[
    { name: "web address in another case", prompt: "See [API](https://example.invalid/Plan_A) and [notes](/srv/Private Docs/a.md) today", indexed: "See [API](https://example.invalid/Plan_a) and [notes](/srv/Private Docs/a.md)" },
    { name: "web address with another separator", prompt: "See [API](https://example.invalid/Plan_A) and [notes](/srv/Private Docs/a.md) today", indexed: "See [API](https://example.invalid/Plan A) and [notes](/srv/Private Docs/a.md)" },
    { name: "file name in another case", prompt: "Check [notes](/srv/Private Docs/Plan_A.pdf) today", indexed: "Check [notes](/srv/Private Docs/plan_a.pdf)" },
    { name: "file name with another separator", prompt: "Check [notes](/srv/Private Docs/Plan_A.pdf) today", indexed: "Check [notes](/srv/Private Docs/Plan A.pdf)" },
    { name: "complete title with another file name", prompt: "Check [notes](/srv/Private Docs/Plan_A.pdf)", indexed: "Check [notes](/srv/Private Docs/Plan A.pdf)" },
    { name: "text in another case", prompt: REQUEST, indexed: "check [notes](/srv/Private Docs/Plan.docx)" },
  ].map((example) => ({ ...example, title: example.indexed, chosen: true })),
  { name: "web address that differs after the title limit", prompt: `Check [notes](/srv/${"Private Docs/".repeat(9)}a.md) and [API](https://example.invalid/Plan_A)`, indexed: `Check [notes](/srv/${"Private Docs/".repeat(9)}a.md) and [API](https://example.invalid/Plan_a)`, title: `Check [notes](/srv/${"Private Docs/".repeat(9)}`.slice(0, 119).trimEnd() + "…", chosen: true },
  { name: "web address after the title limit", prompt: `Check [notes](/srv/${"Private Docs/".repeat(9)}a.md) and [API](https://example.invalid/Plan_A) today`, indexed: `Check [notes](/srv/${"Private Docs/".repeat(9)}a.md) and [API](https://example.invalid/Plan_A)`, title: "Check notes and [API](https://example.invalid/Plan_A)" },
];

// Rejects half of a surrogate pair and what the renderers show in its place.
export function assertCompleteCharacters(text, message) {
  assert.ok(text.isWellFormed() && !/\uFFFD|invalid XML character/u.test(text), `${message}: ${JSON.stringify(text.slice(-40))}`);
}

export function assertNoLocalTarget(text, message) {
  for (const marker of LOCAL_TARGET_MARKERS) assert.ok(!text.includes(marker), `${message}: ${marker}`);
}

// Reads the titles a reader sees: heading and properties of the DOCX, and the
// document title of the PDF.
export async function readDocumentTitles(outputDirectory, row) {
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(outputDirectory, row.docx_file)));
  const documentXml = await zip.file("word/document.xml").async("string");
  const heading = documentXml.match(/<w:p>(?:(?!<\/w:p>).)*?<w:pStyle w:val="Title"\/>.*?<\/w:p>/su)?.[0];
  const coreXml = await zip.file("docProps/core.xml").async("string");
  const relationships = await zip.file("word/_rels/document.xml.rels").async("string");
  const pdf = await fs.readFile(path.join(outputDirectory, row.pdf_file));
  return {
    heading: xmlText(heading, "w:t"),
    property: xmlText(coreXml, "dc:title"),
    pdf: pdfTitle(pdf),
    documentText: xmlText(documentXml, "w:t"),
    linksTo: (target) => relationships.includes(`Target="${target}"`) && pdf.includes(`/URI (${target})`),
  };
}

function xmlText(xml, name) {
  let text = "";
  const visit = (node, inside) => {
    if (inside && node.type === "text") text += node.text;
    for (const child of node.elements || []) visit(child, inside || node.name === name);
  };
  visit(xmlJs.xml2js(xml.startsWith("<?xml") ? xml : `<root xmlns:w="w">${xml}</root>`, { captureSpacesBetweenElements: true }), false);
  return text;
}

function pdfTitle(bytes) {
  const source = bytes.toString("latin1");
  const id = source.match(/\/Title (\d+) 0 R/u)[1];
  const literal = source.match(new RegExp(`\\n${id} 0 obj\\s*\\(((?:\\\\.|[^\\\\)])*)\\)\\s*endobj`, "su"))[1];
  const value = Buffer.from(literal.replace(/\\(.)/gsu, (_, character) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" })[character] ?? character), "latin1");
  return value[0] === 0xfe && value[1] === 0xff ? Buffer.from(value.subarray(2)).swap16().toString("utf16le") : value.toString("latin1");
}
