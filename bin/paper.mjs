import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTarget, buildDirectory, clangTargetArguments, compilerRun, execute, executableSuffix,
  isDarwin, isLinux, nativeTarget, run, windowsTarget } from "./host.mjs";
import { bundledWindowsOpenSsl, staticOpenSsl } from "./openssl.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const compilerTarget = process.env.PAPER_WINDOWS_RUNNER ? windowsTarget : nativeTarget;
const clang = process.env.PAPER_CLANG || "clang";
const usage = [
  "Usage",
  "  paper check <source.paper>",
  "  paper run <source.paper> [-O0|-O2] [-- arguments...]",
  "  paper build <source.paper> [-O0|-O2] [--emit native|shared|c|llvm-ir|llvm-bc|boogie] [-o output] [--target triple]",
  "  paper emit-ir <source.paper> [--stage hir|mir|c|llvm] [-O0|-O2] [--target triple]",
  "  Native link options: --static-ffi library archive, --link-archive archive, --link-lib name",
  "  --no-stack-trace  Return empty exception stack traces",
].join("\n");

function archivePath(value) {
  const file = resolve(value);
  if (![".a", ".lib"].includes(extname(file).toLowerCase()) ||
      !existsSync(file) || !statSync(file).isFile()) {
    throw new Error("expected a static archive: " + value);
  }
  return file;
}

function options(args) {
  const [command, filename, ...flags] = args;
  if (!["check", "run", "build", "emit-ir"].includes(command)) throw new Error("unknown command " + command);
  const source = filename && existsSync(filename) ? realpathSync(filename) : "";
  if (extname(source) !== ".paper" || !statSync(source).isFile()) {
    throw new Error("expected a .paper file");
  }
  const opts = { command, source, target: compilerTarget, opt: "-O0", format: "native", stage: "llvm", args: [],
    staticFfi: new Map(), link: [], stackTrace: true };
  const canLink = command === "build" || command === "run";
  while (flags.length) {
    const flag = flags.shift();
    if (flag === "--" && command === "run") {
      opts.args = flags;
      break;
    }
    if (flag === "-O0" || flag === "-O2") opts.opt = flag;
    else if (flag === "--no-stack-trace") opts.stackTrace = false;
    else if (flag === "-o" && command === "build" && flags.length) opts.output = resolve(flags.shift());
    else if (flag === "--emit" && command === "build" && flags.length) opts.format = flags.shift();
    else if (flag === "--stage" && command === "emit-ir" && flags.length) opts.stage = flags.shift();
    else if (flag === "--target" && (command === "build" || command === "emit-ir") && flags.length) opts.target = assertTarget(flags.shift());
    else if (flag === "--static-ffi" && canLink && flags.length >= 2) {
      const library = flags.shift();
      if (!library || opts.staticFfi.has(library)) throw new Error("expected a unique FFI library name");
      opts.staticFfi.set(library, "-DPAPER_STATIC_FFI_" + Buffer.from(library).toString("hex"));
      opts.link.push(archivePath(flags.shift()));
    } else if (flag === "--link-archive" && canLink && flags.length) opts.link.push(archivePath(flags.shift()));
    else if (flag === "--link-lib" && canLink && flags.length) {
      const name = flags.shift();
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name)) throw new Error("invalid link library name: " + name);
      opts.link.push("-l" + name);
    }
    else throw new Error("unknown option " + flag);
  }
  if (!["native", "shared", "c", "llvm-ir", "llvm-bc", "boogie"].includes(opts.format)) throw new Error("unsupported format " + opts.format);
  if (opts.format !== "native" && opts.format !== "shared" && opts.link.length) {
    throw new Error("native link options require native or shared output");
  }
  if (!["hir", "mir", "c", "llvm"].includes(opts.stage)) throw new Error("unsupported IR stage " + opts.stage);
  return opts;
}

function openSslArguments(target) {
  const configured = process.env.PAPER_OPENSSL_ROOT;
  const windows = target === windowsTarget;
  if (configured || windows || isDarwin(target)) {
    let installation;
    if (configured) installation = staticOpenSsl(resolve(configured));
    else if (windows) installation = staticOpenSsl(join(root, "build", "openssl", "windows")) ?? bundledWindowsOpenSsl(root, clang);
    else {
      const metadata = spawnSync("pkg-config", ["--variable=prefix", "openssl"], { encoding: "utf8" });
      if (metadata.status === 0 && metadata.stdout.trim()) installation = staticOpenSsl(metadata.stdout.trim());
    }
    if (!installation) {
      throw new Error("PAPER_OPENSSL_ROOT must point to a target OpenSSL installation with static archives");
    }
    const { headers, libraries } = installation;
    const system = windows ? ["-lcrypt32", "-lbcrypt", "-ladvapi32", "-luser32", "-lws2_32"]
      : isLinux(target) ? ["-pthread", "-ldl"] : [];
    return ["-I", headers, ...libraries, ...system];
  }
  const metadata = spawnSync("pkg-config", ["--static", "--cflags", "--libs", "openssl"], { encoding: "utf8" });
  if (metadata.status !== 0) throw new Error("install the OpenSSL development package and pkg-config or set PAPER_OPENSSL_ROOT");
  return metadata.stdout.trim().split(/\s+/).map(argument =>
    argument === "-lssl" || argument === "-lcrypto" ? "-l:lib" + argument.slice(2) + ".a" : argument);
}

function runtimeArguments(source, target, shared = false) {
  const fd = openSync(source, "r");
  let features;
  try {
    const header = Buffer.alloc(512);
    features = new Set(header.subarray(0, readSync(fd, header)).toString().split("\n"));
  } finally {
    closeSync(fd);
  }
  const args = ["-lm"];
  for (const [define, file] of [
    ["P_MEMORY_DOMAINS", "memory.c"],
    ["P_ASYNC", "async.c"],
    ["P_SYNCHRONIZATION", "synchronization.c"],
    ["P_JSON", "json.c"],
    ["P_FS", "fs.c"],
    ["P_PATH", "path.c"],
    ["P_PROCESS", "process.c"],
    ["P_CHILD_PROCESS", "child_process.c"],
    ["P_NET", "net.c"],
    ["P_HTTP", "http.c"],
    ["P_IO", "io.c"],
  ]) {
    if (!features.has("#define " + define + " 1")) continue;
    args.push(join(root, "runtime", file));
  }
  const uses = feature => features.has("#define " + feature + " 1");
  if (!shared && target === windowsTarget && uses("P_PROCESS")) args.push("-municode");
  if (target !== windowsTarget && uses("P_CHILD_PROCESS") && !uses("P_PROCESS")) {
    args.push(join(root, "runtime", "process.c"));
  }
  if (isLinux(target) && ["P_SYNCHRONIZATION", "P_PROCESS", "P_CHILD_PROCESS", "P_IO"].some(uses)) {
    args.push("-pthread");
  }
  if (uses("P_NET")) args.push(...(target === windowsTarget ? ["-lws2_32", "-ldnsapi"] : ["-lresolv"]));
  if (uses("P_HTTP")) args.push(join(root, "runtime", "tls.c"), ...openSslArguments(target));
  if (isLinux(target)) args.push("-ldl");
  return args;
}

function artifactDestination(path) {
  const resolved = existsSync(path) ? realpathSync(path) : path;
  if (extname(resolved).toLowerCase() === ".paper") {
    throw new Error("refusing to overwrite a Paper source file");
  }
  return resolved;
}

function publishArtifact(artifact, destination) {
  const directory = dirname(destination);
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, ".paper-build."));
  const temporary = join(staging, basename(destination));
  try {
    copyFileSync(artifact, temporary);
    renameSync(temporary, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function paper(args) {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    console.log(usage);
    return 0;
  }
  const opts = options(args);
  const build = buildDirectory(root, compilerTarget);
  const compiler = join(build, "stage2" + executableSuffix(compilerTarget));
  if (!existsSync(compiler)) throw new Error("run node bootstrap.mjs before using the Paper compiler");
  const compile = extras => compilerRun(compiler, compilerTarget, opts.source,
    { cwd: build, runtime: join(root, "runtime"), outputTarget: opts.target, stackTrace: opts.stackTrace, ...extras });
  if (opts.stage === "hir" || opts.stage === "mir") return compile({ stage: opts.stage });

  const work = mkdtempSync(join(build, ".paper."));
  const source = join(work, "program.c");
  const shared = opts.format === "shared";
  const boogie = opts.format === "boogie";
  try {
    const stage = boogie ? "boogie" : shared ? "shared" : opts.command === "check" ? "check" : "";
    const status = compile({ output: source, stage });
    if (status !== 0) return status;
    if (boogie) {
      if (!readFileSync(source, "utf8").startsWith("// Generated from Paper MIR.")) {
        throw new Error("bundled compiler does not support Boogie emission");
      }
      const destination = artifactDestination(opts.output ?? resolve(basename(opts.source, ".paper") + ".bpl"));
      publishArtifact(source, destination);
      console.log(destination);
      return 0;
    }
    if (opts.staticFfi.size) {
      const generated = new Set(readFileSync(source, "utf8").split(/\r?\n/));
      for (const [library, definition] of opts.staticFfi) {
        if (!generated.has("#ifdef " + definition.slice(2))) {
          throw new Error("no FFI declaration matches " + library);
        }
      }
    }
    const cc = [...clangTargetArguments(opts.target), "-std=gnu11", "-Werror=literal-range", opts.opt, "-I", join(root, "runtime"),
      ...opts.staticFfi.values(), source];
    const nativeSuffix = executableSuffix(opts.target);
    if (opts.command === "check") return run(clang, [...cc, "-fsyntax-only"]);
    if (opts.command === "run") {
      const binary = join(work, "program" + nativeSuffix);
      run(clang, [...cc, ...runtimeArguments(source, opts.target), ...opts.link, "-o", binary]);
      return execute(binary, opts.target, { acceptFailure: true, args: opts.args });
    }
    if (opts.command === "emit-ir") {
      if (opts.stage === "llvm") return run(clang, [...cc, "-S", "-emit-llvm", "-o", "-"]);
      // Keep binary stdout semantics on Windows and avoid transcoding the C.
      const file = openSync(source, "r");
      try {
        const buffer = Buffer.alloc(65536);
        for (let count = readSync(file, buffer); count; count = readSync(file, buffer)) {
          process.stdout.write(Buffer.from(buffer.subarray(0, count)));
        }
      } finally {
        closeSync(file);
      }
      return 0;
    }

    const librarySuffix = opts.target === windowsTarget ? ".dll" : isDarwin(opts.target) ? ".dylib" : ".so";
    const suffix = { native: nativeSuffix, shared: librarySuffix, c: ".c", "llvm-ir": ".ll", "llvm-bc": ".bc" }[opts.format];
    const destination = artifactDestination(opts.output ?? resolve(basename(opts.source, ".paper") + suffix));
    if (shared) {
      const outputExtension = extname(destination);
      if (outputExtension.toLowerCase() === ".h") throw new Error("shared library output cannot be a C header");
      const headerDestination = artifactDestination(destination.slice(0, destination.length - outputExtension.length) + ".h");
      if (headerDestination === destination) throw new Error("shared library and header require different output paths");
      const header = join(work, "artifact.h");
      const headerStatus = compile({ output: header, stage: "header" });
      if (headerStatus !== 0) return headerStatus;
      const linkMode = [isDarwin(opts.target) ? "-dynamiclib" : "-shared"];
      if (opts.target !== windowsTarget) linkMode.push("-fPIC", "-fvisibility=hidden");
      if (isLinux(opts.target)) linkMode.push("-Wl,-z,defs", "-Xlinker", "-soname", "-Xlinker", basename(destination));
      if (isDarwin(opts.target)) linkMode.push("-Xlinker", "-install_name", "-Xlinker", "@rpath/" + basename(destination));
      const library = join(work, "library", basename(destination));
      mkdirSync(dirname(library));
      run(clang, [...linkMode, ...cc, ...runtimeArguments(source, opts.target, true), ...opts.link, "-o", library]);
      publishArtifact(library, destination);
      publishArtifact(header, headerDestination);
      console.log(destination);
      console.log(headerDestination);
      return 0;
    }
    const artifact = opts.format === "c" ? source : join(work, "artifact" + suffix);
    if (opts.format === "native") run(clang, [...cc, ...runtimeArguments(source, opts.target), ...opts.link, "-o", artifact]);
    else if (opts.format !== "c") {
      run(clang, [...cc, opts.format === "llvm-ir" ? "-S" : "-c", "-emit-llvm", "-o", artifact]);
    }
    publishArtifact(artifact, destination);
    console.log(destination);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  process.exitCode = paper(process.argv.slice(2));
} catch (error) {
  console.error("paper: " + error.message);
  process.exitCode = 1;
}
