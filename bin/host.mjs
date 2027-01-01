import { spawnSync } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";

export const linuxTarget = "x86_64-unknown-linux-gnu";
export const linuxArmTarget = "aarch64-unknown-linux-gnu";
export const windowsTarget = "x86_64-w64-windows-gnu";
export const macTarget = "arm64-apple-darwin";
export const macIntelTarget = "x86_64-apple-darwin";
const targets = new Map([
  [linuxTarget, { host: "linux-x64", archive: "linux-x64" }],
  [linuxArmTarget, { host: "linux-arm64", archive: "linux-arm64", directory: "linux-arm64" }],
  [windowsTarget, { host: "win32-x64", archive: "windows-x64", directory: "windows" }],
  [macTarget, { host: "darwin-arm64", archive: "macos-arm64", directory: "macos-arm64" }],
  [macIntelTarget, { host: "darwin-x64", archive: "macos-x64", directory: "macos-x64" }],
]);
export const nativeTarget = [...targets].find(([, info]) => info.host === process.platform + "-" + process.arch)?.[0];

export function assertTarget(target) {
  if (!targets.has(target)) {
    throw new Error("supported targets are " + [...targets.keys()].join(", "));
  }
  return target;
}

export function archivePlatform(target) {
  return targets.get(assertTarget(target)).archive;
}

export function isLinux(target) {
  return target === linuxTarget || target === linuxArmTarget;
}

export function isDarwin(target) {
  return target === macTarget || target === macIntelTarget;
}

export function clangTargetArguments(target) {
  const args = ["--target=" + target];
  if (isDarwin(target)) args.push("-mmacosx-version-min=11.0");
  return args;
}

export function executableSuffix(target) {
  return target === windowsTarget ? ".exe" : "";
}

export function buildDirectory(root, target) {
  return join(root, "build", targets.get(assertTarget(target)).directory ?? "");
}

export function winRunner(target) {
  if (target === windowsTarget && nativeTarget !== windowsTarget) {
    const runner = process.env.PAPER_WINDOWS_RUNNER;
    if (!runner) throw new Error("Windows executables require a Windows host or PAPER_WINDOWS_RUNNER");
    return runner;
  }
}

export function programPath(path, target) {
  // Wine maps the host's POSIX filesystem to drive Z: by default.
  return target === windowsTarget && nativeTarget !== windowsTarget ? "Z:" + path : path;
}

export function run(command, args, { cwd, env, output, acceptFailure = false } = {}) {
  const descriptor = output ? openSync(output, "w") : undefined;
  try {
    const result = spawnSync(command, args, {
      cwd, env, stdio: ["inherit", descriptor ?? "inherit", "inherit"],
    });
    if (result.error) throw new Error(command + ": " + result.error.message);
    if (result.signal) throw new Error(command + " terminated with " + result.signal);
    if (result.status !== 0 && !acceptFailure) throw new Error(command + " exited with status " + result.status);
    return result.status ?? 1;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function execute(path, target, options) {
  const runner = winRunner(target);
  const args = options?.args ?? [];
  return runner ? run(runner, [path, ...args], options) : run(path, args, options);
}

export function compilerRun(path, target, source, options = {}) {
  return execute(path, target, {
    cwd: options.cwd,
    output: options.output,
    acceptFailure: true,
    env: { ...process.env, PAPER_BOOT_SOURCE: programPath(source, target), PAPER_BOOT_IR: options.stage ?? "",
      PAPER_BOOT_RUNTIME: options.runtime ? programPath(options.runtime, target) : "",
      PAPER_BOOT_TARGET: options.outputTarget ?? target, PAPER_BOOT_STACK_TRACE: options.stackTrace === false ? "0" : "1" },
  });
}
