import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import JSZip from "jszip";

import { INCOMPLETE_MARKER_NAME, exportArchive, readSessionDiscoveryMeta, summarizeRecordedSources } from "../bin/export-codex-project-chats.mjs";
import { assignCodexArchiveKeys } from "../lib/archive-keys.mjs";
import { normalizeSessionReference } from "../lib/asset-store.mjs";

const PROJECT = process.platform === "win32" ? "C:\\Synthetic\\Keys" : "/synthetic/Keys";
const OTHER = process.platform === "win32" ? "C:\\Synthetic\\Other" : "/synthetic/Other";
const RED = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const GRAY = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const uuid = (digit) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const uuidFile = (digit) => `rollout-2026-08-01T10-00-00-${uuid(digit)}.jsonl`;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const derived = (prefix, text) => `${prefix}-${sha256(text).slice(0, 16)}`;
const keyForId = (id) => derived("id", JSON.stringify(id));
const keyForFile = (file) => derived("no-id", `sessions/${file}`);
const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function meta(id, timestamp, { cwd = PROJECT, ...extra } = {}) {
  return { type: "session_meta", timestamp, payload: { ...(id === undefined ? {} : { id }), cwd, timestamp, source: "vscode", thread_source: "user", ...extra } };
}

function message(text, timestamp, images = [], role = "assistant") {
  const content = [{ type: role === "user" ? "input_text" : "output_text", text }, ...images.map((image) => ({ type: "input_image", image_url: `data:image/png;base64,${image}` }))];
  return { type: "response_item", timestamp, payload: { type: "message", role, content } };
}

// Every session has its own text marker. `key` is the expected archive key,
// `source` the recorded ID; without `source` the key is the recorded ID.
function sessions() {
  const list = [];
  const at = () => new Date(Date.UTC(2026, 7, 1, 10, list.length)).toISOString();
  const add = (name, id, expected, { images = [], file = `rollout-${name}.jsonl`, rows, cwd } = {}) => {
    const timestamp = at();
    const text = `MARKER_${name.replaceAll("-", "_").toUpperCase()}.`;
    list.push({ name, file, images, text, cwd: cwd || PROJECT, ...expected, rows: rows ? rows(timestamp, text) : [meta(id, timestamp, { cwd }), message(text, timestamp, images, images.length ? "user" : "assistant")] });
  };
  const own = (key) => ({ key });
  const unsuitable = (source, key = keyForId(source)) => ({ key, source });
  const missing = (file, key = keyForFile(file)) => ({ key, source: "" });

  add("regular", uuid(1), own(uuid(1)), { file: uuidFile(1), images: [RED] });
  add("filename-only", undefined, own(uuid(2)), { file: uuidFile(2) });
  add("filename-wins", "bad/in:metadata", own(uuid(3)), { file: uuidFile(3), images: [RED, GRAY] });
  add("metadata-only", "metadata-only-1", own("metadata-only-1"), { images: [GRAY] });
  add("long-valid", "v".repeat(256), own("v".repeat(256)));
  add("number", 4711, own("4711"));
  add("late", undefined, own("late-valid"), { images: [RED], rows: (timestamp, text) => [{ type: "turn_context", timestamp, payload: { cwd: PROJECT } }, meta("late-valid", timestamp), message(text, timestamp, [RED], "user")] });

  add("slash", "part/one", unsuitable("part/one"), { images: [RED] });
  add("backslash", "part\\one", unsuitable("part\\one"), { images: [GRAY, RED] });
  add("colon", "part:one", unsuitable("part:one"));
  add("control", "line\nbreak", unsuitable("line\nbreak"), { images: [RED] });
  add("spaces", " padded ", unsuitable(" padded "), { images: [RED] });
  add("too-long", "x".repeat(257), unsuitable("x".repeat(257)));
  add("over-discovery-limit", "y".repeat(5000), unsuitable("y".repeat(5000)));
  add("surrogate", "half\ud800", unsuitable("half\ud800"), { images: [GRAY] });
  add("late-unsuitable", undefined, unsuitable("late:bad"), { rows: (timestamp, text) => [{ type: "turn_context", timestamp, payload: { cwd: PROJECT } }, meta("late:bad", timestamp), message(text, timestamp)] });

  add("missing-a", undefined, missing("rollout-missing-a.jsonl"), { images: [RED] });
  add("missing-b", undefined, missing("rollout-missing-b.jsonl"));
  add("missing-empty", "", missing("rollout-missing-empty.jsonl"), { images: [GRAY] });
  // Two different sessions without an ID whose first records are equal.
  const sameStart = meta(undefined, "2026-08-01T09:00:00.000Z");
  for (const name of ["twin-a", "twin-b"]) add(name, undefined, missing(`rollout-${name}.jsonl`), { images: name === "twin-a" ? [RED] : [], rows: (timestamp, text) => [sameStart, message(text, timestamp, name === "twin-a" ? [RED] : [], "user")] });

  // Recorded IDs that look like derived keys keep their key; the derived key moves.
  const taken = "taken/one";
  add("taken", taken, unsuitable(taken, derived("id", keyForId(taken))), { images: [RED] });
  add("owner-of-derived", keyForId(taken), own(keyForId(taken)), { images: [GRAY] });
  add("owner-of-suffix", `${keyForId(taken)}~1`, own(`${keyForId(taken)}~1`));
  add("missing-taken", undefined, missing("rollout-missing-taken.jsonl", derived("no-id", keyForFile("rollout-missing-taken.jsonl"))));
  add("owner-of-missing", keyForFile("rollout-missing-taken.jsonl"), own(keyForFile("rollout-missing-taken.jsonl")));

  // A paginated history chain next to them keeps its references.
  const parentRows = [{ ordinal: 0, ...meta(uuid(8), "2026-08-01T11:00:00.000Z", { history_mode: "paginated" }) }, { ordinal: 1, ...message("MARKER_PARENT.", "2026-08-01T11:00:00.000Z") }];
  add("parent", uuid(8), own(uuid(8)), { file: uuidFile(8), rows: () => parentRows });
  add("child", uuid(9), own(uuid(9)), { file: uuidFile(9), rows: (timestamp, text) => [
    { ordinal: 2, ...meta(uuid(9), timestamp, { history_mode: "paginated", forked_from_id: uuid(8), history_base: { thread_id: uuid(8), end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(jsonl(parentRows)) } }) },
    { ordinal: 3, ...message(text, timestamp) },
  ] });
  add("other-project", "other/project", unsuitable("other/project"), { cwd: OTHER, images: [RED] });
  return list;
}

async function createHome(list, { compressed = false } = {}) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codex-archive-keys-")));
  const codexHome = path.join(temp, "home");
  const sources = new Map();
  for (const { file, rows, folder = "sessions" } of list) {
    const bytes = compressed ? zlib.zstdCompressSync(Buffer.from(jsonl(rows))) : Buffer.from(jsonl(rows));
    const name = compressed ? `${file}.zst` : file;
    sources.set(name, bytes);
    await fs.mkdir(path.join(codexHome, folder), { recursive: true });
    await fs.writeFile(path.join(codexHome, folder, name), bytes);
  }
  return { temp, codexHome, sources, cleanup: () => fs.rm(temp, { recursive: true, force: true }) };
}

const SCOPES = {
  project: { workspacePath: PROJECT },
  "recorded-project": { scope: "recorded-project", recordedProjectPath: PROJECT },
  all: { scope: "all" },
};

// Proves that the archive is complete and that every reference names the right session.
async function checkArchive(result, expected, { complete, sources, suffix = "" }) {
  const root = result.outputDirectory;
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
  const assets = JSON.parse(await fs.readFile(result.assetManifestPath, "utf8"));
  await assert.rejects(fs.stat(path.join(root, INCOMPLETE_MARKER_NAME)), { code: "ENOENT" });
  const rows = new Map(manifest.sessions.map((row) => [row.source_original_filename, row]));
  assert.equal(manifest.sessions.length, expected.length, "no session is dropped or merged");
  assert.deepEqual([...rows.keys()].sort(), expected.map(({ file }) => file + suffix).sort());

  const keys = manifest.sessions.map((row) => row.session_id);
  assert.equal(new Set(keys).size, keys.length, "archive keys are unique");
  assert.deepEqual(manifest.session_model_histories.map((entry) => entry.session_id), keys);
  assert.deepEqual(manifest.coverage.logical_threads.map((thread) => thread.session_id), keys);
  const physical = new Map(manifest.coverage.physical_sources.map((source) => [source.source_relative_path, source]));
  const usesBySession = new Map(keys.map((key) => [key, []]));
  for (const asset of assets.assets) for (const use of asset.uses) usesBySession.get(use.session_id).push(asset.sha256);

  for (const session of expected) {
    const { file, key, source, name, images, text, models } = session;
    const row = rows.get(file + suffix);
    if (key) assert.equal(row.session_id, key, name);
    assert.equal(normalizeSessionReference(row.session_id), row.session_id, `${name}: valid archive key`);
    if (source === undefined) assert.equal(Object.hasOwn(row, "source_session_id"), false, `${name}: the key is the recorded ID`);
    else assert.equal(row.source_session_id, source, `${name}: the recorded ID is kept`);
    const recordedId = source === undefined ? row.session_id : source;
    assert.equal(physical.get(file + suffix).thread_id, recordedId, `${name}: source identity`);
    assert.ok(physical.get(file + suffix).usages.some((usage) => usage.logical_thread_id === row.session_id), `${name}: source usage`);

    const hashes = images.map((image) => sha256(Buffer.from(image, "base64"))).sort();
    assert.deepEqual(usesBySession.get(row.session_id).sort(), hashes, `${name}: attachments`);
    if (models && manifest.formats.markdown === true) assert.deepEqual(manifest.session_model_histories[keys.indexOf(row.session_id)].models, models, `${name}: models`);
    if (complete) {
      const raw = await fs.readFile(path.join(root, row.raw_export_file));
      assert.ok(raw.equals(sources.get(file + suffix)), `${name}: Raw is byte-identical`);
    }
    if (manifest.formats.markdown !== true) continue;
    const markdown = await fs.readFile(path.join(root, row.markdown_file), "utf8");
    assert.ok(markdown.includes(text), `${name}: own text`);
    assert.equal(markdown.match(/MARKER_[A-Z_]+\./g).every((marker) => marker === text || (name === "child" && marker === "MARKER_PARENT.")), true, `${name}: no other session's text`);
    for (const hash of [RED, GRAY].map((image) => sha256(Buffer.from(image, "base64")))) assert.equal(markdown.includes(hash), hashes.includes(hash), `${name}: attachment links`);
    assert.equal(/^- Recorded session ID: /m.test(markdown), source !== undefined, name);
    if (source === "") assert.match(markdown, /^- Recorded session ID: not recorded$/m);
  }
  const child = expected.find(({ name }) => name === "child");
  if (child) {
    assert.deepEqual(manifest.history_reference_closure.map((closure) => [closure.session_id, closure.segments.map((segment) => [segment.rollout_id, segment.thread_id])]), [[uuid(9), [[uuid(8), uuid(8)]]]]);
  }
  return { manifest, rows };
}

test("derived archive keys are valid, unique and never take a recorded ID", () => {
  const assign = (ids) => assignCodexArchiveKeys(ids.map((id, index) => ({ id, sourcePath: `sessions/${index}.jsonl` })));
  const bad = keyForId("a/b");
  assert.deepEqual(assign(["a", "a/b", "b"]), ["a", bad, "b"]);
  assert.deepEqual(assign(["a/b", bad]), [derived("id", bad), bad], "the recorded ID keeps its key");
  assert.deepEqual(assign(["a/b", "a/b", `${bad}~1`]), [`${bad}~2`, `${bad}~3`, `${bad}~1`], "a recorded suffix is skipped");
  assert.deepEqual(assign(["", ""]), [derived("no-id", "sessions/0.jsonl"), derived("no-id", "sessions/1.jsonl")]);
  assert.deepEqual(assign(["same", "same"]), ["same~1", "same~2"]);
  const long = "x".repeat(256);
  assert.deepEqual(assign([long]), [long], "a unique valid ID stays, whatever its length");
  const repeatedLong = assign([long, long]);
  assert.equal(new Set(repeatedLong).size, 2);
  assert.ok(repeatedLong.every((key) => normalizeSessionReference(key) === key), "no suffix exceeds the limit");
  assert.equal(new Set(assign([["a"], { a: 1 }, true])).size, 3, "an ID that is no text has its own key");
});

for (const exportProfile of ["readable", "complete"]) {
  test(`${exportProfile}: sessions without a usable ID are exported completely in every scope`, async () => {
    const list = sessions();
    const home = await createHome(list);
    try {
      const keysByScope = {};
      for (const [scope, selection] of Object.entries(SCOPES)) {
        const options = { codexHome: home.codexHome, outputDirectory: path.join(home.temp, scope), exportProfile, ...selection };
        const expected = list.filter(({ cwd }) => scope === "all" || cwd === PROJECT);
        const { manifest, rows } = await checkArchive(await exportArchive(options), expected, { complete: exportProfile === "complete", sources: home.sources });
        for (const { session_id: key } of manifest.sessions) assert.equal(/Synthetic|synthetic|codex-archive-keys/.test(key), false, "no local path in a key");
        keysByScope[scope] = Object.fromEntries([...rows].map(([file, row]) => [file, row.session_id]));
      }
      for (const scope of ["project", "recorded-project"]) {
        for (const [file, key] of Object.entries(keysByScope[scope])) assert.equal(key, keysByScope.all[file], `${file}: same key in every scope`);
      }
      // A second run validates and replaces the first generation.
      const again = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "all"), exportProfile, scope: "all" });
      assert.deepEqual(Object.fromEntries(again.rows.map((row) => [row.source_original_filename, row.session_id])), keysByScope.all, "keys are deterministic");
      for (const [file, bytes] of home.sources) assert.ok((await fs.readFile(path.join(home.codexHome, "sessions", file))).equals(bytes), "sources are unchanged");
    } finally { await home.cleanup(); }
  });

  test(`${exportProfile}: DOCX and PDF name the archive key and the recorded ID`, async () => {
    const names = ["regular", "slash", "control", "surrogate", "missing-a"];
    const list = sessions().filter(({ name }) => names.includes(name));
    const home = await createHome(list);
    try {
      const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), exportProfile, scope: "all", documentFormats: ["docx", "pdf"] });
      const { rows } = await checkArchive(result, list, { complete: exportProfile === "complete", sources: home.sources });
      const shown = { regular: null, slash: "part/one", control: "line\\u000Abreak", surrogate: "half\\uD800", "missing-a": "not recorded" };
      for (const { name, file, key, text } of list) {
        const row = rows.get(file);
        assert.ok((await fs.stat(path.join(result.outputDirectory, row.pdf_file))).size > 0);
        const zip = await JSZip.loadAsync(await fs.readFile(path.join(result.outputDirectory, row.docx_file)));
        const xml = await zip.file("word/document.xml").async("string");
        const document = Array.from(xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g), (match) => match[1]).join("");
        assert.ok(document.includes(`Session ID: ${key}`) && document.includes(text), name);
        assert.equal(document.includes("Recorded session ID: "), shown[name] !== null, name);
        if (shown[name]) assert.ok(document.includes(`Recorded session ID: ${shown[name]}`), name);
      }
    } finally { await home.cleanup(); }
  });

  test(`${exportProfile}: compressed sources get the same treatment`, { skip: typeof zlib.zstdCompressSync !== "function" }, async () => {
    const names = ["regular", "metadata-only", "late", "slash", "late-unsuitable", "missing-a", "twin-a", "twin-b"];
    const list = sessions().filter(({ name }) => names.includes(name)).map((session) => session.source === "" ? { ...session, key: keyForFile(`${session.file}.zst`) } : session);
    const home = await createHome(list, { compressed: true });
    try {
      for (const [scope, selection] of Object.entries(SCOPES)) {
        const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, scope), exportProfile, ...selection });
        await checkArchive(result, list, { complete: exportProfile === "complete", sources: home.sources, suffix: ".zst" });
      }
    } finally { await home.cleanup(); }
  });
}

test("archive keys do not become selection IDs", async () => {
  const list = sessions().filter(({ name }) => ["regular", "slash", "missing-a", "twin-a", "twin-b"].includes(name));
  const home = await createHome(list);
  try {
    const outputDirectory = path.join(home.temp, "out");
    let offered;
    await assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory, scope: "sessions", onSelectSessions: ({ sessions: entries }) => { offered = entries; return null; } }), { code: "EXPORT_CANCELLED" });
    assert.deepEqual(offered.filter((entry) => entry.selectable).map((entry) => entry.selectionKey), [uuid(1)]);
    for (const { key, source } of list.filter((session) => session.source !== undefined)) {
      await assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory, scope: "sessions", sessionIds: [key] }), { code: "NO_SESSION_MATCH" });
      await assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory, scope: "sessions", sessionIds: [source] }), { code: "INVALID_SESSION_SELECTION" });
    }
    await assert.rejects(fs.stat(outputDirectory), { code: "ENOENT" });
  } finally { await home.cleanup(); }
});

test("byte-identical copies without an ID stay one session in a project export, others with one ID stay refused", async () => {
  const at = "2026-08-01T10:00:00.000Z";
  const copy = (file, id, text) => ({ file, rows: [meta(id, at), message(text, at)] });
  const copies = await createHome([copy("rollout-a.jsonl", undefined, "SAME."), copy("rollout-b.jsonl", undefined, "SAME."), copy("rollout-c.jsonl", undefined, "DIFFERENT.")]);
  const conflict = await createHome([copy("rollout-a.jsonl", "shared", "ONE."), copy("rollout-b.jsonl", "shared", "TWO.")]);
  const late = (file, text) => ({ file, rows: [{ type: "turn_context", timestamp: at, payload: { cwd: PROJECT } }, meta("shared-late", at), message(text, at)] });
  const lateConflict = await createHome([late("rollout-a.jsonl", "ONE."), late("rollout-b.jsonl", "TWO.")]);
  try {
    const result = await exportArchive({ codexHome: copies.codexHome, outputDirectory: path.join(copies.temp, "out"), workspacePath: PROJECT });
    const { coverage } = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    assert.equal(result.rows.length, 2);
    assert.deepEqual(coverage.physical_sources.map((source) => source.usages[0].relation_status).sort(), ["CANONICAL_SOURCE", "CANONICAL_SOURCE", "IDENTICAL_DUPLICATE_SOURCE"]);
    for (const home of [conflict, lateConflict]) {
      for (const exportProfile of ["readable", "complete"]) {
        for (const selection of Object.values(SCOPES)) {
          const outputDirectory = path.join(home.temp, "out");
          await assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory, exportProfile, ...selection }), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" });
          assert.deepEqual(await fs.readdir(outputDirectory), [], "no archive is written");
        }
      }
    }
  } finally { await Promise.all([copies, conflict, lateConflict].map((home) => home.cleanup())); }
});

// Each file has its own text, image and model, so a wrong reference shows up.
// Source relations are judged by the ID that a complete read finds, not by the
// first record. `late` puts a session_meta or turn_context without an ID first.
const START = "2026-08-01T10:00:00.000Z";
const LATER = "2026-08-01T10:30:00.000Z";
const turn = (extra = {}, timestamp = START) => ({ type: "turn_context", timestamp, payload: { cwd: PROJECT, ...extra } });
function relationFile(letter, ids, { first = meta(undefined, START), expected, same = false } = {}) {
  const name = same ? "same" : letter;
  const image = letter === "a" || same ? RED : GRAY;
  const text = `MARKER_${name.toUpperCase()}.`;
  const rows = [...(first ? [first] : []), ...ids.map((id) => meta(id, START)), turn({ model: `model-${name}` }), message(text, START, [image], "user")];
  const file = `rollout-${letter}.jsonl`;
  return { name, file, images: [image], text, cwd: PROJECT, models: [`model-${name}`], rows, ...(expected === null ? { source: "" } : { key: expected }) };
}
const RELATIONS = {
  "equal first session_meta without an ID, then the same ID": [relationFile("a", ["late"]), relationFile("b", ["late"])],
  "equal first turn_context, then the same ID": [relationFile("a", ["late"], { first: turn() }), relationFile("b", ["late"], { first: turn() })],
  "different first records, then the same ID": [relationFile("a", ["late"], { first: turn() }), relationFile("b", ["late"], { first: turn({}, LATER) })],
  "one early and one late ID": [relationFile("a", ["late"], { first: null }), relationFile("b", ["late"])],
  "the same ID in another case": [relationFile("a", ["late"]), relationFile("b", ["LATE"])],
};
const SEPARATE = {
  "equal first record, then different IDs": [relationFile("a", ["late-a"], { expected: "late-a" }), relationFile("b", ["late-b"], { expected: "late-b" })],
  "equal first record, one without an ID": [relationFile("a", [], { expected: null }), relationFile("b", ["late-b"], { expected: "late-b" })],
  "different files without any ID": [relationFile("a", [], { expected: null }), relationFile("b", [], { expected: null })],
  "one session with the ID in the second session_meta": [relationFile("a", ["late-a"], { expected: "late-a" })],
  // The exporter lists no models for a fork that it cannot tell from its ancestor.
  "a fork that repeats the ID of its ancestor has none of its own": [{ ...relationFile("a", ["ancestor"], { first: meta(undefined, START, { forked_from_id: "ancestor" }), expected: null }), models: [] }, relationFile("b", ["ancestor"], { first: null, expected: "ancestor" })],
  "the first ID that a file names decides": [relationFile("a", ["late-a", "late-b"], { expected: "late-a" })],
};
const PROFILES = ["readable", "complete", "source-snapshots"];
const FORMS = typeof zlib.zstdCompressSync === "function" ? [false, true] : [false];

async function inEverySelection(codexHome, temp, run) {
  for (const exportProfile of PROFILES) {
    for (const [scope, selection] of Object.entries(SCOPES)) {
      const outputDirectory = path.join(temp, `${exportProfile}-${scope}`);
      await run({ codexHome, outputDirectory, exportProfile, ...selection }, { label: `${exportProfile}, ${scope}`, complete: exportProfile !== "readable" });
    }
  }
}

async function refusesEverywhere(list, compressed) {
  const home = await createHome(list, { compressed });
  try {
    await inEverySelection(home.codexHome, home.temp, async (options, { label }) => {
      await assert.rejects(exportArchive(options), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" }, label);
      assert.deepEqual(await fs.readdir(options.outputDirectory), [], `${label}: no archive is written`);
    });
  } finally { await home.cleanup(); }
}

// `canonical` lists the sessions of the archive; the other files are identical copies.
async function exportsEverywhere(list, compressed, { canonical = list } = {}) {
  const suffix = compressed ? ".zst" : "";
  const expected = canonical.map((session) => session.source === "" ? { ...session, key: keyForFile(session.file + suffix) } : session);
  const home = await createHome(list, { compressed });
  try {
    await inEverySelection(home.codexHome, home.temp, async (options, { label, complete }) => {
      const { manifest } = await checkArchive(await exportArchive(options), expected, { complete, sources: home.sources, suffix });
      if (canonical === list) return;
      const [session] = expected;
      const copies = list.map(({ file, folder = "sessions" }) => [`${folder}/${file}${suffix}`, file === session.file ? "CANONICAL_SOURCE" : "IDENTICAL_DUPLICATE_SOURCE", session.source ?? session.key, manifest.sessions[0].session_id]);
      assert.deepEqual(manifest.coverage.physical_sources.map((source) => [`${source.source_root}/${source.source_relative_path}`, source.usages[0].relation_status, source.thread_id, source.usages[0].logical_thread_id]).sort(), copies.sort(), label);
    });
  } finally { await home.cleanup(); }
}

const ANCESTOR_FIELDS = {
  forked_from_id: (id) => ({ forked_from_id: id }),
  parent_thread_id: (id) => ({ parent_thread_id: id }),
  "thread_spawn.parent_thread_id": (id) => ({ source: { subagent: { thread_spawn: { parent_thread_id: id, depth: 1 } } }, thread_source: "subagent" }),
};

for (const compressed of FORMS) {
  const kind = compressed ? "compressed" : "plain";
  for (const [name, list] of Object.entries(RELATIONS)) {
    test(`conflict, ${kind}: ${name}`, () => refusesEverywhere(list, compressed));
  }

  for (const [name, list] of Object.entries(SEPARATE)) {
    test(`separate sessions, ${kind}: ${name}`, () => exportsEverywhere(list, compressed));
  }

  test(`byte-identical copies, ${kind}: one session, with and without a late ID`, async () => {
    for (const ids of [[], ["late"]]) {
      const copies = ["a", "b"].map((letter) => relationFile(letter, ids, { same: true, expected: ids.length ? "late" : null }));
      await exportsEverywhere(copies, compressed, { canonical: copies.slice(1) });
    }
  });

  test(`a history chain, ${kind}: still exported next to a late ID`, async () => {
    const list = [...sessions().filter(({ name }) => ["parent", "child"].includes(name)), relationFile("a", ["late-a"], { expected: "late-a" })];
    await exportsEverywhere(list, compressed);
  });

  for (const [field, ancestorIn] of Object.entries(ANCESTOR_FIELDS)) {
    const fork = (letter, named, ids, expected) => ({ ...relationFile(letter, ids, { first: meta(undefined, START, ancestorIn(named)), expected }), models: undefined });
    const [lower, upper, mixed] = ["abcdef12-1111-4111-8111-111111111111", "ABCDEF12-1111-4111-8111-111111111111", "AbCdEf12-1111-4111-8111-111111111111"];
    test(`ancestor in ${field}, ${kind}: its ID is recognised in any case`, () => exportsEverywhere([
      fork("a", lower, [upper, "Own-A"], "Own-A"),
      fork("b", upper, [lower, "own-B"], "own-B"),
      fork("c", mixed, [lower, upper, mixed, "oWn-C"], "oWn-C"),
      fork("d", lower, [upper], null),
      relationFile("e", [lower], { first: null, expected: lower }),
    ], compressed));
    test(`ancestor in ${field}, ${kind}: another file with the own ID stays a conflict`, () => refusesEverywhere([
      fork("a", lower, [upper, "Own-A"]),
      relationFile("b", ["own-a"], { first: null }),
    ], compressed));
  }

  // The file name of one copy gives the ID that the other copy names only late.
  const named = (letter, ids, extra) => ({ ...relationFile(letter, ids, { same: true, expected: uuid(1) }), file: uuidFile(1), ...extra });
  const renamed = (letter, ids, extra) => ({ ...relationFile(letter, ids, { same: true, expected: uuid(1) }), ...extra });
  const archived = { folder: "archived_sessions" };
  for (const [name, canonical, copies] of [
    ["both active", renamed("x", [uuid(1)]), [named("y", [uuid(1)])]],
    ["the renamed one archived", named("y", [uuid(1)]), [renamed("x", [uuid(1)], archived)]],
    ["the named one archived", renamed("x", [uuid(1)]), [named("y", [uuid(1)], archived)]],
    ["three files", renamed("x", [uuid(1)]), [named("y", [uuid(1)]), renamed("w", [uuid(1)])]],
  ]) {
    test(`byte-identical copies, ${kind}: ID in one file name and late in the other, ${name}`, () => exportsEverywhere([canonical, ...copies], compressed, { canonical: [canonical] }));
  }
  test(`conflict, ${kind}: ID in one file name and late in the other, different content`, () => refusesEverywhere([named("a", [uuid(1)]), relationFile("b", [uuid(1)])], compressed));
  test(`conflict, ${kind}: two identical copies and a different file with the same ID`, async () => {
    for (const other of [relationFile("b", [uuid(1)]), relationFile("b", [uuid(1)], { first: null })]) {
      await refusesEverywhere([named("a", [uuid(1)]), renamed("x", [uuid(1)]), other], compressed);
    }
  });
  test(`separate sessions, ${kind}: identical bytes, but another ID in each file name`, () => exportsEverywhere([
    named("a", [uuid(3)]),
    named("a", [uuid(3)], { file: uuidFile(2), key: uuid(2) }),
    renamed("x", [uuid(3)], { key: uuid(3) }),
  ], compressed));

  test(`a recorded ID may equal the provisional ID of another file, ${kind}`, async () => {
    const probe = await createHome([relationFile("a", [])], { compressed });
    const { id: provisional, idSource } = await readSessionDiscoveryMeta(path.join(probe.codexHome, "sessions", [...probe.sources.keys()][0])).finally(() => probe.cleanup());
    assert.equal(idSource, "metadata_fallback");
    const real = relationFile("b", [provisional], { first: null, expected: provisional });
    await exportsEverywhere([relationFile("a", [], { expected: null }), real], compressed);
    await exportsEverywhere([relationFile("a", ["late-a"], { expected: "late-a" }), real], compressed);
    await exportsEverywhere([relationFile("a", [], { expected: null }), real, relationFile("c", [], { expected: null })], compressed);
    await refusesEverywhere([relationFile("a", [provisional]), real], compressed);

    const home = await createHome([relationFile("a", []), real], { compressed });
    try {
      const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), scope: "sessions", sessionIds: [provisional] });
      await checkArchive(result, [real], { complete: true, sources: home.sources, suffix: compressed ? ".zst" : "" });
    } finally { await home.cleanup(); }
  });
}

// One paginated session: a parent file and its continuation, each with a message
// and an image. The parent is referenced to its end. `late` names the ID only in
// the second record. A copy has the same bytes, but no ID in its file name.
const THREAD = uuid(4);
const CONTINUATION = uuid(5);
const FORK = uuid(6);
const PARENT_FILE = `rollout-2026-08-01T10-00-00-${THREAD}.jsonl`;
const CONTINUATION_FILE = `rollout-2026-08-01T11-00-00-${THREAD}_${CONTINUATION}.jsonl`;
const archivedSource = { folder: "archived_sessions" };
const ordered = (rows, start) => rows.map((row, index) => ({ ordinal: start + index, ...row }));
function parentSource({ late = true, text = "MARKER_PARENT.", ...extra } = {}) {
  const paginated = { history_mode: "paginated" };
  return { file: PARENT_FILE, rows: ordered([meta(late ? undefined : THREAD, START, paginated), meta(THREAD, START, paginated), message(text, START, [RED], "user")], 0), ...extra };
}
function continuationSource({ id = THREAD, late = false, cwd = PROJECT, text = "MARKER_CONTINUATION.", parent = parentSource(), ...extra } = {}) {
  const paginated = { cwd, history_mode: "paginated", history_base: { thread_id: THREAD, end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(jsonl(parent.rows)) } };
  return { file: CONTINUATION_FILE, rows: ordered([meta(late ? undefined : id, LATER, paginated), ...(late ? [meta(id, LATER, { cwd })] : []), message(text, LATER, [GRAY], "user")], 3), ...extra };
}
const copyOf = (source, file, extra) => ({ ...source, file, folder: undefined, ...extra });
const place = ({ file, folder = "sessions" }, suffix) => `${folder}/${file}${suffix}`;
const count = (text, part) => text.split(part).length - 1;

// `relations` lists every physical source as [source, relation, records, canonical source].
async function checkChain(result, { relations, parent, sources, suffix, complete, label }, key = THREAD) {
  const root = result.outputDirectory;
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
  const assets = JSON.parse(await fs.readFile(result.assetManifestPath, "utf8"));
  const row = manifest.sessions.find((session) => session.session_id === key);
  const { coverage } = manifest;
  const pathById = new Map(coverage.physical_sources.map((source) => [source.source_id, `${source.source_root}/${source.source_relative_path}`]));
  const actual = coverage.physical_sources.flatMap((source) => source.usages.filter((usage) => usage.logical_thread_id === key).map((usage) => [
    pathById.get(source.source_id), usage.relation_status, usage.read_ranges.reduce((sum, range) => sum + range.record_count, 0), pathById.get(usage.canonical_source_id) || null,
  ]));
  const expected = relations.map(([source, relation, records, canonical]) => [place(source, suffix), relation, records, canonical ? place(canonical, suffix) : null]);
  assert.deepEqual(actual.sort(), expected.sort(), `${label}: physical sources`);
  const thread = coverage.logical_threads.find((entry) => entry.session_id === key);
  assert.equal(thread.physical_source_ids.length, relations.length, label);
  assert.equal(thread.outer_records.total, relations.reduce((sum, [, , records]) => sum + records, 0), `${label}: outer records`);
  assert.equal(thread.reconstruction.status, "CHAIN_VALID", label);

  const [selected] = relations.find(([, relation]) => relation === "CANONICAL_SOURCE");
  assert.equal(`${row.source_root}/${row.source_relative_path}`, place(selected, suffix), label);
  const parentBytes = Buffer.from(jsonl(parent.rows));
  const closure = manifest.history_reference_closure.filter((entry) => entry.session_id === key);
  assert.deepEqual(closure.map(({ segments }) => segments.map((segment) => [segment.rollout_id, segment.thread_id, `${segment.source_root}/${segment.source_relative_path}`, segment.end_ordinal_exclusive, segment.end_byte_offset, segment.prefix_sha256])),
    [[[THREAD, THREAD, place(parent, suffix), 3, parentBytes.length, sha256(parentBytes)]]], `${label}: history closure`);
  const [segment] = closure[0].segments;
  if (complete) {
    assert.ok((await fs.readFile(path.join(root, row.raw_export_file))).equals(sources.get(selected.file + suffix)), `${label}: Raw is byte-identical`);
    if (segment.snapshot_kind === "DERIVED_EXACT_PREFIX") assert.ok((await fs.readFile(path.join(root, segment.snapshot_file))).equals(parentBytes), `${label}: stored prefix`);
    else assert.equal(segment.snapshot_kind, "SELECTED_FULL_SOURCE", label);
  } else assert.equal(segment.snapshot_kind, "NOT_INCLUDED", label);
  const uses = assets.assets.flatMap((asset) => asset.uses.filter((use) => use.session_id === key).map(() => asset.sha256));
  assert.deepEqual(uses.sort(), [RED, GRAY].map((image) => sha256(Buffer.from(image, "base64"))).sort(), `${label}: every image once`);
  if (manifest.formats.markdown === true) {
    const markdown = await fs.readFile(path.join(root, row.markdown_file), "utf8");
    for (const text of ["MARKER_PARENT.", "MARKER_CONTINUATION."]) assert.equal(count(markdown, text), 1, `${label}: ${text}`);
  }
  return manifest;
}

async function exportsChain(files, compressed, relations, parent) {
  const suffix = compressed ? ".zst" : "";
  const home = await createHome(files, { compressed });
  try {
    await inEverySelection(home.codexHome, home.temp, async (options, { label, complete }) => {
      const manifest = await checkChain(await exportArchive(options), { relations, parent, sources: home.sources, suffix, complete, label });
      assert.equal(manifest.sessions.length, 1, label);
      assert.equal(manifest.coverage.physical_sources.length, files.length, label);
    });
  } finally { await home.cleanup(); }
}

for (const compressed of FORMS) {
  const kind = compressed ? "compressed" : "plain";
  for (const late of [true, false]) {
    for (const [name, ofParent, ofCopy] of [["all files active", {}, {}], ["parent archived", archivedSource, {}], ["copy archived", {}, archivedSource]]) {
      test(`copied parent of a continuation, ${kind}: ${late ? "late" : "early"} ID, ${name}`, async () => {
        const parent = parentSource({ late, ...ofParent });
        const copy = copyOf(parent, "rollout-parent-copy.jsonl", ofCopy);
        const continuation = continuationSource({ parent });
        await exportsChain([parent, copy, continuation], compressed, [[parent, "REFERENCED_SOURCE", 3], [copy, "IDENTICAL_DUPLICATE_SOURCE", 3, parent], [continuation, "CANONICAL_SOURCE", 2]], parent);
      });
    }
  }

  test(`copied parent of a fork, ${kind}: the copy counts for both sessions`, async () => {
    const parent = parentSource();
    const copy = copyOf(parent, "rollout-parent-copy.jsonl");
    const fork = continuationSource({ id: FORK, parent, file: `rollout-2026-08-01T11-00-00-${FORK}.jsonl` });
    const suffix = compressed ? ".zst" : "";
    const home = await createHome([parent, copy, fork], { compressed });
    try {
      await inEverySelection(home.codexHome, home.temp, async (options, { label, complete }) => {
        const relations = [[parent, "REFERENCED_SOURCE", 3], [copy, "IDENTICAL_DUPLICATE_SOURCE", 3, parent], [fork, "CANONICAL_SOURCE", 2]];
        const { sessions: rows, coverage } = await checkChain(await exportArchive(options), { relations, parent, sources: home.sources, suffix, complete, label }, FORK);
        assert.deepEqual(rows.map((row) => row.session_id).sort(), [THREAD, FORK], label);
        assert.equal(coverage.logical_threads.find((entry) => entry.session_id === THREAD).outer_records.total, 6, label);
        assert.equal(coverage.physical_sources.length, 3, label);
      });
    } finally { await home.cleanup(); }
  });

  test(`copied parent of a continuation, ${kind}: different content stays a conflict`, async () => {
    for (const late of [true, false]) {
      const parent = parentSource({ late });
      await refusesEverywhere([parent, parentSource({ late, text: "MARKER_OTHER.", file: "rollout-parent-copy.jsonl" }), continuationSource({ parent })], compressed);
    }
  });

  test(`copied parent of a continuation, ${kind}: a continuation outside the project is not taken over`, async () => {
    const parent = parentSource();
    const home = await createHome([parent, copyOf(parent, "rollout-parent-copy.jsonl"), continuationSource({ parent, cwd: OTHER })], { compressed });
    try {
      await inEverySelection(home.codexHome, home.temp, async (options, { label }) => {
        if (options.scope === "all") return assert.equal((await exportArchive(options)).rows.length, 1, label);
        await assert.rejects(exportArchive(options), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" }, label);
        assert.deepEqual(await fs.readdir(options.outputDirectory), [], `${label}: no archive is written`);
      });
    } finally { await home.cleanup(); }
  });

  // Only a file name gives the rollout ID that a continuation needs.
  for (const [name, ofContinuation, ofCopy] of [["without a copy", {}, null], ["copy archived", {}, archivedSource], ["original archived", archivedSource, {}], ["both active", {}, {}]]) {
    test(`copied continuation, ${kind}: ${name}`, async () => {
      for (const late of [false, true]) {
        const parent = parentSource({ late: false });
        const continuation = continuationSource({ parent, late, ...ofContinuation });
        const copy = ofCopy && copyOf(continuation, "rollout-z-copy.jsonl", ofCopy);
        const records = late ? 3 : 2;
        await exportsChain([parent, continuation, ...(copy ? [copy] : [])], compressed, [[parent, "REFERENCED_SOURCE", 3], [continuation, "CANONICAL_SOURCE", records], ...(copy ? [[copy, "IDENTICAL_DUPLICATE_SOURCE", records, continuation]] : [])], parent);
      }
    });
  }

  test(`copied continuation, ${kind}: no file with a rollout ID, or different content, stops the export`, async () => {
    const parent = parentSource({ late: false });
    const home = await createHome([parent, continuationSource({ parent, file: "rollout-z-copy.jsonl" })], { compressed });
    try {
      await inEverySelection(home.codexHome, home.temp, async (options, { label }) => {
        await assert.rejects(exportArchive(options), { code: "HISTORY_ROLLOUT_ID_INVALID" }, label);
        assert.deepEqual(await fs.readdir(options.outputDirectory), [], `${label}: no archive is written`);
      });
    } finally { await home.cleanup(); }
    await refusesEverywhere([parent, continuationSource({ parent }), continuationSource({ parent, text: "MARKER_OTHER.", file: "rollout-z-copy.jsonl" })], compressed);
  });
}

test("a damaged source stops every export, whether or not its ID is known", async () => {
  for (const damaged of [relationFile("a", ["late"]), relationFile("a", []), relationFile("a", ["early"], { first: null })]) {
    const home = await createHome([damaged, relationFile("b", ["other"])]);
    const file = path.join(home.codexHome, "sessions", damaged.file);
    await fs.appendFile(file, "{\"type\":\"broken\"\n{}\n");
    try {
      await inEverySelection(home.codexHome, home.temp, async (options, { label }) => {
        await assert.rejects(exportArchive(options), (error) => ["SESSION_JSONL_INVALID", "SOURCE_SNAPSHOT_FAILED"].includes(error?.code), label);
        const left = await fs.readdir(options.outputDirectory);
        assert.equal(left.includes("manifest.json"), false, label);
        assert.ok(left.length === 0 || left.includes(INCOMPLETE_MARKER_NAME), `${label}: the rest is marked as incomplete`);
      });
    } finally { await home.cleanup(); }
  }
});

test("a late ID is not selectable and is compared only for selected sessions", async () => {
  const late = relationFile("a", ["late"]);
  const home = await createHome([late]);
  try {
    for (const id of ["late", keyForFile(late.file)]) {
      await assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), scope: "sessions", sessionIds: [id] }), { code: "NO_SESSION_MATCH" });
    }
  } finally { await home.cleanup(); }
});

// Lists which files are streamed, and whether only to hash their bytes. The
// bounded read of the first record opens the file directly and is not listed.
async function recordStreams(run) {
  const streams = [];
  const original = nodeFs.createReadStream;
  nodeFs.createReadStream = (file, options) => {
    const hashing = /\bsha256File\b/.test(new Error().stack);
    if (/rollout-[^/\\]*$/.test(String(file))) streams.push(`${hashing ? "hash" : "content"} ${path.basename(file)}`);
    return original(file, options);
  };
  try { await run(streams); } finally { nodeFs.createReadStream = original; }
  return streams;
}

test("choosing a project reads no session content, and an export reads only the chosen project's", async () => {
  const foreign = ["c", "d"].map((letter) => ({ ...relationFile(letter, [], { first: meta(undefined, START, { cwd: OTHER }) }), cwd: OTHER }));
  const own = [relationFile("a", ["late-a"]), relationFile("b", [])];
  const home = await createHome([...own, ...foreign]);
  try {
    const sessionsRoot = path.join(home.codexHome, "sessions");
    const entries = [];
    const hashes = [...own, ...foreign].map(({ file }) => `hash ${file}`);
    const picker = await recordStreams(async () => {
      for (const { file } of [...own, ...foreign]) entries.push({ ...await readSessionDiscoveryMeta(path.join(sessionsRoot, file)), storage: "active", sourceRootPath: sessionsRoot });
      await summarizeRecordedSources(entries);
    });
    assert.deepEqual(picker.sort(), hashes, "files with equal first records are hashed once, nothing else is read");

    let beforeChoice;
    const all = await recordStreams(async (streams) => {
      const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), scope: "recorded-project", onSelectRecordedProject: () => { beforeChoice = [...streams]; return PROJECT; } });
      assert.equal(result.rows.length, 2);
    });
    assert.deepEqual(beforeChoice.sort(), hashes);
    for (const { file } of foreign) assert.deepEqual(all.filter((entry) => entry.endsWith(file)), [`hash ${file}`], "another project's session is not parsed");
    for (const { file } of own) assert.ok(all.includes(`content ${file}`));
  } finally { await home.cleanup(); }
});

test("comparing an identical copy hashes foreign files, but does not parse them", async () => {
  const first = meta(undefined, START);
  const rows = [first, meta(uuid(1), START), message("TEXT.", START)];
  // Same ID as the selected session, but recorded for another project.
  const foreign = { file: uuidFile(1), rows: [meta(undefined, START, { cwd: OTHER }), message("OTHER.", START)] };
  const home = await createHome([{ file: "rollout-a.jsonl", rows }, foreign]);
  try {
    const streams = await recordStreams(() => assert.rejects(exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), workspacePath: PROJECT }), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" }));
    assert.deepEqual(streams.filter((entry) => entry.endsWith(foreign.file)), [`hash ${foreign.file}`]);
  } finally { await home.cleanup(); }
});

test("version 1 archives from before and after source_session_id are both accepted", async () => {
  const only = (id) => [{ file: "rollout-only.jsonl", rows: [meta(id, START), message("TEXT.", START)] }];
  for (const [list, replaceable] of [[sessions().filter(({ name }) => ["regular", "filename-only"].includes(name)), true], [only(" padded "), false], [only(undefined), false]]) {
    const home = await createHome(list);
    try {
      const options = { codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), exportProfile: "complete", scope: "all" };
      const { manifestPath } = await exportArchive(options);
      const current = await fs.readFile(manifestPath, "utf8");
      await exportArchive(options);
      assert.equal(await fs.readFile(manifestPath, "utf8"), current, "a current archive can be repeated");

      // Earlier exports wrote the recorded ID itself as session_id and had no source_session_id.
      const manifest = JSON.parse(current);
      assert.equal(manifest.archive_format_version, 1);
      for (const row of manifest.sessions) {
        if (!Object.hasOwn(row, "source_session_id")) continue;
        const { session_id: key, source_session_id: recorded } = row;
        delete row.source_session_id;
        for (const entry of [row, ...manifest.session_model_histories, ...manifest.coverage.logical_threads]) if (entry.session_id === key) entry.session_id = recorded;
      }
      const earlier = `${JSON.stringify(manifest, null, 2)}\n`;
      assert.equal(earlier === current, replaceable, "regular sessions have the same manifest as before");
      await fs.writeFile(manifestPath, earlier);
      // The earlier manifest is valid. Other bytes are never overwritten, whatever changed.
      if (replaceable) await exportArchive(options);
      else await assert.rejects(exportArchive(options), { code: "EXPORT_DESTINATION_COLLISION" });
      assert.equal(await fs.readFile(manifestPath, "utf8"), earlier);
    } finally { await home.cleanup(); }
  }
});
