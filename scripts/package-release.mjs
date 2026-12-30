import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTarget, buildDirectory, executableSuffix, run, windowsTarget } from "../bin/host.mjs";
import { bundledWindowsOpenSsl } from "../bin/openssl.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function packageRelease(target) {
  const windows = target === windowsTarget;
  const name = windows ? "paper-windows-x64" : "paper-linux-x64";
  const archive = name + (windows ? ".zip" : ".tar.gz");
  const release = join(root, "build", "release");
  mkdirSync(release, { recursive: true });
  const staging = mkdtempSync(join(release, ".package-"));
  try {
    const packageRoot = join(staging, name);
    mkdirSync(packageRoot);
    for (const directory of ["bin", "runtime", "examples", "specs"]) {
      cpSync(join(root, directory), join(packageRoot, directory), { recursive: true });
    }
    for (const file of ["README.md", "LICENSE"]) {
      copyFileSync(join(root, file), join(packageRoot, file));
    }

    const from = buildDirectory(root, target);
    const into = buildDirectory(packageRoot, target);
    mkdirSync(into, { recursive: true });
    const compiler = "stage2" + executableSuffix(target);
    for (const file of [compiler, "libpaper-bootstrap.so", ...(windows ? ["libpaper-bootstrap.dll"] : [])]) {
      copyFileSync(join(from, file), join(into, file));
    }
    if (!windows) {
      chmodSync(join(into, compiler), 0o755);
      chmodSync(join(packageRoot, "bin", "paper"), 0o755);
    }

    if (windows) {
      const { headers, libraries } = bundledWindowsOpenSsl(root, process.env.PAPER_CLANG || "clang");
      const prefix = join(packageRoot, "build", "openssl", "windows");
      const lib = join(prefix, "lib");
      mkdirSync(lib, { recursive: true });
      cpSync(headers, join(prefix, "include"), { recursive: true });
      for (const library of libraries) copyFileSync(library, join(lib, basename(library)));
      copyFileSync(join(root, "third_party", "openssl", "LICENSE.txt"), join(prefix, "LICENSE.txt"));
    }

    if (windows) run("zip", ["-qr", archive, name], { cwd: staging });
    else run("tar", ["-czf", archive, name], { cwd: staging });
    const destination = join(release, archive);
    renameSync(join(staging, archive), destination);
    console.log(destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length !== 3) throw new Error("usage: node scripts/package-release.mjs <target>");
  packageRelease(assertTarget(process.argv[2]));
} catch (error) {
  console.error("paper: " + error.message);
  process.exitCode = 1;
}
