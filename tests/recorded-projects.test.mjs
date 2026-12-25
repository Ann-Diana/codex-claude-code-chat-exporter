import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsCore from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { exportArchive, readSessionIndex, preflightRetryBase, readSessionDiscoveryMeta, recordedPathIdentity, sameRecordedPathIdentity, selectionStatesByFile } from "../bin/export-codex-project-chats.mjs";

const execute = promisify(execFile);
const oldPath = process.platform === "win32" ? "C:\\synthetic\\old-project" : "/synthetic/old-project";
const childPath = process.platform === "win32" ? `${oldPath}\\child` : `${oldPath}/child`;
const renamedPath = process.platform === "win32" ? "C:\\synthetic\\renamed" : "/synthetic/renamed";

test("POSIX separators preserve literal backslashes even for foreign recorded paths", () => {
  assert.notEqual(recordedPathIdentity("/synthetic/a", "posix"), recordedPathIdentity("/synthetic/a\\", "posix"));
  assert.equal(recordedPathIdentity("/synthetic/a\\/", "posix"), "/synthetic/a\\");
});

test("Windows workspace identities normalize only semantically equivalent absolute paths", () => {
  const canonical = "C:\\Users\\Example\\Project";
  const variants = [
    "c:\\users\\example\\project",
    "C:/Users/Example/Project",
    "C:\\Users\\Example\\Project\\",
    "\\\\?\\C:\\Users\\Example\\Project",
  ];
  const expectedIdentity = recordedPathIdentity(canonical, "win32");
  for (const variant of variants) {
    assert.equal(recordedPathIdentity(variant, "win32"), expectedIdentity);
    assert.equal(sameRecordedPathIdentity(canonical, variant, "win32"), true);
  }
  assert.equal(sameRecordedPathIdentity(canonical, `${canonical}-other`, "win32"), false);
  assert.equal(sameRecordedPathIdentity(canonical, "Project", "win32"), false, "relative or basename-only values must not become exact matches");
  assert.equal(recordedPathIdentity("\\Users\\Example\\Project", "win32"), "", "drive-relative rooted paths are not fully qualified recorded paths");
  assert.equal(sameRecordedPathIdentity(canonical, "\\\\.\\C:\\Users\\Example\\Project", "win32"), false, "device paths must not alias ordinary drive paths");
  assert.equal(sameRecordedPathIdentity("\\\\Server\\Share\\Project", "\\\\?\\UNC\\server\\share\\project\\", "win32"), true, "equivalent local UNC namespace spelling is normalized");
});

async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recorded-projects-")));
  const codexHome = path.join(temp, "source");
  await fs.mkdir(path.join(codexHome, "sessions"), { recursive: true });
  await fs.mkdir(path.join(codexHome, "archived_sessions"));
  let oldBytes = 0;
  for (const [i, cwd] of [oldPath, oldPath, childPath, `${oldPath}-other`].entries()) {
    const rows = [
      { type: "session_meta", timestamp: "2026-08-01T10:00:00Z", payload: { id: `synthetic-${i}`, cwd, timestamp: "2026-08-01T10:00:00Z" } },
      { type: "response_item", timestamp: "2026-08-02T10:00:00Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic." }] } },
    ];
    const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await fs.writeFile(path.join(codexHome, "sessions", `rollout-${i}.jsonl`), bytes);
    if (i < 2) oldBytes += bytes.length;
    if (i === 0) await fs.writeFile(path.join(codexHome, "archived_sessions", "rollout-duplicate.jsonl"), bytes);
  }
  return { temp, codexHome, oldBytes };
}

test("recorded-project recovery uses one inventory, exact cwd and bounded metadata for every profile", async () => {
  const { temp, codexHome, oldBytes } = await fixture();
  try {
    for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
      let calls = 0;
      const diagnostics = [];
      const outputDirectory = path.join(temp, exportProfile);
      const result = await exportArchive({ codexHome, outputDirectory, scope: "project", workspacePath: renamedPath, exportProfile,
        onDiagnostic: e => diagnostics.push(e),
        onSelectRecordedProject: async ({ projects, reason }) => {
          calls++;
          assert.equal(reason, "no-match");
          assert.equal(projects.length, 3);
          assert.ok(Object.isFrozen(projects) && projects.every(Object.isFrozen));
          const { sourceFingerprint, ...summary } = projects.find(p => p.cwd === oldPath);
          assert.equal(sourceFingerprint.length, 64);
          assert.deepEqual(summary, {
            cwd: oldPath,
            recordedPaths: [oldPath],
            sessionCount: 2,
            activeSessionCount: 2,
            archivedSessionCount: 0,
            sourceBytes: oldBytes,
            firstSessionAt: "2026-08-01T10:00:00.000Z",
            lastSessionAt: "2026-08-01T10:00:00.000Z",
          });
          assert.ok(projects.every(p => Object.keys(p).length === 9));
          return oldPath;
        },
      });
      assert.equal(calls, 1);
      assert.equal(result.exportedSessionCount, 2);
      const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
      assert.ok(manifest.sessions.every(s => s.cwd === oldPath || s.project === oldPath));
      assert.equal(diagnostics.filter(e => e.event === "routing_start").length, 1);
      assert.equal(diagnostics.filter(e => e.event === "routing_metadata_end").length, 5);
      assert.equal(diagnostics.filter(e => e.event === "discovery_start").length, 1);
    }
    const direct = await exportArchive({ codexHome, outputDirectory: path.join(temp, "direct"), scope: "recorded-project", recordedProjectPath: oldPath });
    assert.equal(direct.exportedSessionCount, 2);
    let workspacePickerCalls = 0;
    const workspaceDiagnostics = [];
    const workspace = await exportArchive({ codexHome, outputDirectory: path.join(temp, "workspace"), scope: "project", workspacePath: oldPath,
      onDiagnostic: event => workspaceDiagnostics.push(event),
      onSelectRecordedProject: () => { workspacePickerCalls += 1; return `${oldPath}-other`; },
    });
    assert.equal(workspace.exportedSessionCount, 2, "workspace selection must not silently include child paths");
    assert.equal(workspacePickerCalls, 0, "a matching Current Workspace must not enter the historical project picker");
    assert.ok(workspaceDiagnostics.filter(event => event.event === "routing_metadata_end").every(event => event.metadata_bytes_read <= 16 * 1024 * 1024 + 64 * 1024 + 4095));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("Current Workspace uses Windows path identity without entering historical fallback", { skip: process.platform !== "win32" }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recorded-windows-identity-")));
  const codexHome = path.join(temp, "source");
  const sessions = path.join(codexHome, "sessions");
  const recorded = "C:\\Users\\Example\\Project";
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "rollout-windows.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "windows-path", cwd: recorded, timestamp: "2026-08-01T10:00:00Z" } })}\n`);
  try {
    for (const [index, workspacePath] of ["c:\\users\\example\\project", "C:/Users/Example/Project/", "\\\\?\\C:\\Users\\Example\\Project"].entries()) {
      let pickerCalls = 0;
      const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, `output-${index}`), scope: "project", workspacePath,
        onSelectRecordedProject: () => { pickerCalls += 1; return recorded; },
      });
      assert.equal(result.exportedSessionCount, 1);
      assert.equal(pickerCalls, 0);
    }
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, "sibling"), scope: "project", workspacePath: `${recorded}-other` }), error => error.code === "NO_PROJECT_MATCH");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("recorded-project inventory groups Windows spelling variants while preserving every stored path", { skip: process.platform !== "win32" }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recorded-windows-variants-")));
  const codexHome = path.join(temp, "source");
  const sessions = path.join(codexHome, "sessions");
  const variants = ["C:\\Users\\Example\\Historical", "c:/users/example/historical/"];
  await fs.mkdir(sessions, { recursive: true });
  try {
    for (let index = 0; index < variants.length; index += 1) {
      const timestamp = `2026-08-0${index + 1}T10:00:00Z`;
      await fs.writeFile(path.join(sessions, `rollout-variant-${index}.jsonl`), `${JSON.stringify({ type: "session_meta", timestamp, payload: { id: `variant-${index}`, cwd: variants[index], timestamp } })}\n`);
    }
    let inventory;
    const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, "output"), scope: "recorded-project", onSelectRecordedProject: ({ projects }) => {
      inventory = projects;
      return projects[0].cwd;
    } });
    assert.equal(result.exportedSessionCount, 2);
    assert.equal(inventory.length, 1);
    assert.deepEqual([...inventory[0].recordedPaths].sort(), [...variants].sort());
    assert.equal(inventory[0].firstSessionAt, "2026-08-01T10:00:00.000Z");
    assert.equal(inventory[0].lastSessionAt, "2026-08-02T10:00:00.000Z");
    assert.equal(inventory[0].sessionCount, 2);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("POSIX recorded paths remain case-sensitive", () => {
  assert.equal(sameRecordedPathIdentity("/Synthetic/Project", "/synthetic/project", "linux"), false);
  assert.equal(sameRecordedPathIdentity("/Synthetic/Project/", "/Synthetic/Project", "linux"), true);
});

test("recorded selection fails closed on cancellation, fabricated paths and absent choices", async () => {
  const { temp, codexHome } = await fixture();
  try {
    for (const [i, choice] of [null, undefined, "old-project", "../old-project", {}, "/synthetic/missing"].entries()) {
      const outputDirectory = path.join(temp, `cancel-${i}`);
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory, scope: "recorded-project", onSelectRecordedProject: ({ reason }) => {
        assert.equal(reason, "requested"); return choice;
      } }), error => error.code === (choice == null ? "EXPORT_CANCELLED" : "INVALID_PROJECT_SELECTION"));
      assert.deepEqual(await fs.readdir(outputDirectory), [], "no export or temporary files before explicit selection");
    }
    await assert.rejects(() => exportArchive({ scope: "recorded-project" }), e => e.code === "INVALID_PROJECT_SELECTION");
    await assert.rejects(() => exportArchive({ scope: "other" }), e => e.code === "INVALID_EXPORT_SCOPE");
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, "missing"), scope: "project", workspacePath: "/synthetic/new" }), e => e.code === "NO_PROJECT_MATCH" && e.message.startsWith("No sessions were recorded for the current workspace path."));
    const outputDirectory = path.join(temp, "cli");
    await execute(process.execPath, [path.resolve("bin/export-codex-project-chats.mjs"), "--codex-home", codexHome, "--out", outputDirectory, "--recorded-project", oldPath]);
    assert.equal(JSON.parse(await fs.readFile(path.join(outputDirectory, "manifest.json"), "utf8")).sessions.length, 2);
    for (const args of [["--recorded-project"], ["--all", "--recorded-project", oldPath], ["--project", "old", "--recorded-project", oldPath]]) {
      await assert.rejects(() => execute(process.execPath, [path.resolve("bin/export-codex-project-chats.mjs"), ...args]), e => e.code === 2);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("source changes while the historical-path dialog is open cannot change the authorized project", async () => {
  for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
    const { temp, codexHome } = await fixture();
    try {
      const outputDirectory = path.join(temp, "changed");
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory, scope: "recorded-project", exportProfile,
        onSelectRecordedProject: async () => {
          const changedPath = process.platform === "win32" ? "C:\\synthetic\\not-selected" : "/synthetic/not-selected";
          await fs.appendFile(path.join(codexHome, "sessions", "rollout-0.jsonl"), JSON.stringify({ type: "turn_context", payload: { cwd: changedPath } }) + "\n");
          return oldPath;
        },
      }), e => e.code === "SOURCE_CHANGED_DURING_EXPORT");
      await assert.rejects(() => fs.stat(path.join(outputDirectory, "manifest.json")), e => e.code === "ENOENT");
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
});

test("recorded inventory compares actual instants and ignores malformed event dates in every profile", async () => {
  const { temp, codexHome } = await fixture();
  try {
    const rows = [
      { type: "session_meta", timestamp: "2026-08-02T09:30:00-02:00", payload: { id: "synthetic-date", cwd: oldPath, timestamp: "2026-08-02T09:30:00-02:00" } },
      { type: "event_msg", timestamp: "not-a-date", payload: { type: "synthetic" } },
    ];
    await fs.writeFile(path.join(codexHome, "sessions", "rollout-date.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, `dates-${exportProfile}`), scope: "recorded-project", exportProfile,
        onSelectRecordedProject: ({ projects }) => {
          const project = projects.find(entry => entry.cwd === oldPath);
          assert.equal(project.firstSessionAt, "2026-08-01T10:00:00.000Z");
          assert.equal(project.lastSessionAt, "2026-08-02T11:30:00.000Z");
          return null;
        },
      }), error => error.code === "EXPORT_CANCELLED");
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("first-record discovery is bounded, ignores conversation bytes and aborts before a full scan", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recorded-discovery-")));
  const codexHome = path.join(temp, "source");
  const sessions = path.join(codexHome, "sessions");
  const outputDirectory = path.join(temp, "output");
  await fs.mkdir(sessions, { recursive: true });
  try {
    const metadata = { type: "session_meta", timestamp: "2026-08-01T10:00:00Z", payload: { id: "bounded", cwd: oldPath, timestamp: "2026-08-01T10:00:00Z", thread_source: "user", parent_thread_id: "parent", forked_from_id: "fork-origin" } };
    const tail = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(8 * 1024 * 1024) }] } });
    const source = path.join(sessions, "rollout-bounded.jsonl");
    await fs.writeFile(source, `${JSON.stringify(metadata)}\n${tail}\n`);
    const discovered = await readSessionDiscoveryMeta(source);
    assert.equal(discovered.cwd, oldPath);
    assert.equal(discovered.parentThreadId, "parent");
    assert.equal(discovered.forkedFromId, "fork-origin");
    assert.ok(discovered.discoverySnapshot.bytesRead <= Buffer.byteLength(JSON.stringify(metadata)) + 4096, "discovery must not scan the large conversation record beyond bounded stream over-read");

    const conversationFirst = path.join(sessions, "rollout-conversation-first.jsonl");
    await fs.writeFile(conversationFirst, `${tail}\n${JSON.stringify(metadata)}\n`);
    const ignored = await readSessionDiscoveryMeta(conversationFirst);
    assert.equal(ignored.cwd, "");
    assert.ok(ignored.discoverySnapshot.bytesRead <= 64, "a first conversation record must stop as soon as its non-metadata type is known");

    const probes = path.join(temp, "first-record-probes");
    await fs.mkdir(probes);
    const reorderedMetadata = path.join(probes, "reordered.jsonl");
    await fs.writeFile(reorderedMetadata, `${JSON.stringify({ timestamp: metadata.timestamp, payload: metadata.payload, type: "session_meta" })}\n`);
    assert.equal((await readSessionDiscoveryMeta(reorderedMetadata)).cwd, oldPath, "structured probing must find a metadata type after earlier complete properties");
    const contextFirst = path.join(probes, "context.jsonl");
    await fs.writeFile(contextFirst, `${JSON.stringify({ payload: { cwd: oldPath }, type: "turn_context" })}\n`);
    assert.equal((await readSessionDiscoveryMeta(contextFirst)).cwd, oldPath, "a first-record turn_context is permitted metadata");
    const duplicateType = path.join(probes, "duplicate-type.jsonl");
    await fs.writeFile(duplicateType, `{"type":"session_meta","payload":{"cwd":"${oldPath}"},"type":"response_item"}\n`);
    assert.equal((await readSessionDiscoveryMeta(duplicateType)).cwd, "", "ambiguous duplicate top-level types must not authorize a project path");
    const duplicatePayload = path.join(probes, "duplicate-payload.jsonl");
    await fs.writeFile(duplicatePayload, `{"type":"session_meta","payload":{"cwd":"${oldPath}"},"payload":{"cwd":"/synthetic/other"}}\n`);
    assert.equal((await readSessionDiscoveryMeta(duplicatePayload)).cwd, "", "ambiguous duplicate payload objects must not authorize a project path");
    const delayedType = path.join(probes, "delayed-type.jsonl");
    await fs.writeFile(delayedType, `${JSON.stringify({ padding: "x".repeat(70 * 1024), type: "session_meta", payload: { cwd: oldPath } })}\n`);
    const delayed = await readSessionDiscoveryMeta(delayedType);
    assert.equal(delayed.cwd, "", "a type beyond the bounded prefix probe must not authorize a project path");
    assert.ok(delayed.discoverySnapshot.bytesRead <= 64 * 1024 + 64);
    const empty = path.join(probes, "empty.jsonl");
    await fs.writeFile(empty, "");
    assert.equal((await readSessionDiscoveryMeta(empty)).cwd, "", "an empty source remains unclassified rather than triggering content fallback");
    const longMetadata = path.join(probes, "long-metadata.jsonl");
    const longRecord = JSON.stringify({ type: "session_meta", payload: { id: "long-metadata", cwd: oldPath, timestamp: "2026-08-01T10:00:00Z", unrelated: "x".repeat(2 * 1024 * 1024) } });
    await fs.writeFile(longMetadata, `${longRecord}\n${tail}\n`);
    const longDiscovered = await readSessionDiscoveryMeta(longMetadata);
    assert.equal(longDiscovered.cwd, oldPath, "long first-record metadata must be projected without retaining the unrelated field");
    assert.equal(longDiscovered.discoverySnapshot.firstRecordSizeBytes, Buffer.byteLength(longRecord));
    assert.equal(longDiscovered.discoverySnapshot.firstRecordTruncated, false);
    assert.ok(longDiscovered.discoverySnapshot.bytesRead <= Buffer.byteLength(longRecord) + 4096 + 64, "discovery must stop after the long first metadata record and bounded stream over-read");
    const capped = await readSessionDiscoveryMeta(longMetadata, { maxRecordBytes: 1024 });
    assert.equal(capped.cwd, "", "metadata beyond the explicit first-record byte cap must fail closed");
    assert.equal(capped.discoverySnapshot.firstRecordTruncated, true);
    assert.equal(capped.discoverySnapshot.firstRecordSizeBytes, 1024);

    const midRecordController = new AbortController();
    let readCalls = 0;
    await assert.rejects(() => readSessionDiscoveryMeta(source, {
      abortSignal: midRecordController.signal,
      io: {
        open: async (...args) => {
          const handle = await fs.open(...args);
          return {
            read: async (...readArgs) => {
              const result = await handle.read(...readArgs);
              readCalls += 1;
              midRecordController.abort();
              return result;
            },
            close: () => handle.close(),
          };
        },
      },
    }), error => error.code === "EXPORT_CANCELLED");
    assert.equal(readCalls, 1, "cancellation must stop first-record discovery between streamed reads");

    const controller = new AbortController();
    const diagnostics = [];
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory, scope: "project", workspacePath: oldPath, abortSignal: controller.signal,
      onDiagnostic: event => {
        diagnostics.push(event);
        if (event.event === "routing_end") controller.abort();
      },
    }), error => error.code === "EXPORT_CANCELLED");
    const metadataDiagnostics = diagnostics.filter(event => event.event === "routing_metadata_end");
    assert.equal(metadataDiagnostics.length, 2);
    assert.ok(metadataDiagnostics.every(event => event.metadata_bytes_read <= Buffer.byteLength(JSON.stringify(metadata)) + 4096));
    assert.equal(await fs.stat(source).then(stat => stat.size), Buffer.byteLength(`${JSON.stringify(metadata)}\n${tail}\n`));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

async function writeCanonicalGroupingFixture(codexHome, recordedPaths) {
  const sessions = path.join(codexHome, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const sources = [];
  for (let index = 0; index < recordedPaths.length; index += 1) {
    const recordedPath = recordedPaths[index];
    const day = String(index + 1).padStart(2, "0");
    const timestamp = `2026-08-${day}T10:00:00.000Z`;
    const id = `canonical-group-${index + 1}`;
    const records = [
      { type: "session_meta", timestamp, payload: { id, ...(recordedPath === undefined ? {} : { cwd: recordedPath }), timestamp, source: "vscode", thread_source: "user" } },
      { type: "turn_context", timestamp: `2026-08-${day}T10:00:01.000Z`, payload: { ...(recordedPath === undefined ? {} : { cwd: recordedPath }), model: "gpt-5.5", turn_id: `turn-${index + 1}` } },
      { type: "response_item", timestamp: `2026-08-${day}T10:00:02.000Z`, payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Synthetic grouping request ${index + 1}.` }], internal_chat_message_metadata_passthrough: { turn_id: `turn-${index + 1}` } } },
      { type: "response_item", timestamp: `2026-08-${day}T10:00:03.000Z`, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Synthetic grouping response ${index + 1}.` }] } },
    ];
    const source = path.join(sessions, `rollout-${day}-${id}.jsonl`);
    await fs.writeFile(source, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
    sources.push(source);
  }
  return sources;
}

function referencedProjectDirectory(relativePath) {
  const parts = String(relativePath || "").replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.length >= 3 ? parts[1] : "";
}

async function assertCanonicalGroupingExport({ outputDirectory, result, expectedProjects, expectedRawProjects }) {
  assert.equal(result.exportedProjectCount, expectedProjects);
  const manifest = JSON.parse(await fs.readFile(path.join(outputDirectory, "manifest.json"), "utf8"));
  assert.equal(manifest.archive_format_version, 1);
  assert.deepEqual(new Set(manifest.sessions.map((session) => session.project)), new Set(expectedRawProjects));
  if (expectedProjects === 1) assert.equal(new Set(manifest.sessions.map((session) => session.project_name)).size, 1);
  const projectDirectories = new Set();
  for (const session of manifest.sessions) {
    for (const field of ["markdown_file", "raw_export_file", "docx_file", "pdf_file"]) {
      if (session[field]) projectDirectories.add(referencedProjectDirectory(session[field]));
    }
    if (session.raw_export_file) {
      assert.deepEqual(await fs.readFile(path.join(outputDirectory, session.raw_export_file)), await fs.readFile(session.source_jsonl), "Raw JSONL must remain byte-identical");
    }
  }
  if (expectedProjects === 1) assert.equal(projectDirectories.size, 1, "every output format must use one logical project directory");
  const summary = await fs.readFile(path.join(outputDirectory, "README.txt"), "utf8");
  const projectLines = summary.slice(summary.indexOf("Projects:\n") + "Projects:\n".length, summary.indexOf("\n\nNotes:")).split("\n").filter(Boolean);
  assert.equal(projectLines.length, expectedProjects, "README project summary must use logical identities");
  return manifest;
}

test("canonical Windows project identity governs routing, every format, manifests and completion counts", { skip: process.platform !== "win32", timeout: 120_000 }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "canonical-project-grouping-")));
  const codexHome = path.join(temp, "source");
  const variants = ["C:\\Demo\\Moved-Project", "c:\\Demo\\Moved-Project\\", "C:/Demo/Moved-Project"];
  const sources = await writeCanonicalGroupingFixture(codexHome, variants);
  const sourceHashesBefore = await Promise.all(sources.map((file) => fs.readFile(file).then((bytes) => createHash("sha256").update(bytes).digest("hex"))));
  try {
    const primaryOutput = path.join(temp, "primary");
    const primary = await exportArchive({
      codexHome,
      outputDirectory: primaryOutput,
      scope: "recorded-project",
      exportProfile: "complete",
      pathStyle: "readable",
      documentFormats: ["docx", "pdf"],
      onSelectRecordedProject: ({ projects, reason }) => {
        assert.equal(reason, "requested");
        assert.equal(projects.length, 1);
        assert.deepEqual(new Set(projects[0].recordedPaths), new Set(variants));
        return projects[0].cwd;
      },
    });
    const primaryManifest = await assertCanonicalGroupingExport({ outputDirectory: primaryOutput, result: primary, expectedProjects: 1, expectedRawProjects: variants });
    assert.equal(primary.exportedSessionCount, 3);
    assert.ok(primaryManifest.sessions.every((session) => session.markdown_file && session.docx_file && session.pdf_file && session.raw_export_file));
    const indexMarkdown = await fs.readFile(path.join(primaryOutput, "index.md"), "utf8");
    const indexHtml = await fs.readFile(path.join(primaryOutput, "index.html"), "utf8");
    assert.ok(primaryManifest.sessions.every((session) => indexMarkdown.includes(session.markdown_file.replaceAll("\\", "/"))));
    assert.ok(primaryManifest.sessions.every((session) => indexHtml.includes(session.docx_file.replaceAll("\\", "/")) && indexHtml.includes(session.pdf_file.replaceAll("\\", "/"))));

    const workspaceOutput = path.join(temp, "workspace");
    const workspace = await exportArchive({ codexHome, outputDirectory: workspaceOutput, scope: "project", workspacePath: "\\\\?\\C:\\Demo\\Moved-Project\\", exportProfile: "readable" });
    await assertCanonicalGroupingExport({ outputDirectory: workspaceOutput, result: workspace, expectedProjects: 1, expectedRawProjects: variants });

    const cliRecorded = path.join(temp, "cli-recorded");
    const recordedResult = await execute(process.execPath, [path.resolve("bin/export-codex-project-chats.mjs"), "--codex-home", codexHome, "--out", cliRecorded, "--recorded-project", "c:/demo/moved-project/", "--profile", "readable", "--format", "docx,pdf", "--report-format", "json"], { windowsHide: true });
    assert.equal(JSON.parse(recordedResult.stdout).exported_project_count, 1);
    await assertCanonicalGroupingExport({ outputDirectory: cliRecorded, result: { exportedProjectCount: 1 }, expectedProjects: 1, expectedRawProjects: variants });

    const cliAll = path.join(temp, "cli-all");
    const allResult = await execute(process.execPath, [path.resolve("bin/export-codex-project-chats.mjs"), "--codex-home", codexHome, "--out", cliAll, "--all", "--profile", "source-snapshots", "--report-format", "json"], { windowsHide: true });
    assert.equal(JSON.parse(allResult.stdout).exported_project_count, 1);
    await assertCanonicalGroupingExport({ outputDirectory: cliAll, result: { exportedProjectCount: 1 }, expectedProjects: 1, expectedRawProjects: variants });

    for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
      for (const pathStyle of ["short", "readable"]) {
        for (const documentFormats of [[], ["docx"], ["pdf"], ["docx", "pdf"]]) {
          const suffix = documentFormats.length ? documentFormats.join("-") : "standard";
          const outputDirectory = path.join(temp, `matrix-${exportProfile}-${pathStyle}-${suffix}`);
          const result = await exportArchive({ codexHome, outputDirectory, scope: "all", exportProfile, pathStyle, documentFormats });
          const manifest = await assertCanonicalGroupingExport({ outputDirectory, result, expectedProjects: 1, expectedRawProjects: variants });
          assert.ok(manifest.sessions.every((session) => Boolean(session.docx_file) === documentFormats.includes("docx")));
          assert.ok(manifest.sessions.every((session) => Boolean(session.pdf_file) === documentFormats.includes("pdf")));
        }
      }
    }

    const deterministicA = path.join(temp, "deterministic-a");
    const deterministicB = path.join(temp, "deterministic-b");
    await exportArchive({ codexHome, outputDirectory: deterministicA, scope: "all", exportProfile: "readable", pathStyle: "readable", documentFormats: ["docx", "pdf"] });
    await exportArchive({ codexHome, outputDirectory: deterministicB, scope: "all", exportProfile: "readable", pathStyle: "readable", documentFormats: ["docx", "pdf"] });
    for (const relative of (await fs.readdir(path.join(deterministicA, "docx", "moved-project"))).map((name) => `docx/moved-project/${name}`)) {
      assert.deepEqual(await fs.readFile(path.join(deterministicA, relative)), await fs.readFile(path.join(deterministicB, relative)), `DOCX must be deterministic: ${relative}`);
    }
    for (const relative of (await fs.readdir(path.join(deterministicA, "pdf", "moved-project"))).map((name) => `pdf/moved-project/${name}`)) {
      assert.deepEqual(await fs.readFile(path.join(deterministicA, relative)), await fs.readFile(path.join(deterministicB, relative)), `PDF must be deterministic: ${relative}`);
    }
    assert.deepEqual(await Promise.all(sources.map((file) => fs.readFile(file).then((bytes) => createHash("sha256").update(bytes).digest("hex")))), sourceHashesBefore, "source fixtures must remain unchanged");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("canonical grouping rejects fuzzy neighbours and preserves basename collision suffixes", { skip: process.platform !== "win32" }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "canonical-project-negatives-")));
  const codexHome = path.join(temp, "source");
  const distinctPaths = [
    "C:\\Demo\\Moved-Project",
    "C:\\Demo\\Moved-Project-2",
    "D:\\Demo\\Moved-Project",
    "\\\\Server\\Share-A\\Project",
    "\\\\Server\\Share-B\\Project",
    "C:\\One\\Shared",
    "D:\\Two\\Shared",
    "Demo\\Relative",
    "C:drive-relative",
    "\\\\.\\C:\\Demo\\Moved-Project",
    undefined,
  ];
  await writeCanonicalGroupingFixture(codexHome, distinctPaths);
  try {
    const outputDirectory = path.join(temp, "output");
    const result = await exportArchive({ codexHome, outputDirectory, scope: "all", exportProfile: "complete", pathStyle: "readable" });
    const manifest = await assertCanonicalGroupingExport({ outputDirectory, result, expectedProjects: distinctPaths.length, expectedRawProjects: distinctPaths.map((value) => value || "") });
    const directories = manifest.sessions.map((session) => referencedProjectDirectory(session.markdown_file));
    assert.equal(new Set(directories).size, distinctPaths.length);
    assert.ok(directories.includes("shared") && directories.includes("shared-2"), "different projects with one basename need collision-safe suffixes");
    assert.equal(manifest.sessions.filter((session) => session.project === "").length, 1, "missing cwd must retain empty provenance without merging");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("canonical grouping preserves equivalent local namespace and UNC spellings", { skip: process.platform !== "win32" }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "canonical-project-namespaces-")));
  const codexHome = path.join(temp, "source");
  const drivePair = ["C:\\Demo\\Namespace", "\\\\?\\C:\\Demo\\Namespace\\"];
  const uncPair = ["\\\\Server\\Share\\Folder", "\\\\?\\UNC\\server\\share\\folder\\"];
  const recordedPaths = [...drivePair, ...uncPair];
  await writeCanonicalGroupingFixture(codexHome, recordedPaths);
  try {
    const outputDirectory = path.join(temp, "output");
    const result = await exportArchive({ codexHome, outputDirectory, scope: "all", exportProfile: "complete", pathStyle: "short", documentFormats: ["docx", "pdf"] });
    const manifest = await assertCanonicalGroupingExport({ outputDirectory, result, expectedProjects: 2, expectedRawProjects: recordedPaths });
    const directoryByProject = new Map(manifest.sessions.map((session) => [session.project, referencedProjectDirectory(session.markdown_file)]));
    assert.equal(directoryByProject.get(drivePair[0]), directoryByProject.get(drivePair[1]));
    assert.equal(directoryByProject.get(uncPair[0]), directoryByProject.get(uncPair[1]));
    assert.notEqual(directoryByProject.get(drivePair[0]), directoryByProject.get(uncPair[0]));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("VS Code claims a distinct local-time subfolder on every run, including concurrent collisions", async t => {
  const { temp, codexHome } = await fixture();
  const base = path.join(temp, "Downloads");
  const stem = "Chat-Export_2026-11-29_15-30-00";
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 29, 15, 30, 0).getTime() });
  try {
    await fs.mkdir(base);
    const protectedFiles = ["README.txt", "index.html", "EXPORT_INCOMPLETE.txt", "other.bin"];
    for (const name of protectedFiles) await fs.writeFile(path.join(base, name), Buffer.from([0, 255, 1, 2]));
    const options = { codexHome, scope: "recorded-project", recordedProjectPath: oldPath, exportProfile: "complete",
      outputDirectory: base, createExportSubdirectory: true };
    const first = await exportArchive(options);
    assert.equal(first.outputDirectory, path.join(base, stem));
    const previousManifest = await fs.readFile(first.manifestPath);
    const second = await exportArchive(options);
    const concurrent = await Promise.all([exportArchive(options), exportArchive(options)]);
    const children = [first, second, ...concurrent].map(result => result.outputDirectory);
    assert.equal(new Set(children).size, 4);
    for (const child of children) {
      assert.equal(path.dirname(child), base);
      assert.ok(path.basename(child) === stem || path.basename(child).startsWith(stem + "-"));
      assert.equal(JSON.parse(await fs.readFile(path.join(child, "manifest.json"), "utf8")).sessions.length, 2);
    }
    assert.deepEqual(await fs.readFile(first.manifestPath), previousManifest);
    for (const name of protectedFiles) assert.deepEqual(await fs.readFile(path.join(base, name)), Buffer.from([0, 255, 1, 2]));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("VS Code validates selection and source paths before reserving a child and only cleans empty reservations", async () => {
  const { temp, codexHome } = await fixture();
  const base = path.join(temp, "new-base");
  const options = { codexHome, scope: "recorded-project", recordedProjectPath: oldPath, outputDirectory: base, createExportSubdirectory: true };
  try {
    await assert.rejects(() => exportArchive({ ...options, recordedProjectPath: renamedPath }), { code: "NO_PROJECT_MATCH" });
    const early = new AbortController();
    await assert.rejects(() => exportArchive({ ...options, abortSignal: early.signal, onConfirmSources: () => early.abort() }), { code: "EXPORT_CANCELLED" });
    await assert.rejects(fs.stat(base), { code: "ENOENT" });
    for (const invalid of [path.join(codexHome, "sessions", "absent"), path.join(codexHome, "session_index.jsonl", "absent")]) {
      await assert.rejects(() => exportArchive({ ...options, outputDirectory: invalid }), { code: "OUTPUT_OVERLAPS_SOURCE" });
      await assert.rejects(fs.stat(invalid), { code: "ENOENT" });
    }
    const atStart = new AbortController();
    await assert.rejects(() => exportArchive({ ...options, abortSignal: atStart.signal, _assetStoreOptions: { preflightIo: {
      async rmdir(dir) { await fs.rmdir(dir); atStart.abort(); },
    } } }), { code: "EXPORT_CANCELLED" });
    assert.deepEqual(await fs.readdir(base), []);
    const during = new AbortController();
    await assert.rejects(() => exportArchive({ ...options, abortSignal: during.signal,
      onProgress(event) { if (event.phase === "processing") during.abort(); },
    }), { code: "EXPORT_CANCELLED" });
    const incomplete = await fs.readdir(base);
    assert.equal(incomplete.length, 1);
    await fs.access(path.join(base, incomplete[0], "EXPORT_INCOMPLETE.txt"));
    const retry = await exportArchive(options);
    assert.notEqual(retry.outputDirectory, path.join(base, incomplete[0]));
    await fs.access(path.join(base, incomplete[0], "EXPORT_INCOMPLETE.txt"));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("an unsupported base volume fails before session content is opened", async () => {
  const { temp, codexHome } = await fixture();
  try {
    await fs.writeFile(path.join(codexHome, "sessions", "unread.jsonl.zst"), "invalid compressed fixture");
    const occupied = path.join(temp, "occupied-file");
    await fs.writeFile(occupied, "existing base file");
    await assert.rejects(exportArchive({ codexHome, workspacePath: oldPath, outputDirectory: occupied, createExportSubdirectory: true }), { code: "EXPORT_BASE_UNAVAILABLE" });
    assert.equal(await fs.readFile(occupied, "utf8"), "existing base file");
    let probes = 0;
    const outputDirectory = path.join(temp, "unused", "exports");
    await assert.rejects(exportArchive({ codexHome, workspacePath: oldPath, outputDirectory, createExportSubdirectory: true,
      _assetStoreOptions: { basePreflightIo: { link() { probes++; throw Object.assign(new Error("unsupported fixture"), { code: "ENOTSUP" }); } } }
    }), { code: "ASSET_HARDLINK_UNSUPPORTED" });
    assert.equal(probes, 1);
    await assert.rejects(exportArchive({ codexHome, outputDirectory, scope: "sessions", onSelectSessions: () => assert.fail("no selection without a supported destination"),
      _assetStoreOptions: { basePreflightIo: { link() { probes++; throw Object.assign(new Error("unsupported fixture"), { code: "ENOTSUP" }); } } }
    }), { code: "ASSET_HARDLINK_UNSUPPORTED" });
    assert.equal(probes, 2, "a session export probes the destination volume before it reads sessions");
    await assert.rejects(fs.access(path.dirname(outputDirectory)), { code: "ENOENT" });
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("source children beginning with two literal dots remain protected before base probing", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-boundary-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessions = path.join(root, "sessions");
  await fs.mkdir(sessions);
  const target = path.join(sessions, "..draft", "out");
  await assert.rejects(preflightRetryBase({ codexHome: root, scope: "all", outputDirectory: target }), { code: "OUTPUT_OVERLAPS_SOURCE" });
  assert.deepEqual(await fs.readdir(sessions), []);
  await preflightRetryBase({ codexHome: root, scope: "all", outputDirectory: path.join(root, "..outside") });
});

test("title index bounds physical bytes and retained fields across line endings and duplicate IDs", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bounded-title-index-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "index.jsonl");
  const limits = { lineBytes: 96, idBytes: 8, titleBytes: 8, timestampBytes: 4, retainedBytes: 275 };
  async function load(content, bounds = limits) {
    await fs.writeFile(file, content);
    return readSessionIndex(file, null, undefined, bounds);
  }
  const row = (id, thread_name, updated_at = "") => JSON.stringify({ id, thread_name, updated_at });
  const records = await load([row("A","abc"), row("A","éééé"), row("B","value")].join("\r\n") + "\r" + row("A", "last"));
  assert.equal(records.size, 2);
  assert.equal(records.get("A").threadName, "last");
  const tooLarge = { code: "SESSION_INDEX_LIMIT_EXCEEDED" };
  for (const text of [row("A","ééééa"), row("longer-id",""), row("A","","12345"), " ".repeat(97), [row("A",""),row("B",""),row("C","")].join("\n")]) {
    await assert.rejects(load(text), tooLarge);
  }
  assert.equal((await load(" ".repeat(96))).size, 0);
  await assert.rejects(load(row("A", {})), { code: "SESSION_INDEX_INVALID_FIELD" });
  await assert.rejects(load(" ".repeat(65536 * 2 + 1), { ...limits, lineBytes: 65536 * 2 }), tooLarge);
});

const CLI = path.resolve("bin/export-codex-project-chats.mjs");
const SECRET = "ghp_" + "B".repeat(36);

test("single-session export selects exact keys from the CLI, the API and a picker callback", async () => {
  const { temp, codexHome } = await fixture();
  try {
    await fs.writeFile(path.join(codexHome, "session_index.jsonl"), JSON.stringify({ id: "synthetic-2", thread_name: `Child folder chat ${SECRET}`, updated_at: "2026-08-03T10:00:00Z" }) + "\n");
    const direct = await exportArchive({ codexHome, outputDirectory: path.join(temp, "direct"), scope: "sessions", sessionIds: ["synthetic-1"] });
    assert.equal(direct.exportedSessionCount, 1);
    assert.equal(JSON.parse(await fs.readFile(direct.manifestPath, "utf8")).sessions.length, 1);

    let calls = 0;
    const picked = await exportArchive({ codexHome, outputDirectory: path.join(temp, "picked"), scope: "sessions",
      onSelectSessions: ({ sessions }) => {
        calls += 1;
        assert.ok(Object.isFrozen(sessions) && sessions.every(Object.isFrozen));
        assert.deepEqual(sessions.map(session => session.selectionKey).sort(), ["synthetic-0", "synthetic-1", "synthetic-2", "synthetic-3"]);
        assert.ok(sessions.every(session => session.selectable && !session.ambiguous && session.projectCount === 1));
        const child = sessions.find(session => session.selectionKey === "synthetic-2");
        assert.ok(child.title.startsWith("Child folder chat "), "the index title is used");
        assert.equal(child.title.includes(SECRET), false, "titles are masked like reading views");
        assert.equal(child.cwd, childPath);
        assert.equal(child.sourceFingerprint.length, 64);
        assert.equal(child.startedAt, "2026-08-01T10:00:00.000Z");
        return ["synthetic-2", "synthetic-3"];
      },
    });
    assert.equal(calls, 1);
    assert.equal(picked.exportedSessionCount, 2, "a multiple choice exports exactly the chosen sessions");

    const outputDirectory = path.join(temp, "cli");
    await execute(process.execPath, [CLI, "--codex-home", codexHome, "--out", outputDirectory, "--session", "synthetic-1", "--session", "synthetic-3", "--session", "synthetic-1"]);
    assert.equal(JSON.parse(await fs.readFile(path.join(outputDirectory, "manifest.json"), "utf8")).sessions.length, 2);
    for (const args of [["--session"], ["--all", "--session", "synthetic-1"], ["--recorded-project", oldPath, "--session", "synthetic-1"], ["--session", " synthetic-1"],
      ["--list-sessions", "--session", "synthetic-1"], ["--list", "--session", "synthetic-1"], ["--diagnose", "--session", "synthetic-1"]]) {
      await assert.rejects(() => execute(process.execPath, [CLI, "--codex-home", codexHome, ...args]), e => e.code === 2, args.join(" "));
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("single-session selection fails closed on contradictions, cancellation, unknown IDs and invalid choices", async () => {
  const { temp, codexHome } = await fixture();
  try {
    const cases = [[null, "EXPORT_CANCELLED"], [undefined, "EXPORT_CANCELLED"], [[], "INVALID_SESSION_SELECTION"], ["synthetic-1", "INVALID_SESSION_SELECTION"],
      [["synthetic-missing"], "INVALID_SESSION_SELECTION"], [[{}], "INVALID_SESSION_SELECTION"], [[" synthetic-1"], "INVALID_SESSION_SELECTION"], [["synthetic-1", "synthetic-missing"], "INVALID_SESSION_SELECTION"]];
    for (const [i, [choice, code]] of cases.entries()) {
      const outputDirectory = path.join(temp, `choice-${i}`);
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory, scope: "sessions", onSelectSessions: () => choice }), e => e.code === code);
      await assert.rejects(fs.stat(outputDirectory), { code: "ENOENT" }, "a refused selection creates no output folder");
    }
    const missing = path.join(temp, "missing");
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: missing, scope: "sessions", sessionIds: ["synthetic-1", "synthetic-missing"] }), e => e.code === "NO_SESSION_MATCH" && e.message.includes("synthetic-missing"));
    await assert.rejects(fs.stat(missing), { code: "ENOENT" });

    const pick = () => ["synthetic-1"];
    const contradictions = [
      { scope: "all", onSelectSessions: pick },
      { scope: "project", workspacePath: oldPath, onSelectSessions: pick },
      { scope: "recorded-project", recordedProjectPath: oldPath, sessionIds: ["synthetic-1"] },
      { scope: "all", sessionIds: ["synthetic-1"] },
      { scope: "sessions", sessionIds: ["synthetic-1"], onSelectSessions: pick },
      { scope: "sessions", onSelectSessions: "synthetic-1" },
      { scope: "sessions" },
      { scope: "sessions", sessionIds: [] },
      { scope: "sessions", sessionIds: ["bad\nid"] },
      ...[{ sessionIds: ["synthetic-1"] }, { onSelectSessions: pick }].flatMap(selection => [
        { workspacePath: oldPath }, { projectFilter: "synthetic" }, { recordedProjectPath: oldPath }, { onSelectRecordedProject: () => oldPath },
      ].map(project => ({ scope: "sessions", ...selection, ...project }))),
    ];
    for (const [i, options] of contradictions.entries()) {
      const outputDirectory = path.join(temp, `contradiction-${i}`);
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory, ...options }), e => e.code === "INVALID_SESSION_SELECTION");
      await assert.rejects(fs.stat(outputDirectory), e => e.code === "ENOENT", "options are rejected before any source or destination access");
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("listed session keys work unchanged in --session, and sessions without a stable key say so", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "session-keys-")));
  try {
    const codexHome = path.join(temp, "source");
    const dir = path.join(codexHome, "sessions", "2026", "08", "01");
    await fs.mkdir(dir, { recursive: true });
    const uuid = "0a0a0a0a-1111-4111-8111-000000000001";
    const at = "2026-08-01T10:00:00Z";
    const reply = { type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic." }] } };
    const write = (name, rows) => fs.writeFile(path.join(dir, name), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await write(`rollout-2026-08-01T10-00-00-${uuid}.jsonl`, [{ type: "session_meta", timestamp: at, payload: { id: uuid, cwd: oldPath, timestamp: at } }, reply]);
    await write("rollout-first-record.jsonl", [{ type: "session_meta", timestamp: at, payload: { id: "first-record-id", cwd: path.join(oldPath, "odd\npath\u202e"), timestamp: at } }, reply]);
    await write("rollout-no-id.jsonl", [{ type: "session_meta", timestamp: at, payload: { cwd: oldPath, timestamp: at } }, reply]);
    await write("rollout-late-id.jsonl", [{ type: "turn_context", timestamp: at, payload: { cwd: oldPath } }, { type: "session_meta", timestamp: at, payload: { id: "late-record-id", cwd: oldPath, timestamp: at } }, reply]);

    const listed = JSON.parse((await execute(process.execPath, [CLI, "--codex-home", codexHome, "--list-sessions", "--report-format", "json"])).stdout);
    const bySource = Object.fromEntries(listed.sessions.map(session => [session.source_filename, session]));
    assert.equal(bySource[`rollout-2026-08-01T10-00-00-${uuid}.jsonl`].selection_key, uuid);
    assert.equal(bySource["rollout-first-record.jsonl"].selection_key, "first-record-id");
    assert.equal(bySource["rollout-no-id.jsonl"].selection_key, null);
    assert.equal(bySource["rollout-late-id.jsonl"].selection_key, null, "an ID found only after the first record is not a selection key");
    assert.ok(listed.sessions.every(session => session.ambiguous === false));

    const text = (await execute(process.execPath, [CLI, "--codex-home", codexHome, "--list-sessions"])).stdout;
    assert.match(text, new RegExp(`\\| ${uuid} \\| rollout-2026`));
    const sessionLines = text.split(/\r?\n/).filter(line => line.startsWith("- ["));
    assert.equal(sessionLines.length, 4, "each session stays on one line");
    assert.ok(sessionLines.some(line => line.includes("odd\\u000Apath\\u202E")), "control characters in paths are made visible");
    assert.match(text, /\| first-record-id \| rollout-first-record\.jsonl/);
    assert.match(text, /not selectable with --session\) \| rollout-no-id\.jsonl/);
    assert.match(text, /late-record-id \(no usable ID: not selectable with --session\) \| rollout-late-id\.jsonl/);

    for (const key of [uuid, "first-record-id"]) {
      const out = path.join(temp, `out-${key}`);
      await execute(process.execPath, [CLI, "--codex-home", codexHome, "--out", out, "--session", key]);
      const sessions = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8")).sessions;
      assert.equal(sessions.length, 1, key);
    }
    const late = path.join(temp, "out-late");
    await assert.rejects(() => execute(process.execPath, [CLI, "--codex-home", codexHome, "--out", late, "--session", "late-record-id"]), e => e.code === 1 && e.stderr.includes("late-record-id") && e.stderr.includes("not selectable"));

    let seen;
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, "picker"), scope: "sessions", onSelectSessions: ({ sessions }) => { seen = sessions; return null; } }), { code: "EXPORT_CANCELLED" });
    assert.equal(seen.length, 4);
    assert.equal(seen.filter(session => !session.selectable && session.selectionKey === "").length, 2, "both sessions without a stable key are listed, marked as not selectable");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("a session ID recorded for two projects is marked and refused instead of choosing one", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "session-ambiguous-")));
  try {
    const codexHome = path.join(temp, "source");
    const dir = path.join(codexHome, "sessions", "2026", "08", "01");
    await fs.mkdir(dir, { recursive: true });
    const at = "2026-08-01T10:00:00Z";
    for (const [name, cwd] of [["rollout-a.jsonl", oldPath], ["rollout-b.jsonl", renamedPath]]) {
      const rows = [{ type: "session_meta", timestamp: at, payload: { id: "shared-id", cwd, timestamp: at } },
        { type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: name }] } }];
      await fs.writeFile(path.join(dir, name), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    }
    const listed = JSON.parse((await execute(process.execPath, [CLI, "--codex-home", codexHome, "--list-sessions", "--report-format", "json"])).stdout);
    assert.ok(listed.sessions.length === 2 && listed.sessions.every(session => session.ambiguous && session.selection_key === "shared-id"));
    const text = (await execute(process.execPath, [CLI, "--codex-home", codexHome, "--list-sessions"])).stdout;
    assert.match(text, /shared-id \(ID in 2 projects: not selectable with --session\)/);
    const out = path.join(temp, "out");
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: out, scope: "sessions", sessionIds: ["shared-id"] }),
      e => e.code === "AMBIGUOUS_SESSION_ID" && !e.message.includes(oldPath) && !e.message.includes(renamedPath));
    await assert.rejects(fs.stat(out), { code: "ENOENT" });
    let seen;
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, "picker"), scope: "sessions", onSelectSessions: ({ sessions }) => { seen = sessions; return ["shared-id"]; } }), { code: "AMBIGUOUS_SESSION_ID" });
    assert.deepEqual(seen.map(session => [session.ambiguous, session.projectCount, session.sourceCount]), [[true, 2, 2]]);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

function sessionRows(id, cwd, text, { laterCwd, at = "2026-08-01T10:00:00Z", extra = {} } = {}) {
  return [
    { type: "session_meta", timestamp: at, payload: { ...(id === undefined ? {} : { id }), ...(cwd ? { cwd } : {}), timestamp: at, ...extra } },
    ...(laterCwd ? [{ type: "turn_context", timestamp: at, payload: { cwd: laterCwd } }] : []),
    { type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
  ];
}

async function sessionHome(files) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "session-review-")));
  const codexHome = path.join(temp, "source");
  for (const [name, rows] of Object.entries(files)) {
    const file = path.join(codexHome, "sessions", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, rows.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n");
  }
  const cli = args => execute(process.execPath, [CLI, "--codex-home", codexHome, ...args]);
  return {
    temp, codexHome, cli,
    listed: async () => Object.fromEntries(JSON.parse((await cli(["--list-sessions", "--report-format", "json"])).stdout).sessions.map(session => [session.source_filename, session])),
    text: async () => (await cli(["--list-sessions"])).stdout,
    inventory: async () => {
      let seen;
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory: path.join(temp, "inventory"), scope: "sessions", onSelectSessions: ({ sessions }) => { seen = sessions; return null; } }), { code: "EXPORT_CANCELLED" });
      return seen;
    },
    cleanup: () => fs.rm(temp, { recursive: true, force: true }),
  };
}

test("session exports accept unset project options, and the CLI refuses list modes with an export selection", async () => {
  const home = await sessionHome({ "rollout-a.jsonl": sessionRows("session-a", oldPath, "A."), "rollout-b.jsonl": sessionRows("session-b", renamedPath, "B.") });
  try {
    const unset = { workspacePath: undefined, projectFilter: undefined, recordedProjectPath: undefined, onSelectRecordedProject: undefined };
    for (const [name, selection] of [["ids", { sessionIds: ["session-a"] }], ["callback", { onSelectSessions: () => ["session-a"] }]]) {
      const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, name), scope: "sessions", ...selection, ...unset });
      assert.deepEqual(result.rows.map(row => row.session_id), ["session-a"]);
    }
    const out = path.join(home.temp, "never");
    const exports = [["--all"], ["--project", "synthetic"], ["--recorded-project", renamedPath], ["--session", "session-a"], ["--session=session-a"]];
    const conflicts = [["--list"], ["--list-sessions"], ["--list-sessions", "--list"]].flatMap(list => exports.flatMap(selection => [[...list, ...selection], [...selection, ...list]]));
    await Promise.all(conflicts.map(args => assert.rejects(() => home.cli([...args, "--out", out]), e => e.code === 2 && e.stdout === "", args.join(" "))));
    await assert.rejects(fs.stat(out), { code: "ENOENT" });
    const json = JSON.parse((await home.cli(["--report-format", "json", "--no-archived", "--list-sessions"])).stdout);
    assert.equal(json.sessions.length, 2, "output and source options stay valid");
  } finally { await home.cleanup(); }
});

test("list, picker and --session share one key rule", async () => {
  const limit = "k".repeat(256);
  const usable = { "rollout-limit.jsonl": limit, "rollout-space.jsonl": "two words", "rollout-dashes.jsonl": "--demo" };
  const unusable = { "rollout-trailing.jsonl": "trailing ", "rollout-long.jsonl": "x".repeat(257), "rollout-direction.jsonl": "turn\u202eed", "rollout-c1.jsonl": "next\u0085line", "rollout-surrogate.jsonl": "half\ud800",
    "rollout-backslash.jsonl": "part\\one", "rollout-slash.jsonl": "part/two", "rollout-colon.jsonl": "part:three" };
  const home = await sessionHome(Object.fromEntries(Object.entries({ ...usable, ...unusable }).map(([name, id]) => [name, sessionRows(id, oldPath, name)])));
  try {
    const [listed, text, inventory] = await Promise.all([home.listed(), home.text(), home.inventory()]);
    const line = name => text.split(/\r?\n/).find(entry => entry.startsWith("- [") && entry.endsWith(`| ${name}`));
    for (const [name, id] of Object.entries(usable)) {
      assert.equal(listed[name].selection_key, id);
      assert.equal(listed[name].selectable, true);
      assert.ok(line(name).includes(` | ${id} | `), name);
      assert.equal(inventory.find(session => session.sessionId === id).selectable, true);
      const out = path.join(home.temp, name);
      await home.cli([`--session=${id}`, "--out", out, "--profile", "readable"]);
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8")).sessions.map(session => session.session_id), [id]);
      for (const [label, selection] of [["api", { sessionIds: [id] }], ["callback", { onSelectSessions: () => [id] }]]) {
        const direct = await exportArchive({ codexHome: home.codexHome, outputDirectory: `${out}-${label}`, scope: "sessions", exportProfile: "complete", ...selection });
        assert.deepEqual(JSON.parse(await fs.readFile(direct.manifestPath, "utf8")).sessions.map(session => session.session_id), [id], `${name} ${label}`);
      }
    }
    for (const [name, id] of Object.entries(unusable)) {
      assert.equal(listed[name].selection_key, null, name);
      assert.equal(listed[name].selectable, false);
      assert.equal(listed[name].session_id, id, "the recorded ID is neither cut nor trimmed");
      assert.ok(line(name).includes("(no usable ID: not selectable with --session)"), name);
      const entry = inventory.find(session => session.sessionId === id);
      assert.deepEqual([entry.selectable, entry.selectionKey], [false, ""]);
      const outputDirectory = path.join(home.temp, "refused");
      for (const exportProfile of ["readable", "complete"]) {
        for (const ids of [[id], ["two words", id], [id, "two words"]]) {
          for (const selection of [{ sessionIds: ids }, { onSelectSessions: () => ids }]) {
            await assert.rejects(() => exportArchive({ codexHome: home.codexHome, outputDirectory, exportProfile, scope: "sessions", ...selection }), { code: "INVALID_SESSION_SELECTION" }, name);
            await assert.rejects(fs.stat(outputDirectory), { code: "ENOENT" }, `${name}: no output folder`);
          }
        }
      }
    }
    const refusedCli = path.join(home.temp, "refused-cli");
    await Promise.all(["part\\one", "part/two", "part:three"].flatMap(id => [["readable", [`--session=${id}`]], ["complete", ["--session", "two words", "--session", id]]].map(([profile, args]) =>
      assert.rejects(() => home.cli([...args, "--profile", profile, "--out", refusedCli]), e => e.code === 2 && e.stderr.includes("selectable session ID"), id))));
    await assert.rejects(fs.stat(refusedCli), { code: "ENOENT" });

    // A folder that already holds other files is neither removed nor written to.
    const kept = path.join(home.temp, "kept");
    await fs.mkdir(kept);
    await fs.writeFile(path.join(kept, "note.txt"), "mine");
    await assert.rejects(() => exportArchive({ codexHome: home.codexHome, outputDirectory: kept, scope: "sessions", onSelectSessions: () => ["part/two"] }), { code: "INVALID_SESSION_SELECTION" });
    assert.deepEqual(await fs.readdir(kept), ["note.txt"]);
    for (const args of [["--session", "--demo"], ["--session", "--list"], ["--session="], ["--session= trailing "], ["--project=demo"], ["--out", "--session=--demo"]]) {
      await assert.rejects(() => home.cli(args), e => e.code === 2, args.join(" "));
    }
  } finally { await home.cleanup(); }
});

test("--list-sessions tells real control characters from typed escapes and keeps the JSON values", async () => {
  // Recorded text and how the list shows it.
  const shown = [
    ["\u061c", "\\u061C"], ["\u200e", "\\u200E"], ["\u200f", "\\u200F"], ["\u202e", "\\u202E"], ["\n", "\\u000A"],
    ["\\u061C", "\\\\u061C"], ["\\u200E", "\\\\u200E"], ["\\u200F", "\\\\u200F"], ["\\u202E", "\\\\u202E"], ["\\u000A", "\\\\u000A"],
    ["\\\u200e", "\\\\\\u200E"], ["\\\\u200E", "\\\\\\\\u200E"],
    ["C:\\Work\\App", "C:\\Work\\App"], ["\\\\server\\share\\", "\\\\server\\share\\"], ["\u00e4\u00f6\u00fc \ud83d\udc4d\ud83c\udffd \u0627\u0644", "\u00e4\u00f6\u00fc \ud83d\udc4d\ud83c\udffd \u0627\u0644"],
  ];
  const name = index => `rollout-shown-${String(index).padStart(2, "0")}.jsonl`;
  const home = await sessionHome(Object.fromEntries(shown.map(([value], index) => [name(index), sessionRows(`id ${value}.`, `${oldPath}/${value}.`, "Shown.")])));
  try {
    await fs.writeFile(path.join(home.codexHome, "session_index.jsonl"), shown.map(([value], index) => JSON.stringify({ id: `id ${value}.`, thread_name: `Title ${index} ${value}.`, updated_at: "" })).join("\n") + "\n");
    const [listed, text] = await Promise.all([home.listed(), home.text()]);
    const lines = text.split(/\r?\n/).filter(line => line.startsWith("- ["));
    assert.equal(lines.length, shown.length, "each session stays on one line");
    const seen = new Set();
    for (const [index, [value, expected]] of shown.entries()) {
      const line = lines.find(entry => entry.endsWith(` | ${name(index)}`));
      const [title, project, , id] = line.split(" | ");
      if (value !== "\n") assert.equal(title, `- [active] Title ${index} ${expected}.`);
      assert.equal(project, `${oldPath}/${expected}.`);
      assert.equal(id.replace(" (no usable ID: not selectable with --session)", ""), `id ${expected}.`);
      seen.add(id);
      assert.equal(listed[name(index)].session_id, `id ${value}.`, "JSON keeps the recorded ID");
      assert.equal(listed[name(index)].recorded_path, `${oldPath}/${value}.`, "JSON keeps the recorded path");
      if (listed[name(index)].selectable) assert.equal(id, listed[name(index)].selection_key, "a selectable ID is shown unchanged");
    }
    assert.equal(seen.size, shown.length, "different IDs never look the same");
    assert.equal(Object.values(listed).filter(session => session.selectable).length, 1);
  } finally { await home.cleanup(); }
});

test("conflicting source files with one ID are marked in the list and the picker before an export stops", async () => {
  const copy = sessionRows("copied", oldPath, "Copy.");
  const home = await sessionHome({
    "rollout-a.jsonl": sessionRows("conflict", "", "First.", { laterCwd: oldPath }),
    "rollout-b.jsonl": sessionRows("conflict", "", "Second.", { laterCwd: renamedPath }),
    "one/rollout-copy.jsonl": copy,
    "two/rollout-copy.jsonl": copy,
    // One file records the ID first, another only later: the first one stays selectable.
    "rollout-first.jsonl": sessionRows("partly-late", oldPath, "Early."),
    "rollout-second.jsonl": [{ type: "turn_context", timestamp: "2026-08-01T10:00:00Z", payload: { cwd: oldPath } }, ...sessionRows("partly-late", oldPath, "Late.")],
    "rollout-other.jsonl": sessionRows("other", childPath, "Other."),
  });
  try {
    const [listed, text, inventory] = await Promise.all([home.listed(), home.text(), home.inventory()]);
    for (const name of ["rollout-a.jsonl", "rollout-b.jsonl"]) {
      assert.deepEqual([listed[name].selectable, listed[name].ambiguous, listed[name].sources_unresolved], [false, true, true], name);
    }
    assert.match(text, /conflict \(ID in 2 projects: not selectable with --session\)/);
    const entry = inventory.find(session => session.selectionKey === "conflict");
    assert.deepEqual([entry.selectable, entry.unresolved, entry.sourceCount], [false, true, 2]);
    await assert.rejects(() => exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "conflict"), scope: "sessions", sessionIds: ["conflict"] }), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" });

    assert.equal(listed["rollout-copy.jsonl"].selectable, true);
    assert.equal(listed["rollout-first.jsonl"].selectable, true);
    assert.equal(listed["rollout-second.jsonl"].selectable, false);
    const selectable = inventory.filter(session => session.selectable).map(session => session.selectionKey).sort();
    assert.deepEqual(selectable, ["copied", "other", "partly-late"], "confirmed identical copies stay one selectable session");
    for (const key of selectable) {
      const result = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, key), scope: "sessions", sessionIds: [key] });
      assert.equal(result.exportedSessionCount, 1, key);
    }
  } finally { await home.cleanup(); }
});

test("a conflict within one project is named, and project exports with a shared ID stop as the hint says", async () => {
  const home = await sessionHome({
    "rollout-a.jsonl": sessionRows("same-project", oldPath, "First."),
    "rollout-b.jsonl": sessionRows("same-project", oldPath, "Second."),
    "rollout-c.jsonl": sessionRows("two-projects", childPath, "Third."),
    "rollout-d.jsonl": sessionRows("two-projects", renamedPath, "Fourth."),
  });
  try {
    const listed = await home.listed();
    assert.deepEqual([listed["rollout-a.jsonl"].selectable, listed["rollout-a.jsonl"].ambiguous, listed["rollout-a.jsonl"].sources_unresolved], [false, false, true]);
    assert.match(await home.text(), /same-project \(conflicting source files: not selectable with --session\)/);
    for (const recordedProjectPath of [oldPath, childPath]) {
      await assert.rejects(() => exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "project"), scope: "recorded-project", recordedProjectPath }), { code: "PHYSICAL_SOURCE_RELATION_UNRESOLVED" });
    }
  } finally { await home.cleanup(); }
});

test("the session list assigns each file of a source group once", () => {
  const states = (status, canonicalPath) => {
    const files = Array.from({ length: 50 }, (_, index) => `rollout-${index}.jsonl`);
    let memberReads = 0;
    const members = files.map(file => ({ get file() { memberReads += 1; return file; } }));
    const physicalSourceGroup = { status, canonicalPath, members };
    const metas = (canonicalPath ? [canonicalPath] : files).map(file => ({ file, id: "shared", idSource: "session_meta", cwd: oldPath, physicalSourceGroup }));
    return { files, states: selectionStatesByFile(metas), reads: () => memberReads };
  };
  const conflict = states("PRESENT_BUT_UNLINKED", "");
  assert.deepEqual([...conflict.states.keys()], conflict.files);
  assert.ok([...conflict.states.values()].every(state => state.unresolved && !state.selectable));
  assert.equal(conflict.reads(), 0, "files of an unresolved group are already listed one by one");
  for (const status of ["IDENTICAL_DUPLICATE_SOURCE", "CHAIN_VALID"]) {
    const joined = states(status, "rollout-7.jsonl");
    assert.deepEqual([...joined.states.keys()].sort(), [...joined.files].sort(), status);
    assert.ok([...joined.states.values()].every(state => state.selectable));
    assert.equal(joined.reads(), 50, status);
  }
});

const GUARDIAN = { thread_source: "guardian_review", source: { subagent: { other: "guardian" } } };
const SPAWNED = { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: "talk" } } } };

function groupedSessions() {
  const file = (id, extra, text = "Synthetic answer.") => [`rollout-${id}.jsonl`, sessionRows(id, oldPath, text, { extra })];
  return Object.fromEntries([
    file("talk", { thread_source: "user", source: "vscode" }),
    file("legacy", {}),
    file("helper", SPAWNED),
    file("helper-source-only", { source: { subagent: "review" } }),
    file("check-1", GUARDIAN),
    file("check-2", { source: { subagent: { other: "guardian" } } }),
    file("check-3", { thread_source: "guardian_review" }),
    // Contradictory origins and look-alike keys never hide a session.
    file("disputed", { ...GUARDIAN, thread_source: "user" }),
    file("lookalike", { "source.subagent.other": "guardian", "source.subagent": { other: "guardian" } }),
  ]);
}

test("--list-sessions and the picker inventory name the origin of each session", async () => {
  const home = await sessionHome(groupedSessions());
  try {
    const expected = {
      talk: "conversation", legacy: "conversation", disputed: "conversation", lookalike: "conversation",
      helper: "subagent", "helper-source-only": "subagent",
      "check-1": "guardian-review", "check-2": "guardian-review", "check-3": "guardian-review",
    };
    const listed = await home.listed();
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(id => [id, listed[`rollout-${id}.jsonl`].session_group])), expected);
    const inventory = await home.inventory();
    assert.deepEqual(Object.fromEntries(inventory.map(session => [session.sessionId, session.group])), expected);
  } finally { await home.cleanup(); }
});

test("a session filter leaves out subagents and Guardian reviews and says so", async () => {
  const home = await sessionHome(groupedSessions());
  try {
    const run = async (name, args) => {
      const out = path.join(home.temp, name);
      const result = JSON.parse((await home.cli([...args, "--out", out, "--report-format", "json"])).stdout);
      const [manifest, index, html, readme] = await Promise.all(["manifest.json", "index.md", "index.html", "README.txt"].map(file => fs.readFile(path.join(out, file), "utf8")));
      return { result, manifest: JSON.parse(manifest), texts: [index, html, readme] };
    };
    const conversations = ["disputed", "legacy", "lookalike", "talk"];
    const withSubagents = [...conversations, "helper", "helper-source-only"].sort();
    for (const [name, args, expected, leftOut, note] of [
      ["all-conversations", ["--all", "--session-filter", "conversations"], conversations, { subagents: 2, guardian_reviews: 3 }, "Session filter: conversations only. Left out: 2 subagent sessions and 3 Guardian reviews."],
      ["all-with-subagents", ["--all", "--session-filter", "with-subagents"], withSubagents, { subagents: 0, guardian_reviews: 3 }, "Session filter: conversations and subagents. Left out: 3 Guardian reviews."],
      ["project", ["--recorded-project", oldPath, "--session-filter", "conversations"], conversations, { subagents: 2, guardian_reviews: 3 }, "Left out: 2 subagent sessions and 3 Guardian reviews."],
      ["readable", ["--all", "--profile", "readable", "--session-filter", "conversations"], conversations, { subagents: 2, guardian_reviews: 3 }, "Left out: 2 subagent sessions and 3 Guardian reviews."],
    ]) {
      const { result, manifest, texts } = await run(name, args);
      assert.deepEqual(manifest.sessions.map(session => session.session_id).sort(), expected, name);
      assert.deepEqual(manifest.session_filter, { name: args.at(-1), left_out: leftOut }, name);
      assert.deepEqual(result.session_filter, manifest.session_filter, name);
      for (const text of texts) assert.ok(text.includes(note), `${name}: every overview names what is missing`);
    }
    for (const [name, args] of [["default", ["--all"]], ["everything", ["--all", "--session-filter", "all"]]]) {
      const { result, manifest, texts } = await run(name, args);
      assert.equal(manifest.sessions.length, 9, name);
      assert.equal(Object.hasOwn(manifest, "session_filter") || Object.hasOwn(result, "session_filter"), false, "a complete export carries no filter note");
      for (const text of texts) assert.equal(text.includes("Session filter"), false, name);
    }
  } finally { await home.cleanup(); }
});

test("session filters reject wrong values, single sessions and an empty result", async () => {
  const home = await sessionHome(Object.fromEntries(Object.entries(groupedSessions()).filter(([name]) => name.includes("check"))));
  try {
    for (const args of [["--all", "--session-filter"], ["--all", "--session-filter", "chats"], ["--all", "--session-filter", "constructor"],
      ["--session", "check-1", "--session-filter", "all"], ["--list", "--session-filter", "all"], ["--list-sessions", "--session-filter", "all"], ["--diagnose", "--session-filter", "all"]]) {
      await assert.rejects(() => home.cli(args), e => e.code === 2, args.join(" "));
    }
    const { codexHome, temp } = home;
    for (const options of [{ scope: "all", sessionFilter: "chats" }, { scope: "all", sessionFilter: null }, { scope: "sessions", sessionIds: ["check-1"], sessionFilter: "all" }]) {
      const outputDirectory = path.join(temp, "refused");
      await assert.rejects(() => exportArchive({ codexHome, outputDirectory, ...options }), { code: "INVALID_SESSION_FILTER" });
      await assert.rejects(fs.stat(outputDirectory), { code: "ENOENT" });
    }
    const empty = path.join(temp, "empty");
    await assert.rejects(() => exportArchive({ codexHome, outputDirectory: empty, scope: "all", sessionFilter: "conversations" }), { code: "NO_FILTERED_SESSIONS" });
    await assert.rejects(fs.stat(path.join(empty, "manifest.json")), { code: "ENOENT" });
  } finally { await home.cleanup(); }
});

const fromSubagent = (subagent, extra = {}) => ({ source: { subagent }, ...extra });
const fromThread = (thread_source, extra = {}) => ({ thread_source, ...extra });
const spawnedBy = parent_thread_id => ({ thread_spawn: { parent_thread_id, depth: 1, agent_role: null } });
const ORIGIN_CASES = {
  "guardian-review": [
    GUARDIAN, fromSubagent({ other: "guardian" }), fromThread("guardian_review"), fromThread("subagent", fromSubagent({ other: "guardian" })),
    fromThread("guardian_review", { source: "vscode" }), { ...GUARDIAN, session_id: "talk", parent_thread_id: "talk" },
  ],
  subagent: [
    SPAWNED, fromSubagent(spawnedBy("talk")), fromSubagent(spawnedBy("talk"), { parent_thread_id: "talk" }), fromThread("subagent"),
    fromThread("subagent", { source: "vscode", parent_thread_id: "talk" }), fromThread("subagent", fromSubagent({ other: "agent_job:1" })),
    fromThread("subagent", { source: { custom: "client" } }),
    ...["review", "compact", "memory_consolidation"].map(name => fromSubagent(name)), fromThread("memory_consolidation", fromSubagent("memory_consolidation")),
  ],
  conversation: [
    {}, fromThread("user", { source: "cli" }), fromThread("tui_side_chat", { source: "cli" }), { source: { custom: "client" } },
    // A "subagent" field without a usable value proves nothing, whatever thread_source says.
    ...[false, true, 0, "", "  ", null, {}, [], ["review"], { other: "" }, { other: false }, { other: ["guardian"] }, { thread_spawn: {} }, { thread_spawn: false },
      { thread_spawn: "talk" }, spawnedBy(""), spawnedBy(17), { ...spawnedBy("talk"), other: "guardian" }, { other: "guardian", review: true }]
      .flatMap(value => [fromSubagent(value), fromThread("subagent", fromSubagent(value))]),
    ...[5, true, [], {}, [{ subagent: "review" }], { subagent: "review", custom: "client" }, { subagent: "review", future: 1 }, { custom: "x", other: "y" },
      { future: "x", other: "y" }, { future: "x" }, { custom: "" }, { custom: null }, { custom: { name: "x" } }]
      .flatMap(source => [fromThread("subagent", { source }), fromThread("guardian_review", { source })]),
    // Unknown names could mean anything.
    fromSubagent("future_kind"), fromSubagent({ other: "external" }), fromSubagent({ future: {} }),
    // Contradictions.
    fromThread("guardian_review", fromSubagent({ other: "external" })), fromThread("guardian_review", fromSubagent("review")), fromThread("guardian_review", fromSubagent(spawnedBy("talk"))),
    ...["user", "future", "", false, 7, {}, ["subagent"]].flatMap(thread => [{ ...GUARDIAN, thread_source: thread }, { ...SPAWNED, thread_source: thread }]),
    ...["helper", 17, false].map(parent_thread_id => ({ ...SPAWNED, parent_thread_id })), { ...GUARDIAN, parent_thread_id: 17 },
    ...[17, false, {}, " ", "someone-else"].flatMap(session_id => [{ ...GUARDIAN, session_id }, fromThread("subagent", { session_id })]),
  ],
};

test("only a complete and consistent origin lets a filter leave a session out", async () => {
  const expected = {};
  const files = {};
  for (const [group, origins] of Object.entries(ORIGIN_CASES)) {
    for (const [index, extra] of origins.entries()) {
      const id = `${group}-${index}`;
      expected[id] = group;
      files[`rollout-${id}.jsonl`] = sessionRows(id, oldPath, "Synthetic answer.", { extra });
    }
  }
  const raw = (id, fields) => {
    expected[id] = "conversation";
    const rows = sessionRows(id, oldPath, "Synthetic answer.");
    files[`rollout-${id}.jsonl`] = [JSON.stringify(rows[0]).replace('"payload":{', `"payload":{${fields},`), rows[1]];
  };
  raw("repeated-thread", '"thread_source":"user","thread_source":"subagent"');
  raw("repeated-source", '"source":"vscode","source":{"subagent":"review"}');
  raw("repeated-subagent", '"source":{"subagent":{},"subagent":"review"}');
  raw("repeated-other", '"source":{"subagent":{"other":"external","other":"guardian"}}');
  raw("repeated-session", '"thread_source":"guardian_review","session_id":"a","session_id":"repeated-session"');
  raw("repeated-client", '"thread_source":"guardian_review","source":{"custom":"x","custom":"y"}');
  raw("endless-name", `"thread_source":"subagent","source":{"subagent":{"other":"${"x".repeat(5000)}"}}`);
  // [ID in the file name or its place, recorded ID, other origin fields, group]
  const uuid = n => `abcdefab-0000-7000-8000-${String(n).padStart(12, "0")}`;
  for (const [id, recordedId, extra, group] of [
    ["self", "self", { ...SPAWNED, parent_thread_id: "self" }, "conversation"],
    ["self-by-session-id", undefined, fromThread("guardian_review", { session_id: "self-by-session-id", parent_thread_id: "self-by-session-id" }), "conversation"],
    [uuid(1), uuid(1), { ...GUARDIAN, parent_thread_id: uuid(1).toUpperCase() }, "conversation"],
    [uuid(2), uuid(2), fromThread("subagent", fromSubagent(spawnedBy(uuid(2).toUpperCase()))), "conversation"],
    [uuid(3), undefined, fromThread("subagent", { parent_thread_id: uuid(3) }), "conversation"],
    [uuid(4), uuid(99), GUARDIAN, "conversation"],
    [uuid(5), uuid(99), SPAWNED, "conversation"],
    [uuid(6), 17, GUARDIAN, "conversation"],
    [uuid(7), uuid(7), { ...GUARDIAN, session_id: uuid(1), parent_thread_id: uuid(2) }, "guardian-review"],
    [uuid(8), uuid(8), { ...SPAWNED, session_id: "talk", parent_thread_id: "talk" }, "subagent"],
    [uuid(9), undefined, { ...GUARDIAN, session_id: uuid(9), parent_thread_id: uuid(1) }, "guardian-review"],
    [uuid(10), undefined, SPAWNED, "subagent"],
    ["review-by-session-id", undefined, { ...GUARDIAN, session_id: "review-by-session-id" }, "guardian-review"],
  ]) {
    files[`rollout-${id}.jsonl`] = sessionRows(recordedId, oldPath, "Synthetic answer.", { extra });
    expected[id] = group;
  }
  const ids = (...groups) => Object.keys(expected).filter(id => groups.includes(expected[id])).sort();
  const home = await sessionHome(files);
  try {
    const listed = await home.listed();
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(id => [id, listed[`rollout-${id}.jsonl`].session_group])), expected, "--list-sessions");
    const inventory = await home.inventory();
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(id => [id, inventory.find(session => session.sessionId === id).group])), expected, "picker");
    const subagents = ids("subagent").length;
    const reviews = ids("guardian-review").length;
    for (const exportProfile of ["readable", "source-snapshots"]) {
      const { manifestPath } = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, exportProfile), scope: "all", sessionFilter: "conversations", exportProfile });
      assert.deepEqual(JSON.parse(await fs.readFile(manifestPath, "utf8")).sessions.map(session => session.session_id).sort(), ids("conversation"), exportProfile);
    }
    for (const [sessionFilter, kept, leftOut] of [
      ["conversations", ids("conversation"), { subagents, guardian_reviews: reviews }],
      ["with-subagents", ids("conversation", "subagent"), { subagents: 0, guardian_reviews: reviews }],
      ["all", ids(...Object.keys(ORIGIN_CASES)), undefined],
    ]) {
      const manifests = [];
      const api = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, `api-${sessionFilter}`), scope: "all", sessionFilter });
      manifests.push(api.manifestPath);
      const out = path.join(home.temp, `cli-${sessionFilter}`);
      await home.cli(["--all", "--session-filter", sessionFilter, "--out", out]);
      manifests.push(path.join(out, "manifest.json"));
      for (const file of manifests) {
        const manifest = JSON.parse(await fs.readFile(file, "utf8"));
        assert.deepEqual(manifest.sessions.map(session => session.session_id).sort(), kept, sessionFilter);
        assert.deepEqual(manifest.session_filter?.left_out, leftOut, sessionFilter);
      }
    }
  } finally { await home.cleanup(); }
});

test("a session whose recorded ID is not usable text blocks no list, picker or export", async () => {
  const review = extra => fromThread("guardian_review", extra);
  const parent = { parent_thread_id: "root" };
  // Equal timestamps make the inventory compare the IDs. No file name holds a UUID.
  const origins = [
    review({ id: 17, ...parent }), review({ session_id: 18, ...parent }), review({ id: 19 }), review({ id: 20 }), fromThread("subagent", { id: 21 }), fromThread("subagent", { id: -1.5, ...parent }),
    review({ id: true, ...parent }), review({ id: { a: 1 }, ...parent }), review({ id: ["x"] }), review({ session_id: ["y"], ...parent }), review({ id: " " }),
  ];
  const files = Object.fromEntries(origins.map((extra, index) => [`rollout-odd-${index}.jsonl`, sessionRows(undefined, oldPath, `Odd answer ${index}.`, { extra })]));
  files["rollout-root.jsonl"] = sessionRows("root", oldPath, "Root answer.");
  const names = Object.keys(files).sort();
  const home = await sessionHome(files);
  try {
    const listed = await home.listed();
    assert.deepEqual(Object.fromEntries(names.map(name => [name, listed[name]?.session_group])), Object.fromEntries(names.map(name => [name, "conversation"])), "--list-sessions");
    const inventory = await home.inventory();
    assert.equal(inventory.length, names.length);
    assert.ok(inventory.every(session => session.group === "conversation" && typeof session.sessionId === "string"));
    assert.deepEqual(inventory.filter(session => session.selectable).map(session => session.sessionId), ["root"]);
    for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
      for (const [name, selection, count] of [
        ["filtered", { scope: "all", sessionFilter: "conversations" }, names.length],
        ["unfiltered", { scope: "all" }, names.length],
        ["single", { scope: "sessions", sessionIds: ["root"] }, 1],
      ]) {
        const { manifestPath } = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, `${exportProfile}-${name}`), exportProfile, ...selection });
        assert.equal(JSON.parse(await fs.readFile(manifestPath, "utf8")).sessions.length, count, `${exportProfile} ${name}`);
      }
    }
  } finally { await home.cleanup(); }
});

test("two sources with the same numeric ID do not block another session", async () => {
  const home = await sessionHome({
    "rollout-first.jsonl": sessionRows(17, oldPath, "First answer."),
    "rollout-second.jsonl": sessionRows(17, renamedPath, "Second answer."),
    "rollout-root.jsonl": sessionRows("root", oldPath, "Root answer."),
  });
  try {
    assert.deepEqual((await home.inventory()).map(session => [session.sessionId, session.selectable]), [["17", false], ["17", false], ["root", true]]);
    const { rows } = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, "out"), scope: "sessions", sessionIds: ["root"] });
    assert.deepEqual(rows.map(row => row.session_id), ["root"]);
  } finally { await home.cleanup(); }
});

test("a timestamp that is not text blocks no list, picker or export", async () => {
  // Each place reaches another sort: the inventory and the index of the archive.
  const damagedRows = (id, place, value) => sessionRows(id, renamedPath, `${id} answer.`).map((row, index) => place === "session"
    ? (index ? row : { ...row, payload: { ...row.payload, timestamp: value } })
    : { ...row, timestamp: value });
  for (const [place, values] of [["session", [17, 1785578400000]], ["records", [17, true, { a: 1 }]]]) {
    for (const value of values) {
      // Damaged files before, between and after the others: the order decides which one a sort asks first.
      const home = await sessionHome({
        "rollout-a.jsonl": damagedRows("damaged-a", place, value),
        "rollout-b.jsonl": sessionRows("session-b", oldPath, "B."),
        "rollout-c.jsonl": damagedRows("damaged-c", place, value),
        "rollout-d.jsonl": sessionRows("session-d", oldPath, "D."),
        "rollout-e.jsonl": damagedRows("damaged-e", place, value),
      });
      const label = `${place} ${JSON.stringify(value)}`;
      const all = ["damaged-a", "damaged-c", "damaged-e", "session-b", "session-d"];
      try {
        assert.equal(Object.keys(await home.listed()).length, 5, label);
        assert.deepEqual((await home.inventory()).filter(session => session.selectable).map(session => session.sessionId).sort(), all, label);
        for (const [name, selection, expected] of [
          ["single", { scope: "sessions", sessionIds: ["session-b"] }, ["session-b"]],
          ["damaged", { scope: "sessions", sessionIds: ["damaged-a"] }, ["damaged-a"]],
          ["project", { scope: "recorded-project", recordedProjectPath: oldPath }, ["session-b", "session-d"]],
          ["all", { scope: "all" }, all],
          ["filtered", { scope: "all", sessionFilter: "conversations", exportProfile: "readable" }, all],
        ]) {
          const { manifestPath } = await exportArchive({ codexHome: home.codexHome, outputDirectory: path.join(home.temp, name), ...selection });
          assert.deepEqual(JSON.parse(await fs.readFile(manifestPath, "utf8")).sessions.map(session => session.session_id).sort(), expected, `${label} ${name}`);
        }
      } finally { await home.cleanup(); }
    }
  }
});

test("a single nested Guardian review without content is grouped like in a complete export", async () => {
  const id = n => `eeeeeeee-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const [root, middle, review, orphan, disputed, twinParent, twinReview] = [1, 2, 3, 4, 5, 6, 7].map(id);
  const link = (parent, spawnParent) => ({ ...fromThread("subagent", fromSubagent(spawnedBy(spawnParent))), session_id: root, ...(parent === undefined ? {} : { parent_thread_id: parent }) });
  // Each parent gets a review of its own: [origin of the parent, whether the review is confirmed].
  const parents = {
    [id(20)]: [link(root, root), true],
    [id(21)]: [link(undefined, root), true],
    [id(22)]: [link(undefined, id(21)), true],
    [id(23)]: [link(root, id(97)), false],
    [id(24)]: [link(id(97), root), false],
    [id(25)]: [link(undefined, id(26)), false],
    [id(26)]: [link(undefined, id(25)), false],
    [id(27)]: [link(undefined, id(27)), false],
    [id(28)]: [link(undefined, id(99)), false],
    [id(29)]: [link(undefined, 17), false],
    [id(30)]: [link(17, root), false],
    [id(31)]: [link(false, root), false],
    [id(32)]: [link(undefined, id(23)), false],
  };
  const reviewOf = parent => parent.replace("eeeeeeee", "ffffffff");
  const encrypted = { type: "response_item", timestamp: "2026-08-01T10:00:00Z", payload: { type: "compaction", encrypted_content: "opaque-fixture-content" } };
  const silent = (key, extra) => [sessionRows(key, oldPath, "", { extra })[0], encrypted];
  const nested = { ...GUARDIAN, session_id: root, parent_thread_id: middle };
  const spawned = link(root, root);
  const home = await sessionHome({
    [`rollout-${root}.jsonl`]: sessionRows(root, oldPath, "Main answer.", { extra: { thread_source: "user" } }),
    [`rollout-${middle}.jsonl`]: sessionRows(middle, oldPath, "Subagent answer.", { extra: spawned }),
    [`rollout-${review}.jsonl`]: silent(review, nested),
    [`rollout-${orphan}.jsonl`]: silent(orphan, { ...nested, parent_thread_id: id(99) }),
    [`rollout-${disputed}.jsonl`]: silent(disputed, { ...nested, session_id: id(98) }),
    // Two different sources for one parent ID prove nothing.
    [`rollout-a-${twinParent}.jsonl`]: sessionRows(twinParent, oldPath, "One.", { extra: spawned }),
    [`rollout-b-${twinParent}.jsonl`]: sessionRows(twinParent, oldPath, "Two.", { extra: { ...spawned, session_id: id(97), parent_thread_id: id(97) } }),
    [`rollout-${twinReview}.jsonl`]: silent(twinReview, { ...nested, parent_thread_id: twinParent }),
    ...Object.fromEntries(Object.entries(parents).flatMap(([parent, [extra]]) => [
      [`rollout-${parent}.jsonl`, sessionRows(parent, childPath, "Parent answer.", { extra })],
      [`rollout-${reviewOf(parent)}.jsonl`, silent(reviewOf(parent), { ...nested, parent_thread_id: parent }).with(0, sessionRows(reviewOf(parent), childPath, "", { extra: { ...nested, parent_thread_id: parent } })[0])],
    ])),
  });
  const { createReadStream } = fsCore;
  const streamed = [];
  fsCore.createReadStream = (file, ...rest) => { streamed.push(path.basename(String(file))); return createReadStream(file, ...rest); };
  try {
    const { codexHome, temp } = home;
    for (const [key, grouped] of [[review, true], [orphan, false], [disputed, false], [twinReview, false]]) {
      const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, `one-${key}`), scope: "sessions", sessionIds: [key] });
      const html = await fs.readFile(result.htmlIndexPath, "utf8");
      assert.equal(result.exportedSessionCount, 1);
      assert.equal(html.includes('<details id="guardian-reviews">'), grouped, key);
    }
    for (const [parent, [, grouped]] of Object.entries(parents)) {
      const key = reviewOf(parent);
      streamed.length = 0;
      const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, `one-${key}`), scope: "sessions", sessionIds: [key] });
      assert.equal((await fs.readFile(result.htmlIndexPath, "utf8")).includes('<details id="guardian-reviews">'), grouped, `single export below ${parent}`);
      assert.ok(streamed.includes(`rollout-${key}.jsonl`));
      // The inventory always compares the two files that share an ID.
      const others = streamed.filter(name => name.startsWith("rollout-") && !name.includes(key) && !name.includes(twinParent));
      assert.deepEqual(others, [], "no other session is read beyond its first record");
    }
    const complete = await exportArchive({ codexHome, outputDirectory: path.join(temp, "complete"), scope: "recorded-project", recordedProjectPath: childPath });
    const [main, reviews = ""] = (await fs.readFile(complete.htmlIndexPath, "utf8")).split('<details id="guardian-reviews">');
    const { sessions } = JSON.parse(await fs.readFile(complete.manifestPath, "utf8"));
    for (const [parent, [, grouped]] of Object.entries(parents)) {
      const { raw_export_file: file } = sessions.find(session => session.session_id === reviewOf(parent));
      const href = `href="${file.replaceAll("\\", "/")}"`;
      assert.equal(reviews.includes(href), grouped, `complete export below ${parent}`);
      assert.equal(main.includes(href), !grouped, `complete export below ${parent}`);
    }
  } finally {
    fsCore.createReadStream = createReadStream;
    await home.cleanup();
  }
});
