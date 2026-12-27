// Shared by the npm package and the VSIX: checks the installed runtime dependencies
// against package-lock.json and renders one license overview for both.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Reviewed notices for exact versions whose npm package lacks them and for the Unicode data, with the SHA-256 of their text
// with LF line endings. A new version or a changed text needs a new review.
const DOCUMENTED_NOTICES = new Map([
  ["brotli@1.3.3", "657e4a0991f97cbd3debe89a0b1d648c69d07cd46d5e62fdbd000bb91f96beaf"],
  ["dfa@1.2.0", "6b79cd64bf491daa3d22891d8aa55add2d4938db29a423d4c4d58b5c89ea2586"],
  ["fontkit@2.0.4", "a0470a77624648822df390d4676d75bbf57728bdca3347be7be251d950886409"],
  ["unicode-data", "262924b9666458c043d7388f8f85d34d254f09dda0e3f1760f264e9b4efad67c"],
]);
const NOTICE_DIRECTORY = fileURLToPath(new URL("./third-party-notices/", import.meta.url));
const MIT_TEXT = /Permission is hereby granted, free of charge,.+THE SOFTWARE IS PROVIDED "AS IS".+OTHER DEALINGS IN THE SOFTWARE\./i;
const FONTS = [
  ["Bundled font assets", "Noto Sans 2.015 and Noto Sans Mono 2.014", "OFL.txt"],
  ["Bundled symbol font assets", "Noto Sans Symbols 2.003 and Noto Sans Symbols 2 2.008", "OFL-SYMBOLS.txt"],
  ["Bundled monochrome emoji font asset", "Noto Emoji 3.002 at Google Fonts commit ade3d1533e06b2b1462ffcde8e08b129627ca360", "OFL-EMOJI.txt"],
];

export function compareOrdinal(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseJsonFile(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error?.message || error}`, { cause: error });
  }
}

function sortObject(value) {
  return Object.fromEntries(Object.entries(value || {}).sort(([left], [right]) => compareOrdinal(left, right)));
}

export function productionPackages(packageLock) {
  return Object.entries(packageLock.packages)
    .filter(([key, value]) => key.startsWith("node_modules/") && value?.dev !== true)
    .sort(([left], [right]) => compareOrdinal(left, right));
}

export function validateProductionLock(packageJson, packageLock) {
  if (!Number.isSafeInteger(packageLock?.lockfileVersion) || packageLock.lockfileVersion < 3 || !packageLock.packages || typeof packageLock.packages !== "object") {
    throw new Error("package-lock.json must be a reproducible npm lockfileVersion 3 package map");
  }
  const declared = packageJson.dependencies || {};
  const locked = packageLock.packages[""]?.dependencies || {};
  if (JSON.stringify(sortObject(declared)) !== JSON.stringify(sortObject(locked))) throw new Error("package.json production dependencies differ from package-lock.json");
  for (const script of ["preinstall", "install", "postinstall"]) {
    if (typeof packageJson.scripts?.[script] === "string") throw new Error(`Root package contains an install script: ${script}`);
  }
  for (const [lockPath, entry] of Object.entries(packageLock.packages)) {
    if (!lockPath.startsWith("node_modules/") || entry?.dev === true) continue;
    if (typeof entry.version !== "string" || !entry.version || typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha512-")) {
      throw new Error(`Production dependency lacks a reproducible version or SHA-512 lock entry: ${lockPath}`);
    }
    if (typeof entry.resolved !== "string" || !entry.resolved.startsWith("https://registry.npmjs.org/")) {
      throw new Error(`Production dependency has an unexpected resolution source: ${lockPath}`);
    }
    if (entry.hasInstallScript === true) throw new Error(`Production dependency declares an install script: ${lockPath}`);
  }
}

function validateInstalledProductionPackage(lockPath, lockEntry, installedPackage) {
  const expectedName = lockEntry.name || lockPath.slice(lockPath.lastIndexOf("node_modules/") + "node_modules/".length);
  if (installedPackage.name !== expectedName || installedPackage.version !== lockEntry.version) {
    throw new Error(`Installed production dependency differs from package-lock.json: ${lockPath}`);
  }
  for (const script of ["preinstall", "install", "postinstall"]) {
    if (typeof installedPackage.scripts?.[script] === "string") throw new Error(`Production dependency contains an install script: ${installedPackage.name} (${script})`);
  }
}

// Reads the package.json of an installed dependency and checks it against its lockfile entry.
export async function readInstalledPackage(repoRoot, lockPath, lockEntry) {
  const source = await fs.readFile(path.join(repoRoot, ...lockPath.split("/"), "package.json"), "utf8").catch((error) => {
    if (error?.code !== "ENOENT") throw error;
    throw new Error(`Production dependency is not installed: ${lockPath}. Run "npm ci" first.`, { cause: error });
  });
  const installedPackage = parseJsonFile(source, `${lockPath}/package.json`);
  validateInstalledProductionPackage(lockPath, lockEntry, installedPackage);
  return installedPackage;
}

// npm bundles whatever is installed, so a missing, different or additional copy must stop the package.
export async function verifyInstalledDependencies(repoRoot, packageJson, packageLock) {
  validateProductionLock(packageJson, packageLock);
  const dependencies = JSON.stringify(Object.keys(packageJson.dependencies || {}).sort(compareOrdinal));
  for (const [file, manifest] of [["package.json", packageJson], ["package-lock.json", packageLock.packages[""]]]) {
    const bundled = Array.isArray(manifest.bundleDependencies) ? [...manifest.bundleDependencies].sort(compareOrdinal) : [];
    if (JSON.stringify(bundled) !== dependencies) throw new Error(`bundleDependencies in ${file} must list every runtime dependency exactly once`);
  }
  for (const [lockPath, lockEntry] of productionPackages(packageLock)) {
    await readInstalledPackage(repoRoot, lockPath, lockEntry);
    for (const nested of await nestedPackages(repoRoot, lockPath)) {
      if (!packageLock.packages[nested]) throw new Error(`Installed dependency is not in package-lock.json: ${nested}. Run "npm ci" first.`);
    }
  }
}

async function nestedPackages(repoRoot, lockPath) {
  const root = `${lockPath}/node_modules`;
  const names = async (relative) => (await fs.readdir(path.join(repoRoot, ...relative.split("/"))).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  })).filter((name) => !name.startsWith("."));
  const packages = [];
  for (const name of await names(root)) {
    if (name.startsWith("@")) packages.push(...(await names(`${root}/${name}`)).map((scoped) => `${root}/${name}/${scoped}`));
    else packages.push(`${root}/${name}`);
  }
  return packages;
}

export async function renderThirdPartyLicenses(repoRoot, packageLock) {
  const sections = [
    "Third-party production dependencies and fonts bundled with this package",
    "Generated deterministically from package-lock.json and installed package metadata.",
    "",
  ];
  for (const [lockPath, lockEntry] of productionPackages(packageLock)) {
    const installedPackage = await readInstalledPackage(repoRoot, lockPath, lockEntry);
    const notices = await licenseNotices(repoRoot, lockPath, installedPackage);
    sections.push(
      `Package: ${installedPackage.name}@${installedPackage.version}`,
      `Declared license: ${String(installedPackage.license || lockEntry.license || "UNKNOWN")}`,
      `Source: ${notices.map((notice) => notice.source).join(", ")}`,
    );
    for (const notice of notices) sections.push("", notice.text, "");
    sections.push("----", "");
  }
  sections.push("Bundled Unicode data", "Declared license: Unicode License V3", "Source: documented notice for unicode-data", "", await readDocumentedNotice("unicode-data"), "", "----", "");
  for (const [title, fonts, file] of FONTS) {
    const text = await fs.readFile(path.join(repoRoot, "fonts", file), "utf8");
    sections.push(title, fonts, "Declared license: SIL Open Font License 1.1", `Source: fonts/${file}`, "", text, "", "----", "");
  }
  return `${sections.join("\n").replaceAll("\r\n", "\n").trimEnd()}\n`;
}

async function readDocumentedNotice(id) {
  const text = (await fs.readFile(path.join(NOTICE_DIRECTORY, `${id.replace("@", "-")}.txt`), "utf8")).replaceAll("\r\n", "\n");
  if (createHash("sha256").update(text).digest("hex") !== DOCUMENTED_NOTICES.get(id)) {
    throw new Error(`The documented notice for ${id} differs from its reviewed text.`);
  }
  return text;
}

async function licenseNotices(repoRoot, lockPath, { name, version }) {
  const packageRoot = path.join(repoRoot, ...lockPath.split("/"));
  const read = async (file) => ({ source: `${lockPath}/${file}`, text: await fs.readFile(path.join(packageRoot, file), "utf8") });
  const files = (await fs.readdir(packageRoot)).sort(compareOrdinal);
  const licenseFiles = files.filter((file) => /^(?:license|copying|notice)/i.test(file));
  if (licenseFiles.length) return Promise.all(licenseFiles.map(read));

  const id = `${name}@${version}`;
  if (DOCUMENTED_NOTICES.has(id)) return [{ source: `documented notice for ${id}`, text: await readDocumentedNotice(id) }];

  // Some packages carry the complete license text only in their README.
  const readme = files.find((file) => /^readme/i.test(file));
  const notice = readme && await read(readme);
  if (notice && MIT_TEXT.test(notice.text.replace(/\s+/g, " "))) return [notice];
  throw new Error(`${id} contains no complete license text. Add a reviewed notice to scripts/third-party-notices.`);
}
