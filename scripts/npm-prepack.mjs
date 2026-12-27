// Runs before npm packs or publishes the package. It stops if the installed runtime
// dependencies differ from the lockfile and writes the license overview for the package.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseJsonFile, renderThirdPartyLicenses, verifyInstalledDependencies } from "./third-party-licenses.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (name) => parseJsonFile(await fs.readFile(path.join(repoRoot, name), "utf8"), name);

try {
  const packageJson = await readJson("package.json");
  const packageLock = await readJson("package-lock.json");
  await verifyInstalledDependencies(repoRoot, packageJson, packageLock);
  await fs.writeFile(path.join(repoRoot, "THIRD_PARTY_LICENSES.txt"), await renderThirdPartyLicenses(repoRoot, packageLock));
} catch (error) {
  console.error(`The npm package was not built. ${error.message}`);
  process.exitCode = 1;
}
