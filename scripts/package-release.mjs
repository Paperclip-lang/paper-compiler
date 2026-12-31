import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { archivePlatform, assertTarget, buildDirectory, executableSuffix, run, windowsTarget } from "../bin/host.mjs";
import { bundledWindowsOpenSsl } from "../bin/openssl.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function packageRelease(target, runnerSource) {
  const windows = target === windowsTarget;
  const name = "paper-" + archivePlatform(target);
  const archive = name + (windows ? ".zip" : ".tar.gz");
  const release = join(root, "build", "release");
  mkdirSync(release, { recursive: true });
  const staging = mkdtempSync(join(release, ".package-"));
  try {
    const packageRoot = join(staging, name);
    mkdirSync(packageRoot);
    for (const directory of ["runtime", "examples", "specs"]) {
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
    const bin = join(packageRoot, "bin");
    const runner = join(bin, "paper" + executableSuffix(target));
    mkdirSync(bin);
    run(process.execPath, [join(root, "bin", "paper.mjs"), "build", runnerSource, "--target", target, "-O2", "-o", runner]);
    if (windows) writeFileSync(join(bin, "paper.cmd"), '@echo off\r\n"%~dp0paper.exe" %*\r\nexit /b %errorlevel%\r\n');
    writeFileSync(join(packageRoot, "VERSION"), (process.env.PAPER_RELEASE_VERSION ?? "dev").replace(/^v(?=\d)/, "") + "\n");
    if (!windows) {
      chmodSync(join(into, compiler), 0o755);
      chmodSync(runner, 0o755);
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

    if (windows && process.platform === "win32") run("tar.exe", ["-a", "-cf", archive, name], { cwd: staging });
    else if (windows) run("zip", ["-qr", archive, name], { cwd: staging });
    else run("tar", ["-czf", archive, name], { cwd: staging });
    const destination = join(release, archive);
    renameSync(join(staging, archive), destination);
    console.log(destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length < 3 || process.argv.length > 4) {
    throw new Error("usage: node scripts/package-release.mjs <target> [runner/main.paper]");
  }
  const runnerSource = process.argv[3] ? resolve(process.argv[3]) : join(root, "../paperclip-paper/runner/main.paper");
  packageRelease(assertTarget(process.argv[2]), runnerSource);
} catch (error) {
  console.error("paper: " + error.message);
  process.exitCode = 1;
}
