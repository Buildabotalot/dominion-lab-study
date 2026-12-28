import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
export async function runtimeSourceDigest() {
  const hash = createHash("sha256");
  const directory = new URL("./", import.meta.url);
  for (const name of (await readdir(directory)).filter((x) => x.endsWith(".js")).sort()) {
    hash.update(name); hash.update(await readFile(new URL(name, directory)));
  }
  return hash.digest("hex");
}
