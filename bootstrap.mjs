import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTarget, buildDirectory, clangTargetArguments, compilerRun, executableSuffix, isLinux, linuxTarget, macTarget,
  nativeTarget, run, winRunner, windowsTarget } from "./bin/host.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

function options(args) {
  let reference;
  let seedC;
  let target = nativeTarget;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--target" && i + 1 < args.length) target = assertTarget(args[++i]);
    else if (args[i] === "--seed-c" && i + 1 < args.length) seedC = realpathSync(args[++i]);
    else if (!reference && !args[i].startsWith("-")) reference = args[i];
    else throw new Error("usage: node bootstrap.mjs [paper-lang directory] [--seed-c compiler.c] [--target triple]");
  }
  assertTarget(target);
  if (target !== nativeTarget && target !== windowsTarget) throw new Error("bootstrap requires a host for " + target);
  if (!seedC && target !== linuxTarget && target !== windowsTarget) {
    throw new Error("bootstrap for " + target + " requires --seed-c from an x64 bootstrap of the same source revision");
  }
  return { reference: seedC ? undefined : realpathSync(reference ?? join(root, "../paper-lang")), seedC, target };
}

function bootstrap(args) {
  const { reference, seedC, target } = options(args);
  winRunner(target);
  const windows = target === windowsTarget;
  const clang = process.env.PAPER_CLANG || "clang";
  const runtime = join(root, "runtime");
  const source = join(root, "src", "main.paper");
  const build = buildDirectory(root, target);
  const referenceCli = reference && join(reference, "dist", "cli.js");
  if (referenceCli && !existsSync(referenceCli)) {
    const npm = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm";
    const prefix = process.platform === "win32" ? ["/d", "/c", "npm.cmd"] : [];
    run(npm, [...prefix, "ci"], { cwd: reference });
    run(npm, [...prefix, "run", "build"], { cwd: reference });
  }

  mkdirSync(build, { recursive: true });
  const staging = mkdtempSync(join(build, ".bootstrap."));
  const stage = id => join(staging, "stage" + id + executableSuffix(target));
  const common = [...clangTargetArguments(target), "-O2"];
  const bridge = windows ? "libpaper-bootstrap.dll" : "libpaper-bootstrap.so";
  const stages = [bridge, "stage1", "stage2", "stage3", "stage2.c", "stage3.c"];
  try {
    const bridgeFlags = windows ? ["-Wl,--export-all-symbols"] : ["-fPIC"];
    const shared = target === macTarget ? "-dynamiclib" : "-shared";
    run(clang, [...common, "-std=gnu11", "-Wall", "-Wextra", "-Werror", shared, ...bridgeFlags,
      ...["bootstrap.c", "json.c", "memory.c"].map(file => join(runtime, file)), "-lm", "-o", join(staging, bridge)]);
    if (windows) {
      // The Paper FFI declarations use the same explicit filename on both hosts.
      // LoadLibraryW accepts that filename for a PE DLL.
      copyFileSync(join(staging, bridge), join(staging, "libpaper-bootstrap.so"));
      stages.push("libpaper-bootstrap.so");
    }
    const assemble = (id, input) => {
      run(clang, [...common, "-std=gnu11", "-I", runtime, input,
        ...(isLinux(target) ? ["-ldl"] : []), "-lm", "-o", stage(id)]);
    };
    if (seedC) assemble(1, seedC);
    else run(process.execPath, [referenceCli, "build", source, "--target", target, "-O2", "-o", stage(1)], {
      cwd: root, env: { ...process.env, PAPER_CLANG: clang },
    });

    const emit = (id, name) => {
      const status = compilerRun(stage(id), target, source, { cwd: staging, output: join(staging, name) });
      if (status !== 0) throw new Error("stage " + id + " exited with status " + status);
    };
    emit(1, "stage2.c");
    assemble(2, join(staging, "stage2.c"));
    emit(2, "stage3.c");
    const generated = readFileSync(join(staging, "stage2.c"));
    if (!generated.equals(readFileSync(join(staging, "stage3.c")))) throw new Error("bootstrap mismatch between stage 1 and stage 2");
    assemble(3, join(staging, "stage3.c"));
    emit(3, "verified.c");
    if (!generated.equals(readFileSync(join(staging, "verified.c")))) throw new Error("bootstrap mismatch between stage 2 and stage 3");

    for (const artifact of stages) {
      const name = /^stage[123]$/.test(artifact) ? artifact + executableSuffix(target) : artifact;
      renameSync(join(staging, name), join(build, name));
    }
    console.log("Bootstrap verified (" + target + "): stage 2 and stage 3 emit identical C from the Paper compiler source.");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  bootstrap(process.argv.slice(2));
} catch (error) {
  console.error("paper: " + error.message);
  process.exitCode = 1;
}
