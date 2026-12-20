import { createHash } from "node:crypto";

import { normalizeSessionReference } from "./asset-store.mjs";
import { ExportError } from "./export-error.mjs";

// Leaves room for the "~<n>" suffix of a repeated key.
export const MAX_RECORDED_KEY_LENGTH = 128;

// Archive keys must be unique across the whole archive: manifest rows and
// asset uses refer to them. A base that occurs once is its key. Repeated
// bases get "<base>~<n>", skipping every key that is a base or already
// assigned, so a derived key never equals another session's key. Every key
// must be a session reference the asset manifest stores unchanged.
export function assignArchiveKeys(ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  const taken = new Set(ids);
  const next = new Map();
  const keys = ids.map((id) => {
    if (counts.get(id) === 1) return id;
    let ordinal = next.get(id) || 1;
    while (taken.has(`${id}~${ordinal}`)) ordinal += 1;
    const key = `${id}~${ordinal}`;
    taken.add(key);
    next.set(id, ordinal + 1);
    return key;
  });
  if (keys.some((key) => normalizeSessionReference(key) !== key)) throw new ExportError("ARCHIVE_KEY_INVALID", "An archive session key is not a stable session reference");
  if (new Set(keys).size !== keys.length) throw new ExportError("ARCHIVE_KEY_COLLISION", "Archive session keys are not unique");
  return keys;
}

// Codex sessions can have an ID the asset store rejects, or none. An ID it
// accepts unchanged stays the key. Any other session gets a key derived from
// its recorded ID, or from its path below the session root if it has no ID.
// A derived key never takes the key of a session that keeps its own ID.
export function assignCodexArchiveKeys(sessions) {
  const accepted = ({ id }) => typeof id === "string" && id !== "" && id.isWellFormed() && normalizeSessionReference(id) === id;
  const counts = new Map();
  for (const { id } of sessions) counts.set(id, (counts.get(id) || 0) + 1);
  const kept = sessions.map((session) => accepted(session) && (counts.get(session.id) === 1 || session.id.length <= MAX_RECORDED_KEY_LENGTH));
  const reserved = new Set(sessions.filter((_session, index) => kept[index]).map(({ id }) => id));
  return assignArchiveKeys(sessions.map(({ id, sourcePath }, index) => {
    if (kept[index]) return id;
    const derive = (text) => `${id ? "id" : "no-id"}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
    let base = derive(id ? JSON.stringify(id) : sourcePath);
    while (reserved.has(base)) base = derive(base);
    return base;
  }));
}
