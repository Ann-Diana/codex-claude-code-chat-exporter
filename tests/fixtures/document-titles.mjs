// Synthetic first messages for titles of Word and PDF documents. Every local
// path contains "SecretShare" or "Private Docs", which appear nowhere else.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import JSZip from "jszip";
import xmlJs from "xml-js";

export const LOCAL_TARGET_MARKERS = ["SecretShare", "Private Docs", "Private%20Docs"];

const LONG_FOLDER = "Private Docs/".repeat(40);

// `title` is what Word and PDF show; all other output keeps the recorded text.
export const DOCUMENT_TITLE_CASES = [
  { name: "Windows path with spaces and a label-like file name", prompt: "Please check [notes](C:\\Private Docs\\Plan [final](1).docx)", title: "Please check notes" },
  { name: "POSIX path", prompt: "Please check [notes](/srv/Private Docs/plan.md) today", title: "Please check notes today" },
  { name: "UNC path", prompt: "Please check [notes](\\\\files\\SecretShare\\plan.docx)", title: "Please check notes" },
  { name: "file: address", prompt: "Please check [notes](file:///C:/Private%20Docs/plan.docx)", title: "Please check notes" },
  { name: "relative path", prompt: "Please check [notes](Private Docs/plan.docx)", title: "Please check notes" },
  { name: "several local links", prompt: "Compare [a](C:\\Private Docs\\a.md), [b](/srv/Private Docs/b.md) and [c](\\\\files\\SecretShare\\c.md)", title: "Compare a, b and c" },
  { name: "local link and web link", prompt: "Compare [a](C:\\Private Docs\\a.md) with [b](https://example.invalid/b)", title: "Compare a with [b](https://example.invalid/b)" },
  { name: "target far beyond the title limit", prompt: `Please check [notes](C:/${LONG_FOLDER}plan.docx) before Friday`, title: "Please check notes before Friday" },
  { name: "message that only consists of a link", prompt: "[notes](C:\\Private Docs\\plan.docx)", title: "notes" },
  { name: "link in a list item", prompt: "- [first](/srv/Private Docs/one.md)", title: "- first" },
  { name: "message without a link", prompt: "Compare C:\\Projects\\a.md with [draft] (see below)", title: "Compare C:\\Projects\\a.md with [draft] (see below)" },
];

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
  return {
    heading: xmlText(heading, "w:t"),
    property: xmlText(coreXml, "dc:title"),
    pdf: pdfTitle(await fs.readFile(path.join(outputDirectory, row.pdf_file))),
    documentText: xmlText(documentXml, "w:t"),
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
