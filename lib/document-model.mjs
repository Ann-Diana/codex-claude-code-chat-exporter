import { PRODUCT_NAME } from "./product-name.mjs";
import path from "node:path";
import { formatModelHistory, normalizeModelHistory } from "./model-history.mjs";
import { throwIfAborted } from "./export-abort.mjs";

export const DOCUMENT_ROLE = Object.freeze({
  USER: "USER",
  ASSISTANT: "ASSISTANT",
  SUBAGENT: "SUBAGENT",
  RUNTIME_CONTEXT: "RUNTIME_CONTEXT",
  UNCLASSIFIED: "UNCLASSIFIED",
  TOOL: "TOOL",
});

export const DOCUMENT_BLOCK_KIND = Object.freeze({
  PARAGRAPH: "paragraph",
  HEADING: "heading",
  LIST: "list",
  CODE: "code",
  TABLE: "table",
});

// More columns than this would be too narrow to read on a page. Such a table
// stays plain text, never dropped.
export const MAX_TABLE_COLUMNS = 12;

export const MAX_DOCUMENT_LINK_TARGET_LENGTH = 2048;

// How much of a message is read from the start of a title on. The paragraph at
// this point is always read to its end.
export const MAX_TITLE_SOURCE_LENGTH = 16 * 1024;

const DOCUMENT_ROLES = new Set(Object.values(DOCUMENT_ROLE));

export function createSessionDocumentHeader(meta = {}) {
  throwIfAborted(meta.abortSignal, "document model construction");
  const sessionId = requiredText(meta.id || meta.sessionId, "session ID");
  const models = normalizeModelHistory(meta.models || (meta.model ? [meta.model] : []));
  const modelSummary = formatModelHistory(models);
  return Object.freeze({
    kind: "session-document",
    readingNotice: meta.readingNotice || "",
    origin: Object.freeze({ sessionId }),
    title: String(meta.documentTitle || meta.displayTitle || meta.title || PRODUCT_NAME),
    metadata: Object.freeze({
      project: String(meta.cwd || ""),
      storage: String(meta.storage || "active"),
      sessionId,
      recordedSessionId: String(meta.recordedSessionId || ""),
      startedAt: String(meta.timestamp || ""),
      updatedAt: String(meta.latestTimestamp || meta.updatedAt || meta.timestamp || ""),
      models,
      modelLabel: modelSummary.label,
      model: modelSummary.value,
      rawReference: String(meta.rawReference || ""),
    }),
  });
}

export function createDocumentMessage(options = {}) {
  throwIfAborted(options.abortSignal, "document model construction");
  const sessionId = requiredText(options.sessionId, "session ID");
  const recordOrdinal = positiveInteger(options.recordOrdinal, "record ordinal");
  if (!DOCUMENT_ROLES.has(options.role)) throw new TypeError(`Unsupported document role: ${String(options.role)}`);
  const origin = Object.freeze({ sessionId, recordOrdinal });
  const blocks = parseDocumentBlocks(String(options.text || ""), origin, options.abortSignal);
  const attachments = Object.freeze((options.attachments || []).map((attachment, index) => createAttachmentReference(attachment, origin, index + 1)));
  return Object.freeze({
    kind: "message",
    origin,
    role: options.role,
    label: String(options.label || options.role),
    timestamp: String(options.timestamp || ""),
    blocks,
    attachments,
  });
}

// Cuts a text at `maxLength` UTF-16 units, or one unit earlier if the cut would
// split a surrogate pair.
export function truncateText(text, maxLength) {
  return text.slice(0, text.codePointAt(maxLength - 1) > 0xffff ? maxLength - 1 : maxLength);
}

export function shortenTitle(text, maxLength) {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length <= maxLength ? compact : `${truncateText(compact, maxLength - 1).trimEnd()}…`;
}

// Derives the title of a document from a message, or from the part of it that
// `range` names. The title hides the same link targets as the message text and
// shows the link label instead. Targets are hidden before `shorten` cuts the
// text, so no part of one can remain.
export function deriveDocumentTitle(text, shorten, range = { start: 0, end: text.length }) {
  const title = shorten(text.slice(range.start, range.end));
  return title.includes("](") ? shorten(readTitleText(text, range).text) || "…" : title;
}

// Reads a part of a message and replaces each link whose target the documents
// do not show with its label. The text around the part decides what is a link,
// so it is parsed too: all of the text before the part, and the text after it up to
// a blank line. No link spans a blank line, so title and message find the same ones.
// A `range` other than the whole message needs "\n" line breaks.
// `hidesTarget` tells whether a target was hidden, `endsInTarget` whether the
// part ends inside one.
export function readTitleText(text, { start, end }) {
  const contentStart = text.lastIndexOf("\n", text.search(/\S/u)) + 1;
  const partStart = Math.max(start, contentStart);
  const blankLine = /\n\s*\n/gu;
  blankLine.lastIndex = Math.min(end, partStart + MAX_TITLE_SOURCE_LENGTH);
  const source = splitDocumentLines(text.slice(contentStart, blankLine.exec(text)?.index)).join("\n");
  const sourceEnd = Math.min(end - contentStart, source.length);
  const result = { text: "", hidesTarget: false, endsInTarget: false };
  let cursor = partStart - contentStart;
  for (const { link, start: linkStart, reason } of findBlockedLinks(source)) {
    const labelEnd = linkStart + 1 + link.label.length;
    const linkEnd = linkStart + link.end - link.start;
    if (linkEnd <= cursor) continue;
    if (labelEnd + 2 > sourceEnd) break;
    // A label can span lines, so the part can start inside it.
    result.text += source.slice(cursor, Math.max(cursor, linkStart)) + source.slice(Math.max(cursor, linkStart + 1), labelEnd)
      + (link.label.trim() ? "" : blockedLinkLabel(reason));
    result.hidesTarget = true;
    result.endsInTarget = linkEnd > sourceEnd;
    cursor = linkEnd;
  }
  result.text += source.slice(cursor, sourceEnd);
  return result;
}

// Lists the links with a blocked target and their start index in `source`.
function findBlockedLinks(source) {
  const blocked = [];
  buildDocumentBlocks(source.split("\n"), {}, undefined, (value, start) => {
    for (const link of findInlineLinks(value)) {
      const safety = link.label && link.target ? classifyLinkTarget(link.target) : { allowed: true };
      if (!safety.allowed) blocked.push({ link, start: start + link.start, reason: safety.reason });
    }
  });
  return blocked;
}

export function parseDocumentBlocks(text, origin, abortSignal = undefined) {
  throwIfAborted(abortSignal, "document model construction");
  return buildDocumentBlocks(splitDocumentLines(text), origin, abortSignal);
}

function splitDocumentLines(text) {
  return String(text).split("\n").map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
}

// `onInlineText` receives every text that can hold links, in order, with its
// start index in the lines joined by "\n".
function buildDocumentBlocks(lines, origin, abortSignal, onInlineText = () => {}) {
  const blocks = [];
  let lineStart = 0;
  let nextLineStart = 0;
  let paragraphStart = 0;
  let paragraph = [];
  let list = null;
  let code = null;
  let table = null;

  const pushParagraph = () => {
    if (!paragraph.length) return;
    const value = paragraph.join("\n");
    onInlineText(value, paragraphStart);
    blocks.push(createTextBlock(DOCUMENT_BLOCK_KIND.PARAGRAPH, value, origin, blocks.length + 1, abortSignal));
    paragraph = [];
  };
  const addParagraphLine = (line) => {
    if (!paragraph.length) paragraphStart = lineStart;
    paragraph.push(line);
  };
  const pushList = () => {
    if (!list) return;
    const blockOrdinal = blocks.length + 1;
    for (const item of list.items) onInlineText(item.text, item.textStart);
    blocks.push(Object.freeze({
      kind: DOCUMENT_BLOCK_KIND.LIST,
      origin: blockOrigin(origin, blockOrdinal),
      ordered: list.ordered,
      start: list.items[0]?.start ?? 1,
      announced: list.announced,
      items: Object.freeze(list.items.map((item, index) => Object.freeze({
        origin: inlineOrigin(origin, blockOrdinal, index + 1),
        level: item.level,
        sequence: item.sequence,
        ordered: item.ordered,
        start: item.start,
        marker: item.marker,
        announced: list.announced,
        inlines: parseInlineContent(item.text, origin, blockOrdinal, abortSignal),
      }))),
    }));
    list = null;
  };
  const pushCode = () => {
    if (!code) return;
    const blockOrdinal = blocks.length + 1;
    blocks.push(Object.freeze({
      kind: DOCUMENT_BLOCK_KIND.CODE,
      origin: blockOrigin(origin, blockOrdinal),
      language: code.language,
      text: code.lines.join("\n"),
    }));
    code = null;
  };

  const pushTable = () => {
    if (!table) return;
    const blockOrdinal = blocks.length + 1;
    const cells = (row) => Object.freeze(row.cells.map((cell) => {
      onInlineText(cell.text, row.start + cell.start);
      return Object.freeze({ inlines: parseTableCell(cell.text.trimEnd(), origin, blockOrdinal, abortSignal) });
    }));
    blocks.push(Object.freeze({
      kind: DOCUMENT_BLOCK_KIND.TABLE,
      origin: blockOrigin(origin, blockOrdinal),
      alignments: Object.freeze(table.alignments),
      rows: Object.freeze(table.rows.map(cells)),
    }));
    table = null;
  };

  for (const [lineIndex, line] of lines.entries()) {
    throwIfAborted(abortSignal, "document model construction");
    lineStart = nextLineStart;
    nextLineStart += line.length + 1;
    if (table) {
      if (lineIndex < table.bodyStart) continue;
      const cells = startsOtherBlock(line) ? null : readTableRow(line, table.alignments.length);
      if (cells) {
        table.rows.push({ start: lineStart, cells });
        continue;
      }
      pushTable();
    }
    if (code) {
      if (isClosingFence(line, code.marker, code.length)) pushCode();
      else code.lines.push(line);
      continue;
    }

    const fence = readOpeningFence(line);
    if (fence) {
      pushParagraph();
      pushList();
      code = { marker: fence.marker, length: fence.length, language: fence.info, lines: [] };
      continue;
    }

    const heading = readHeading(line);
    if (heading) {
      pushParagraph();
      pushList();
      const blockOrdinal = blocks.length + 1;
      onInlineText(heading.text, lineStart + line.length - heading.text.length);
      blocks.push(Object.freeze({
        kind: DOCUMENT_BLOCK_KIND.HEADING,
        origin: blockOrigin(origin, blockOrdinal),
        level: heading.level,
        inlines: parseInlineContent(heading.text, origin, blockOrdinal, abortSignal),
      }));
      continue;
    }

    const marker = readListMarker(line);
    if (marker) {
      pushParagraph();
      if (list && marker.indent === list.stack[0].indent && list.ordered !== marker.ordered) pushList();
      if (!list) list = { ordered: marker.ordered, items: [], stack: [], nextSequence: 0, announced: isAnnouncedList(blocks.at(-1)) };
      while (list.stack.length && marker.indent < list.stack.at(-1).indent) list.stack.pop();
      if (list.stack.length && marker.indent === list.stack.at(-1).indent
        && (marker.ordered !== list.stack.at(-1).ordered || marker.marker !== list.stack.at(-1).marker)) list.stack.pop();
      if (!list.stack.length || marker.indent > list.stack.at(-1).indent) {
        list.stack.push({ indent: marker.indent, ordered: marker.ordered, start: marker.start, marker: marker.marker, sequence: list.nextSequence++ });
      }
      const group = list.stack.at(-1);
      // OOXML has nine list levels. Deeper source remains literal, never dropped.
      if (list.stack.length > 9) { pushList(); addParagraphLine(line); continue; }
      list.items.push({ text: marker.text, textStart: lineStart + line.length - marker.text.length, level: list.stack.length - 1, ...group });
      continue;
    }

    if (line.trim() === "") {
      pushParagraph();
      pushList();
      continue;
    }
    pushList();
    const header = readTableHeader(line, lines[lineIndex + 1]);
    if (header) {
      pushParagraph();
      table = { alignments: header.alignments, rows: [{ start: lineStart, cells: header.cells }], bodyStart: lineIndex + 2 };
      continue;
    }
    addParagraphLine(line);
  }
  if (code) pushCode();
  pushTable();
  pushParagraph();
  pushList();
  throwIfAborted(abortSignal, "document model construction");
  return Object.freeze(blocks);
}

function createAttachmentReference(attachment, origin, attachmentOrdinal) {
  return Object.freeze({
    kind: "local-asset",
    origin: Object.freeze({ ...origin, attachmentOrdinal }),
    sha256: String(attachment?.sha256 || ""),
    sourceSha256: String(attachment?.sourceSha256 || ""),
    mediaType: String(attachment?.mediaType || "application/octet-stream").toLowerCase(),
    decodedBytes: Number.isSafeInteger(attachment?.decodedBytes) ? attachment.decodedBytes : null,
  });
}

function createTextBlock(kind, text, origin, blockOrdinal, abortSignal = undefined) {
  return Object.freeze({
    kind,
    origin: blockOrigin(origin, blockOrdinal),
    inlines: parseInlineContent(text, origin, blockOrdinal, abortSignal),
  });
}

function parseInlineContent(text, origin, blockOrdinal, abortSignal = undefined) {
  throwIfAborted(abortSignal, "document model construction");
  const inlines = [];
  let cursor = 0;
  for (const link of findInlineLinks(text, abortSignal)) {
    pushTextInline(inlines, text.slice(cursor, link.start), origin, blockOrdinal);
    if (!link.label || !link.target) {
      pushTextInline(inlines, text.slice(link.start, link.end), origin, blockOrdinal);
    } else {
      const safety = classifyLinkTarget(link.target);
      inlines.push(Object.freeze({
        kind: "link",
        origin: inlineOrigin(origin, blockOrdinal, inlines.length + 1),
        label: link.label,
        target: safety.allowed ? safety.target : "",
        blocked: !safety.allowed,
        reason: safety.reason,
      }));
    }
    cursor = link.end;
  }
  pushTextInline(inlines, text.slice(cursor), origin, blockOrdinal);
  if (!inlines.length) pushTextInline(inlines, "", origin, blockOrdinal);
  return Object.freeze(inlines);
}

// Lists the links of a text in order.
function findInlineLinks(text, abortSignal = undefined) {
  const links = [];
  const skipCodeSpan = createCodeSpanSkipper(text);
  let targetCloses = null;
  let unescapedCloses = null;
  let localPathContinues = null;
  let openParentheses = 0;
  let holdsNewLabel = null;
  let openBrackets = [];
  let index = 0;
  // A link label runs from the "[" that matches the "]" before "(". Escaped
  // brackets and brackets inside code spans do not count, and a "](" without
  // its own "[" stays plain text, so text such as "[27] ..." is never pulled in.
  // The target ends at the ")" that matches its "(" on the same line, so URLs
  // with parentheses stay whole. A target that runs into a new link after a
  // space was never closed: it stays plain text and never swallows that link.
  // An escaped parenthesis counts at first, because "\(" in a Windows path is a
  // folder separator and "(". Only a blocked target without an end is searched
  // again without them, so that a path such as "/a\(b.docx" is hidden as well.
  // A blocked target that goes on after an escaped ")" is also read to its real end.
  while (index < text.length) {
    const character = text[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "`") {
      index = skipCodeSpan(index);
      continue;
    }
    if (character === "[") openBrackets.push(index);
    else if (character === "(") openParentheses += 1;
    else if (character === ")" && openParentheses) openParentheses -= 1;
    if (character !== "]" || !openBrackets.length) {
      index += 1;
      continue;
    }
    const open = openBrackets.pop();
    if (text[index + 1] !== "(") {
      index += 1;
      continue;
    }
    targetCloses ??= matchParentheses(text);
    holdsNewLabel ??= createNewLabelCheck(text);
    let closeTarget = targetCloses.get(index + 1) ?? -1;
    let mustBeBlocked = false;
    if (closeTarget < 0 || holdsNewLabel(index + 2, closeTarget)) {
      unescapedCloses ??= matchParentheses(text, true);
      closeTarget = unescapedCloses.get(index + 1) ?? -1;
      mustBeBlocked = true;
    } else {
      unescapedCloses ??= matchParentheses(text, true);
      const laterClose = unescapedCloses.get(index + 1) ?? -1;
      if (laterClose > closeTarget && !holdsNewLabel(index + 2, laterClose)
        && (localPathContinues ??= createLocalPathCheck(text))(index + 2, closeTarget, laterClose, openParentheses)) closeTarget = laterClose;
    }
    if (closeTarget < 0 || holdsNewLabel(index + 2, closeTarget)
      || (mustBeBlocked && classifyLinkTarget(text.slice(index + 2, closeTarget).trim()).allowed)) {
      index += 1;
      continue;
    }
    throwIfAborted(abortSignal, "document model construction");
    const end = closeTarget + 1;
    links.push({ start: open, end, label: text.slice(open + 1, index), target: text.slice(index + 2, closeTarget).trim() });
    index = end;
    openBrackets = [];
  }
  return links;
}

// Returns a check whether a local path in text[start, close) goes on to `later`, the
// ")" that closes it when a backslash escapes a parenthesis. In a Windows path, the
// backslash before ")" can also be the last separator, as in "(see [x](C:\Demo\) for
// details)". There, the parentheses of the whole text decide: the path goes on if
// one ")" would be left over otherwise. `outerCount` is the number of parentheses
// that are open around the link. Calls must come with increasing starts.
function createLocalPathCheck(text) {
  let notInPath = -1;
  let leftoverCloses = null;
  return (start, close, later, outerCount) => {
    const target = text.slice(start, close).trim();
    if (classifyLinkTarget(target).allowed) return false;
    const backslashSeparates = !target.includes("/") || /\\[^\\()]/u.test(target);
    if (!backslashSeparates) return true;
    if (text[close - 1] !== "\\" || later === close + 1) return false;
    // Windows names cannot contain these characters, so this is normal text.
    if (notInPath <= close) {
      notInPath = close + 1;
      while (notInPath < text.length && !NOT_IN_WINDOWS_PATH.has(text[notInPath])) notInPath += 1;
    }
    if (notInPath < later) return false;
    if (text[close + 1] === "\\") return true;
    // A ")" after a list marker such as " a" or in ";)" has no "(".
    if (/(?:\s(?:\p{L}|\d{1,3})|;-?)$/u.test(text.slice(Math.max(close + 1, later - 5), later))) return false;
    if (!outerCount) return true;
    // `later` can close the parenthesis around the link. Then another ")" must be left
    // over, and the text before `later` must hold a separator or end with a file extension.
    const separator = text.indexOf("\\", close + 1);
    const looksLikePath = (separator >= 0 && separator < later) || /\.(?=\d*[a-z])[a-z\d]{1,8}$/iu.test(text.slice(Math.max(close + 1, later - 9), later));
    leftoverCloses ??= countLeftoverCloses(text);
    return looksLikePath && leftoverCloses[later + 1] >= outerCount;
  };
}

const NOT_IN_WINDOWS_PATH = new Set([...":*?\"<>|`"]);

// Counts for each index the ")" from there on that have no "(" from there on.
function countLeftoverCloses(text) {
  const counts = new Uint32Array(text.length + 1);
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const next = counts[index + 1];
    counts[index] = text[index] === ")" ? next + 1 : text[index] === "(" && next ? next - 1 : next;
  }
  return counts;
}

const LINE_BREAKS = new Set(["\n", "\r", "\u2028", "\u2029"]);

// Maps the index of each "(" to the index of its matching ")". A line break
// ends every open parenthesis, so a match never spans lines. With `skipEscaped`,
// a backslash escapes a following parenthesis or backslash.
function matchParentheses(text, skipEscaped = false) {
  const matches = new Map();
  const open = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (skipEscaped && character === "\\" && "\\()".includes(text[index + 1])) index += 1;
    else if (character === "(") open.push(index);
    else if (character === ")" && open.length) matches.set(open.pop(), index);
    else if (LINE_BREAKS.has(character)) open.length = 0;
  }
  return matches;
}

// Returns a check whether the target in text[start, end) runs into a new link:
// inner whitespace followed later by the "[" of a "[...](" label. The label may
// end after `end`, as in "[Option b) Start](". A web address cannot contain
// whitespace, so any such label counts. A path can, and a file name such as
// "Plan [final](1).docx" looks like a label, so there the label only counts
// when an address follows its "(". Calls must come with non-decreasing starts;
// all positions only move forward, so all calls together read the text once more.
function createNewLabelCheck(text) {
  const labels = findLinkLabels(text);
  const startsAnyLabel = createLabelSearch(labels);
  const startsAddressLabel = createLabelSearch(labels.filter((label) => startsWithAddress(text, label.target)));
  let space = -1;
  return (start, end) => {
    const first = skipWhitespace(text, start);
    if (space < first) {
      space = first;
      while (space < text.length && !/\s/u.test(text[space])) space += 1;
    }
    if (space >= end) return false;
    const prefix = text.slice(first, first + 32);
    const isUrl = localTargetReason(prefix) === "" && URL_SCHEME.test(prefix);
    return isUrl ? startsAnyLabel(space, end) : startsAddressLabel(space, end);
  };
}

function createLabelSearch(labels) {
  let next = 0;
  return (after, end) => {
    while (next < labels.length && labels[next].start <= after) next += 1;
    return next < labels.length && labels[next].start < end;
  };
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LINK_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/i;

function startsWithAddress(text, start) {
  const first = skipWhitespace(text, start);
  const prefix = text.slice(first, first + 32);
  return localTargetReason(prefix) !== "" || LINK_ADDRESS.test(prefix);
}

function skipWhitespace(text, start) {
  let index = start;
  while (index < text.length && /\s/u.test(text[index])) index += 1;
  return index;
}

// Lists, in order, each "[" whose matching "]" is directly followed by "(",
// with the index after that "(". Escapes and code spans are skipped as in
// parseInlineContent.
function findLinkLabels(text) {
  const labels = [];
  const open = [];
  const skipCodeSpan = createCodeSpanSkipper(text);
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "`") {
      index = skipCodeSpan(index);
      continue;
    }
    if (character === "[") open.push(index);
    else if (character === "]" && open.length) {
      const start = open.pop();
      if (text[index + 1] === "(") labels.push({ start, target: index + 2 });
    }
    index += 1;
  }
  return labels.sort((left, right) => left.start - right.start);
}

// Returns a function that gives the index after the code span at `start`, or
// after the backtick run there when no closing run of the same length follows.
// Knowing where the last run of each length starts, it only searches for a
// closing run that exists. Callers continue after it, so with non-decreasing
// starts all searches together read the text once more.
function createCodeSpanSkipper(text) {
  let lastRunStarts = null;
  return (start) => {
    lastRunStarts ??= findLastBacktickRuns(text);
    const end = skipBackticks(text, start);
    const length = end - start;
    if ((lastRunStarts.get(length) ?? -1) < end) return end;
    let runStart = text.indexOf("`", end);
    let runEnd = skipBackticks(text, runStart);
    while (runEnd - runStart !== length) {
      runStart = text.indexOf("`", runEnd);
      runEnd = skipBackticks(text, runStart);
    }
    return runEnd;
  };
}

// Maps each length of a backtick run to the start of the last run of that length.
function findLastBacktickRuns(text) {
  const starts = new Map();
  let start = text.indexOf("`");
  while (start >= 0) {
    const end = skipBackticks(text, start);
    starts.set(end - start, start);
    start = text.indexOf("`", end);
  }
  return starts;
}

function skipBackticks(text, start) {
  let index = start;
  while (text[index] === "`") index += 1;
  return index;
}

function pushTextInline(inlines, text, origin, blockOrdinal) {
  if (!text) return;
  inlines.push(Object.freeze({
    kind: "text",
    origin: inlineOrigin(origin, blockOrdinal, inlines.length + 1),
    text,
  }));
}

export function classifyLinkTarget(target) {
  const value = String(target || "");
  const localReason = localTargetReason(value);
  if (localReason) return { allowed: false, reason: localReason, target: "" };
  if (!value || value.length > MAX_DOCUMENT_LINK_TARGET_LENGTH) return { allowed: false, reason: value ? "link-too-long" : "invalid-link", target: "" };
  if ([...value].some((character) => {
    const code = character.codePointAt(0);
    return code <= 0x1f || code === 0x7f;
  })) return { allowed: false, reason: "invalid-link", target: "" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { allowed: false, reason: "invalid-link", target: "" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { allowed: false, reason: "unsupported-protocol", target: "" };
  if (!parsed.hostname || parsed.href.length > MAX_DOCUMENT_LINK_TARGET_LENGTH) return { allowed: false, reason: "invalid-link", target: "" };
  return { allowed: true, reason: "", target: parsed.href };
}

// Only the first characters decide, so a short prefix gives the same answer.
function localTargetReason(value) {
  if (value.startsWith("\\\\") || value.startsWith("//")) return "network-path";
  if (/^file:/iu.test(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) return "file-link";
  return "";
}

export function blockedLinkLabel(reason) {
  return reason === "file-link" || reason === "network-path" ? "[local file not included]" : `[blocked ${reason}]`;
}

// A table starts with a row of cells and a delimiter row such as "|---|:--:|"
// with the same number of cells. A single column needs a "|" in both rows. A
// line that only holds a "|" has no cell and stays text.
function readTableHeader(line, delimiterLine) {
  if (delimiterLine === undefined || !line.includes("|") || !/^ {0,3}[|:-][ \t|:-]*$/u.test(delimiterLine) || !delimiterLine.includes("|")) return null;
  if (startsOtherBlock(line)) return null;
  const delimiters = splitTableCells(delimiterLine).map((cell) => cell.text.trimEnd());
  if (!delimiters.length || delimiters.length > MAX_TABLE_COLUMNS || !delimiters.every((cell) => /^:?-+:?$/u.test(cell))) return null;
  const cells = splitTableCells(line);
  if (cells.length !== delimiters.length) return null;
  return {
    cells,
    alignments: delimiters.map((cell) => cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : "left"),
  };
}

// Reads a body row with exactly `columnCount` cells. Missing cells are empty.
// Text beyond the last column would be lost, so it stays in the last cell. A line
// that only holds a "|" is no row and ends the table.
function readTableRow(line, columnCount) {
  if (!line.includes("|")) return null;
  const cells = splitTableCells(line);
  if (!cells.length) return null;
  if (cells.length > columnCount) {
    const last = cells[columnCount - 1];
    const end = cells.at(-1).start + cells.at(-1).text.length;
    cells.length = columnCount;
    cells[columnCount - 1] = { start: last.start, text: line.slice(last.start, end) };
  }
  while (cells.length < columnCount) cells.push({ start: line.length, text: "" });
  return cells;
}

function startsOtherBlock(line) {
  return Boolean(readOpeningFence(line) || readHeading(line) || readListMarker(line)) || /^ {0,3}>/u.test(line);
}

// Splits a row at each "|" that is neither escaped nor inside a link, so that a
// link always stays in one cell and the target of a blocked link stays hidden.
// Without a closing "|", the last cell keeps the rest of the line unchanged.
function splitTableCells(line) {
  const first = line.search(/\S/u);
  const from = line[first] === "|" ? first + 1 : first;
  const links = line.includes("](") ? findInlineLinks(line) : [];
  const cells = [];
  let start = from;
  let nextLink = 0;
  const pushCell = (end) => {
    const text = line.slice(start, end);
    cells.push({ start: start + text.length - text.trimStart().length, text: end === line.length ? text.trimStart() : text.trim() });
  };
  for (let index = from; index < line.length; index += 1) {
    if (links[nextLink]?.start === index) {
      index = links[nextLink].end - 1;
      nextLink += 1;
    } else if (line[index] === "\\") index += 1;
    else if (line[index] === "|") {
      pushCell(index);
      start = index + 1;
    }
  }
  if (line.slice(start).trim()) pushCell(line.length);
  return cells;
}

// Reads the content of a cell. A cell holds a single line, so it can only show
// line breaks as "<br>", and "|" as "\|". Cells often mark whole columns with
// asterisks: these become bold and italic text.
function parseTableCell(text, origin, blockOrdinal, abortSignal) {
  const parts = [];
  for (const inline of parseInlineContent(text, origin, blockOrdinal, abortSignal)) {
    if (inline.kind === "text") splitCellText(inline.text, parts);
    else parts.push({ inline });
  }
  const styles = matchEmphasis(parts);
  const inlines = [];
  for (const [index, part] of parts.entries()) {
    const style = styles[index];
    if (!style) continue;
    const previous = inlines.at(-1);
    if (part.inline) inlines.push({ ...part.inline, ...style });
    else if (previous?.kind === "text" && Boolean(previous.bold) === Boolean(style.bold) && Boolean(previous.italic) === Boolean(style.italic)) previous.text += part.text;
    else inlines.push({ kind: "text", text: part.text, ...style });
  }
  if (!inlines.length) inlines.push({ kind: "text", text: "" });
  return Object.freeze(inlines.map((inline, index) => Object.freeze({ ...inline, origin: inlineOrigin(origin, blockOrdinal, index + 1) })));
}

// Adds plain parts and runs of asterisks to `parts`. Code spans stay as they are,
// except that "\|" always stands for "|" in a table.
function splitCellText(text, parts) {
  const skipCodeSpan = createCodeSpanSkipper(text);
  let plain = "";
  let index = 0;
  const pushPlain = () => {
    if (plain) parts.push({ text: plain });
    plain = "";
  };
  while (index < text.length) {
    const lineBreak = text[index] === "<" ? /^<br\s*\/?>/iu.exec(text.slice(index, index + 16)) : null;
    if (text[index] === "\\" && index + 1 < text.length) {
      plain += text[index + 1] === "|" ? "|" : text.slice(index, index + 2);
      index += 2;
    } else if (text[index] === "`") {
      const end = skipCodeSpan(index);
      plain += text.slice(index, end).replaceAll("\\|", "|");
      index = end;
    } else if (lineBreak) {
      plain += "\n";
      index += lineBreak[0].length;
    } else if (text[index] === "*") {
      pushPlain();
      let end = index;
      while (text[end] === "*") end += 1;
      parts.push({ text: text.slice(index, end), isMarker: true });
      index = end;
    } else {
      plain += text[index];
      index += 1;
    }
  }
  pushPlain();
}

// Returns the style of each part, or null for asterisks that mark bold (**),
// italic (*) or both (***). Asterisks without a partner of the same length stay
// visible text.
function matchEmphasis(parts) {
  const partners = new Map();
  const open = [];
  const openCounts = [0, 0, 0, 0];
  const edge = (part, last) => {
    if (!part) return " ";
    const text = part.inline ? part.inline.label || "x" : part.text;
    return last ? [...text.slice(-2)].at(-1) : [...text.slice(0, 2)][0];
  };
  for (const [index, part] of parts.entries()) {
    if (!part.isMarker || part.text.length > 3) continue;
    const before = edge(parts[index - 1], true);
    const after = edge(parts[index + 1], false);
    const isSpace = (character) => /\s/u.test(character);
    const isPunctuation = (character) => /[\p{P}\p{S}]/u.test(character);
    const canOpen = !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
    const canClose = !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
    const length = part.text.length;
    if (canClose && openCounts[length]) {
      let opener;
      do {
        opener = open.pop();
        openCounts[opener.length] -= 1;
      } while (opener.length !== length);
      partners.set(opener.index, 1).set(index, -1);
    } else if (canOpen) {
      open.push({ index, length });
      openCounts[length] += 1;
    }
  }
  let bold = 0;
  let italic = 0;
  return parts.map((part, index) => {
    const step = partners.get(index);
    if (!step) return { ...(bold ? { bold: true } : {}), ...(italic ? { italic: true } : {}) };
    if (part.text.length !== 1) bold += step;
    if (part.text.length !== 2) italic += step;
    return null;
  });
}

// The visible text of a run. Word and PDF show the target after a link label.
export function inlineDisplayText(inline) {
  if (inline.kind !== "link") return String(inline.text || "");
  return `${inline.label} ${inline.blocked ? blockedLinkLabel(inline.reason) : `(${inline.target})`}`;
}

// The width of a line in average characters: capitals and East Asian characters
// are wider than others.
function estimatedWidth(text) {
  const capitals = text.match(/\p{Lu}/gu)?.length || 0;
  const wide = text.match(/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uff00-\uff60]/gu)?.length || 0;
  return text.length + capitals * 0.4 + wide;
}

// Shares the page width among the columns of a table, as fractions of 1. If the
// longest lines fit next to each other, they decide. Otherwise each column first
// gets its longest word, up to an equal share, and the rest goes to long texts.
export function tableColumnShares(table, lineCharacters = 88) {
  const count = table.alignments.length;
  const natural = Array(count).fill(1);
  const words = Array(count).fill(1);
  for (const row of table.rows) {
    for (const [column, cell] of row.entries()) {
      for (const line of cell.inlines.map(inlineDisplayText).join("").split("\n")) {
        natural[column] = Math.max(natural[column], estimatedWidth(line));
        for (const word of line.split(/\s+/u)) words[column] = Math.max(words[column], estimatedWidth(word));
      }
    }
  }
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  const wanted = natural.map((length) => Math.min(length, lineCharacters * 2) + 2);
  if (sum(wanted) <= lineCharacters) return wanted.map((width) => width / sum(wanted));
  const base = words.map((length) => Math.min(length + 2, lineCharacters / count));
  const extra = wanted.map((width, column) => Math.max(0, width - base[column]));
  const rest = lineCharacters - sum(base);
  const widths = base.map((width, column) => width + rest * extra[column] / (sum(extra) || 1));
  return widths.map((width) => width / sum(widths));
}

function readOpeningFence(line) {
  const marker = line[0];
  if (marker !== "`" && marker !== "~") return null;
  let length = 0;
  while (line[length] === marker) length += 1;
  if (length < 3) return null;
  return { marker, length, info: line.slice(length).trim() };
}

function isClosingFence(line, marker, minimumLength) {
  let length = 0;
  while (line[length] === marker) length += 1;
  return length >= minimumLength && line.slice(length).trim() === "";
}

function readHeading(line) {
  let level = 0;
  while (line[level] === "#" && level < 6) level += 1;
  if (level === 0 || line[level] !== " ") return null;
  return { level, text: line.slice(level + 1) };
}

function readListMarker(line) {
  let indent = 0;
  while (line[indent] === " ") indent += 1;
  line = line.slice(indent);
  if (["-", "*", "+", "–", "—", "•"].includes(line[0]) && line[1] === " ") {
    return { ordered: false, text: line.slice(2), indent, start: 1, marker: line[0] };
  }
  let index = 0;
  while (index < line.length && line.charCodeAt(index) >= 0x30 && line.charCodeAt(index) <= 0x39) index += 1;
  if (index === 0 || line[index] !== "." || line[index + 1] !== " ") return null;
  const start = Number(line.slice(0, index));
  if (!Number.isSafeInteger(start) || start > 2147483647) return null;
  return { ordered: true, text: line.slice(index + 2), indent, start, marker: "." };
}

function isAnnouncedList(block) {
  if (block?.kind !== DOCUMENT_BLOCK_KIND.PARAGRAPH) return false;
  const text = block.inlines.map((inline) => inline.kind === "text" ? inline.text : inline.label).join("").trimEnd();
  return !text.trimStart().startsWith(">") && text.endsWith(":");
}

function blockOrigin(origin, blockOrdinal) {
  return Object.freeze({ ...origin, blockOrdinal });
}

function inlineOrigin(origin, blockOrdinal, inlineOrdinal) {
  return Object.freeze({ ...origin, blockOrdinal, inlineOrdinal });
}

function requiredText(value, label) {
  const text = String(value || "");
  if (!text) throw new TypeError(`Document ${label} is required`);
  return text;
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new TypeError(`Document ${label} must be a positive integer`);
  return number;
}
