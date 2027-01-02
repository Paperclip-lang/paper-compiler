# Paper compiler

This repository is the primary implementation of Paper. The compiler is self-hosted. The scanner, module resolver, type checker, ownership analysis and C emitter are written in Paper. Clang turns the generated C into native code, LLVM text or bitcode.

The [Paper Language and Runtime Specification](specs/SPECIFICATION.md) is maintained here. See [Implemented language](#implemented-language) for current compiler support.

## Install from a release

Download the archive for your host from [GitHub Releases](https://github.com/Paperclip-lang/paper-compiler/releases). The workflow produces `paper-linux-x64.tar.gz`, `paper-linux-arm64.tar.gz`, `paper-windows-x64.zip`, `paper-macos-arm64.tar.gz` and `paper-macos-x64.tar.gz`. Install Clang 17+ on Linux, LLVM-MinGW on Windows, or Xcode Command Line Tools on macOS. The Windows archive includes static OpenSSL. Install the system OpenSSL development files on Linux or set `PAPER_OPENSSL_ROOT` to an OpenSSL installation on macOS when building programs that import `std:http` from a standalone archive. The Paperclip package selects the host toolchain and its OpenSSL files automatically.

From a native archive, run `./bin/paper run examples/stdlib.paper` on Linux or `.\bin\paper.exe run examples\stdlib.paper` on Windows. The Windows archive also includes `paper.cmd`, which forwards to `paper.exe`. Set `PAPER_CLANG` if the Clang driver you want to use is outside `PATH`. The v0.4.0 archives use the Node.js-based CLI.

The [build workflow](.github/workflows/build-release.yml) verifies bootstrap and runs the CLI from each archive with Node.js unavailable. Push a tag beginning with `v` to publish the compiler archives in a GitHub Release. Normal builds provide the same files as workflow artifacts.

## Build and verify

Use Linux or Windows x86-64, Node.js 20+ and Clang 17+. On Windows use the LLVM-MinGW driver. Check out [paper-lang](https://github.com/nedobylskiy/paper-lang/tree/paper/compiler-v0.1) beside this repository for the original TypeScript compiler used to seed bootstrap and run differential tests. The bootstrap was verified with reference commit `28c398f`.

### Linux

```sh
./bootstrap.sh ../paper-lang
./bin/paper run ../paper-lang/examples/points.paper -O2
./bin/paper build ../paper-lang/examples/arithmetic.paper --emit llvm-bc -o arithmetic.bc
./test.sh ../paper-lang
```

### Windows

Initialize the pinned OpenSSL submodule with `git submodule update --init third_party/openssl`. For native Windows builds that use `std:http`, make Perl, GNU Make and a POSIX shell available on `PATH`. On Windows you can run the build from an MSYS2 shell with `perl` and `make` installed. On Linux the same tools can build the archives when cross-compiling with LLVM-MinGW.

```powershell
$env:PAPER_CLANG = "C:\llvm-mingw\bin\x86_64-w64-mingw32-clang.exe"
.\bootstrap.cmd ..\paper-lang
.\bin\paper.cmd run ..\paper-lang\examples\points.paper -O2
node .\test-windows.mjs ..\paper-lang
```

The bootstrap builds stage 1 with the reference compiler, runs each successive compiler on the Paper sources, then checks the generated C byte for byte. It publishes the Windows executables and their support library in `build/windows`. The bridge also has a `libpaper-bootstrap.so` filename on Windows so that all generations use the same Paper FFI declarations. Both Windows filenames contain the PE DLL. The source-tree CLI uses Node.js to launch stage 2 and Clang during development and tests. Release packaging builds the native CLI from the [Paperclip runner sources](https://github.com/Paperclip-lang/paperclip-paper/tree/main/runner).

`paper` supports `check`, `run`, `build` and `emit-ir`. Build formats are `native`, `shared`, `c`, `llvm-ir`, `llvm-bc` and `boogie`. `emit-ir --stage c` shows the directly generated C and `--stage llvm` shows Clang's LLVM IR. On Linux, pass `--target x86_64-w64-windows-gnu` to cross-compile Windows programs with LLVM-MinGW in `PAPER_CLANG`.

### C ABI libraries

```sh
paper build examples/shared-library.paper --emit shared
```

The command writes `shared-library.h` alongside `shared-library.dll` on Windows, `shared-library.so` on Linux or `shared-library.dylib` on macOS. Use `-o` to choose the library path. Include the generated header from C or C++, or load the library from Paper using `extern function ... from ...`.

Mark each public C symbol with `export c function` in the input module. A shared library can omit `main`. Exported signatures accept numbers and `bool`, plus `void` as a return type. Exported functions are synchronous and must handle any checked exceptions internally.

To verify the Windows bootstrap on Linux, set `PAPER_WINDOWS_RUNNER` to a Wine executable or wrapper with the default `Z:` mapping, then run `node test-windows.mjs ../paper-lang` with LLVM-MinGW in `PAPER_CLANG`. The test runs the Windows compiler, checks Unicode imports and diagnostics, compares HIR/MIR dumps, and executes Windows programs built directly and from bitcode.

### Linux ARM64 and macOS

The target triples are `aarch64-unknown-linux-gnu`, `arm64-apple-darwin` for Apple Silicon and `x86_64-apple-darwin` for Intel Macs. The compiler selects the host's native target by default. From another host, pass `--target` to select the output platform and set `PAPER_CLANG` to a Clang driver configured with the target sysroot or SDK.

Copy the `stage2.c` produced by an x64 bootstrap of the same compiler revision to the ARM64 host. On Windows the seed is in `build/windows/stage2.c`. On Linux x64 it is in `build/stage2.c`.

```sh
node bootstrap.mjs --seed-c /path/to/stage2.c
./bin/paper run examples/stdlib.paper
```

On macOS, use Apple Clang and the macOS SDK. The minimum deployment target is macOS 11. For `std:http`, install the target OpenSSL development files. On macOS, set `PAPER_OPENSSL_ROOT` to the static OpenSSL installation, such as `$(brew --prefix openssl@3)`, or make it discoverable via `pkg-config`. When cross-compiling `std:http`, set `PAPER_OPENSSL_ROOT` explicitly to the target installation.

To package a standalone ARM64 build, run `node scripts/package-release.mjs <target> ../paperclip-paper/runner/main.paper` with the matching runner sources. The resulting archive contains the native runner and compiler and uses Clang at runtime.

## Checked exceptions

Run [`examples/exceptions.paper`](examples/exceptions.paper) to see a custom exception with additional fields, propagation through `throws` and a typed catch. Pass `--no-stack-trace` to print only the error message.

Synchronous Paper functions can use `try`, `catch` and `throw`. A function lists exceptions it can propagate after its result type, such as `throws ConfigException, NetworkException`. Every checked exception must match an enclosing catch or the function's `throws` declaration. The entry function must catch all exceptions. A catch with no type annotation catches `Exception` and its subclasses.

Synchronous callbacks can carry checked exceptions. A generic parameter used in `scoped (T) => U throws E` and the enclosing function's `throws E` forwards the callback's checked errors to the call site. Copying a class with `drop()` requires its own read-only `clone()` method returning an owned instance of that class.

```typescript
class ConfigException extends Exception {
    path: string;

    constructor(path: string) {
        super("Missing configuration");
        this.path = copy path;
    }
}

function load(path: string): void throws ConfigException {
    throw new ConfigException(path);
}

function main(): void {
    try {
        load("app.json");
    } catch (error: ConfigException) {
        print(error.path);
        print(error.formatStackTrace());
    }
}
```

`throw` consumes an owned exception. Use `throw move error` to rethrow a caught value, preserving its concrete type, fields and original trace. Scope cleanup runs while an exception propagates, including object destruction and lock release. `formatStackTrace()` returns an owned string with source locations from the throw through the propagation path. Build or run with `--no-stack-trace` to keep exception handling and return an empty trace.

`try`, `catch`, `throw` and direct synchronous throwing calls work inside `memory (manager)`. When propagation crosses a domain boundary, it copies the exception into the destination before releasing the source. The copy obeys the domain's export policy. Bind throwing managed array elements before constructing the array. Constructor arguments may throw before the instance is allocated. Native failures and existing runtime traps retain their current behavior. Thread entry points, throwing constructors, synchronous throwing callable values and `finally` are outside the current implementation.

With a literal `false` export flag, a local memory manager requires a catch in the same domain for every possible exception. The runtime checks the export policy when the flag is dynamic.

## Implemented language

- Relative modules with named exports and import aliases. Functions and calls, recursion with explicit recursive signatures, and return type inference for nonrecursive functions.
- Scalar types, value structs, fixed arrays and immutable UTF-8 strings. Local inference, definite initialization checks, and lexical scopes.
- `if`, `while`, C-style `for`, `switch`, `break`, `continue` and `return`. [Switch statements](specs/SPECIFICATION.md#24-switch-statements) support numbers and strings, optional `default` and fallthrough. Left-to-right expression evaluation, short-circuit Booleans, source-located integer traps, checked casts and checked indexing.
- Managed classes, dynamic arrays, immutable strings, `move`, and deep `copy`. Consuming parameters and owned returns transfer ownership. Classes can define `drop(): void`; drop order follows reverse declaration order, with the method running before owned fields are released. Read and write access summaries for borrowed parameters are inferred transitively.
- Owned Object literals with inferred fields. A literal such as `let a = { a: 123, b: 'hello' }` infers `a.a` as `i32` and `a.b` as `string`. Fields have identifier names and can contain nested objects. Use `move` to transfer an existing owned value into a field, or `copy` to keep the original. Objects with the same field names and types have the same inferred type. Initializers evaluate in the order written.
- Scalar native C ABI imports from Linux shared libraries and Windows DLLs inside `unsafe` blocks. Pure functions are checked against inferred effects.

Ownership is checked on a control-flow graph. A backward analysis keeps borrows live until their last possible use. A forward analysis requires a value to be initialized on every incoming path before a read or move. Both analyses include loop back edges, short-circuit expressions, and early exits. Access checks currently use whole owners, including their projections.

### Classes and interfaces

Classes support methods with a borrowing `this`, overload resolution by argument count and types, and single-class inheritance with `extends`. The compiler selects the overload statically. An overridable instance method then dispatches to the implementation for the active receiver class, including through a borrowed base parameter. A `super` call selects the base implementation directly. Interfaces declare method requirements for classes to inherit through `extends` or `implements`. [Class methods, inheritance and interfaces](specs/SPECIFICATION.md#27-class-methods-inheritance-and-interfaces)

Class instances can expose computed properties with `get name(): T` and `set name(value: T)`. Reading a property calls its getter. Plain assignment evaluates the receiver and value once, then calls the setter with exclusive access to the receiver. Accessors support checked `throws` and preserve the usual ownership rules, including `move` parameters on setters. See the [properties example](examples/properties.paper).

Classes can declare overloaded `constructor(...)` bodies for `new`. At the start of a constructor, initialize each field declared by the class with `this.field = value`. Compute initial values using parameters and local bindings. A derived constructor starts with `super(...)` to initialize the base. Classes without an explicit or inherited constructor accept field values in declaration order, with base fields first.

`public` is the default member visibility. `private` restricts access to the declaring class, and `protected` also grants access to its subclasses. Use `ClassName.member` for static fields and methods. Static fields belong to the declaring class and their initializers run on first access. Managed static values are copied when read.

Run the [points card example](examples/classes.paper) with `./bin/paper run examples/classes.paper`. The bonus card calls `super(points)`, reads the protected balance, and adds its private bonus. A public static method reports how many cards were created.

Export public classes with `export class`. When two modules export the same name, use a local alias such as `import { Counter as RemoteCounter } from "./remote"`. The alias works in type annotations, `extends`, and `new` expressions.

### Function values

Use an anonymous `function (x: i32): i32 { return x + 1; }` or an arrow `(x: i32) => x + 1` as a typed callback. Named functions can also be stored, passed and returned. Literals capture copyable locals by value and borrow managed locals until last use. Prefix a literal with `move` to transfer its managed captures into an owning closure. [Capture syntax and lifetimes](specs/SPECIFICATION.md#26-captures-and-closure-lifetimes)

### Generics

Named Paper functions and classes support type parameters. Call `box<i32>(42)` to select a specialization explicitly, or use `box(42)` and `new Box(42)` to infer the type from the inputs. A constraint such as `T extends Label` or `T extends Described` requires the argument type to inherit the class or implement the interface. Each specialization uses ordinary Paper ownership and effect checks. See the [generics example](examples/generics.paper).

### Decomposition

Array slices use half-open ranges. `[...values[0:3]]` builds an owned array from the first three elements. Use `copy ...values` or `move ...values` to spread managed elements or Object fields. Bind parts with `const [first, ...rest] = values` or `const { label: name, ...details } = move record`. `Object.keys(record)` returns a sorted `string[]` of the fixed field names. See the [decomposition example](examples/decomposition.paper).

`for (const value of values)` visits array elements, borrowing managed values. `for (const key in source)` visits array indices or sorted Object keys. String iteration follows UTF-8 byte indexing. See the [collection loop example](examples/collection-loops.paper).

Dynamic arrays support `push(value)`, `unshift(value)`, and `insert(index, value)` for insertion. `pop()`, `shift()`, and `removeAt(index)` remove and return the last, first, or indexed element, transferring ownership when needed. Empty removals and invalid indexes produce a runtime bounds diagnostic. [Array mutation example](examples/array-mutations.paper)

### Strings

Single and double quotes both produce a `string`. Both support escapes such as `\n`, `\x41`, `\u0041` and `\u{1F642}`. A backslash followed by a line break continues a quoted literal on the next line.

Backtick templates can span lines and interpolate strings, booleans and numeric scalars. Substitutions evaluate from left to right. Use `\${` for a literal interpolation opener and escape a backtick with a backslash.

```typescript
function counted(parts: string[], count: i32): string {
    return `${parts[0]}${count * 2}${parts[1]}`;
}

function main(): void {
    const name = "Paper";
    print(`Hello ${name}!`);
    print(counted`Total ${21}.`);
}
```

A template tag is a callable value. Its first parameter is a `string[]` containing the decoded text chunks, including empty chunks at the ends or between substitutions. Each subsequent parameter receives a substitution with its original type. The tag's return type is the type of the tagged expression.

`string` is immutable UTF-8. `.length` counts bytes and indexing returns a `u8`. Use `+` to concatenate, `==` and `!=` for bytewise comparisons, and `slice` or `[start:end]` for checked byte ranges. `trim()` removes surrounding Unicode White_Space. `split(separator)` returns `string[]` and preserves empty fields. `includes(needle)` checks for a literal byte sequence and returns true for an empty needle.

Opt into library methods with `import extension { decorate as wrap } from "./text_tools";`. A call to `text.wrap(prefix)` passes `text` as the first argument of the exported function. Extension methods are resolved from imports in the current module. The [string extension example](examples/string-extension/main.paper) can be run with `./bin/paper run examples/string-extension/main.paper`.

Use `import extension * from "./text_tools";` to import all eligible extension methods from a module under their exported names. The wildcard also works with generic extensions and keeps the imports local to the current module.

Exported generic functions can also be imported as extensions. For `map<T, U>(values: T[], transform: (T) => U)`, a call such as `values.map(x => x * 2)` infers `T` from the receiver and `U` from the callback. See the [generic extension example](examples/generic-extension/main.paper).

### Memory domains

Bind `new HeapMemory()`, `new ArenaMemory()`, `new OpaqueMemory()` or `new TieredMemory(budget)` to an inferred `const` and select it with `memory (manager) { ... }`. The selection applies to allocations in called functions. Managers close at the end of their binding scope. Tiered memory backs collection and string byte buffers with a temporary file. Object storage, sequence headers and buffer handles remain resident and count against its RAM budget. Each manager accepts an optional final Boolean to allow cross-domain copies. The default is `true`. Passing `false` disables checked copies to other domains. Scalar and byte reads and I/O remain available to code with access to the data.

Owned values stay within one domain. Each manager instance has its own identity. The compiler rejects cross-domain ownership transfers when it knows both domains, and the runtime checks transfers into borrowed objects. Deep `copy` uses the destination's domain, including field and array assignments and calls to `push`. `return copy` uses the caller's domain. Borrows and scalar reads can cross domains.

The counters are `memoryResident`, `memoryPeak`, `memoryLogical`, `memoryFaults`, `memoryEvictions`, `memoryReadBytes`, `memoryWriteBytes` and `memoryBudget`. Run the [memory domain example](examples/domains.paper) with `./bin/paper run examples/domains.paper -O2`. Native builds link the memory runtime automatically. For manual LLVM bitcode linking, use `clang domains.bc runtime/memory.c -lm -o domains`. For generated C, also include `-I runtime`. The [memory ABI](runtime/memory.h) and implementation are vendored from `paper-lang` at `28c398f`.

### Async functions and typed channels

An `async function` schedules a task when called from another async function. The caller owns a `Promise<T>` and can bind it, await it, cancel it with `cancel(task)`, or transfer it to the executor with `detach task;`. A standalone call requires `await save();`, `detach save();` or another explicit use of the promise. Detached tasks can finish after `main` returns. An await can stand alone or be the entire initializer, simple local assignment value or return value. The executor runs cooperatively on one OS thread. Use `await yieldNow()` to give other tasks a turn. Live borrows and explicit memory selections cannot cross suspension.

Named and anonymous async functions can declare checked exceptions with `throws`. The resulting `Promise<T, ErrorType>` carries that contract to `await`, where the compiler requires a matching `catch` or `throws`. Cancelling a task releases its stored exception without raising it in the caller. An async `main` must catch every checked exception.

An owned promise must be awaited, detached, cancelled or transferred on every path out of its scope. Assigning a new task over an outstanding promise is a compile-time error. A `task: move Promise<T>` parameter takes over the obligation, and a synchronous function can pass it back with `return move task;`.

`detach` accepts only `Promise<T>` with no checked exceptions. Catch checked errors inside an async wrapper before detaching its task.

`await Promise.all([move first, move second])` takes ownership of tasks with the same result type and returns their results in input order. For a list built at runtime, bind `const tasks: Promise<T>[] = [];`, add tasks with `tasks.push(move task)`, and pass `move tasks` to `Promise.all`. If a child raises a checked exception, the group cancels the other pending tasks and propagates the original exception at `await`. See the [Promise.all example](examples/promise-all.paper).

`Promise.timeout(move task, milliseconds)` takes ownership of a task and starts a monotonic timer. At `await` it returns the child's result, propagates its original exception or raises `TimeoutError` from `std:time`. A timeout cancels the child using its normal cancellation rules. Cancelling the wrapper cancels both the child and timer. See the [timeout example](examples/promise-timeout.paper).

Run the [named async example](examples/async-exceptions.paper) to see a task pass a checked exception through two awaits. The [async callback example](examples/async-exception-callback.paper) shows explicit cancellation, awaiting a checked exception and detachment.

Named async functions can be passed as callbacks. The type `async (i32) => i32` describes a callback whose call produces a `Promise<i32>`. Await it inside an async function with `const value = await callback(42);`. Managed parameters must transfer ownership, as in `async (move job: Job) => void` and `await callback(move job);`.

Use `async function (value: i32): i32 { return value; }` or `async (value: i32) => value` for anonymous callbacks. With captures, use the type `async closure (...) => T`. Copyable values are captured by value, and managed values require `move async`. Each call takes its own copies of the managed captures, so the task can finish or be cancelled after the callback is dropped.

Native packages can use `externalTask(operation: usize)` in an unsafe block inside an async function. It adopts a fresh native operation described by [runtime/external.h](runtime/external.h) and produces a linear `Promise<usize>`. The package owns the operation and defines the meaning and cleanup of the result. The executor drives one shared external event source while its operations are pending, limits its wait to the nearest Paper timer, and wakes it on worker completion. A driver may be reused by multiple operations. A driver and its state must live until those operations finish or are cancelled.

### Static FFI bindings

Native `paper build` and `paper run` accept `--static-ffi <library> <archive>`. Use the library spelling from the `extern ... from "library"` declaration, without the enclosing quotes. The selected bindings call symbols from the linked archive directly. Other FFI libraries use their usual dynamic loading. Use `--link-archive` for additional archives and `--link-lib` for system libraries. Pass archives before the libraries they depend on.

Bind `new Channel<T>(capacity)` to a `const` inside an async function. Channel parameters retain an endpoint. `await channel.send(value)` waits for space and returns whether the message was accepted. Managed messages transfer ownership. `await channel.receive()` waits for a message and takes ownership on delivery. `channel.close()` lets receivers drain queued values. Receiving from a closed, empty channel or reaching deadlock cancels the task tree and reports a runtime error.

Native builds automatically link the scheduler. When manually linking emitted C or LLVM artifacts, add `runtime/async.c` and add `runtime/memory.c` if the program uses explicit memory managers. The scheduler is vendored from `paper-lang` at `28c398f`. Run the reference pipeline with `./bin/paper run ../paper-lang/examples/pipeline.paper -O2`.

### OS threads and synchronization

Use `spawn(worker(args))` to run a `thread function` on an OS thread. `join(thread)` consumes the resulting `Thread<T>`, and scope exit joins any remaining threads. `yieldThread()` yields the current OS thread. Thread entry points exchange copyable data and shared handles. The compiler checks reachable calls across functions and modules for thread-local memory, `local function` and cooperative-executor effects.

Declare `Mutex<T>`, `RwLock<T>` and `Atomic<T>` with `const` constructor bindings. `lock (handle) as value { ... }` grants exclusive access. `lock read (handle) as value { ... }` grants shared access to an `RwLock<T>`. Guards release on scope exit and cannot cross `await`. `Atomic<T>` supports integers and `bool` with sequentially consistent `load`, `store`, `swap` and `compareExchange` operations.

Native builds automatically link the synchronization runtime from `paper-lang` at `28c398f`. For manual linking, include `runtime/synchronization.c` and pass `-pthread` on Linux. Windows uses CRT threads and SRW locks.

### Installed packages

Run `paperclip install` to populate `paper_modules/`, then use the package name in a normal import.

```typescript
import { fetch } from "@network/fetch";
import { fetchAsync } from "@network/fetch/async";
```

For a bare import, Paper first looks for a source file beside the importing module and then at the project root. The root is the nearest enclosing directory containing `paperclip.json`, with the entry file's directory as the fallback. Paper then searches `paper_modules/` from the importing module's directory upwards. A package's `paperclip.json` maps its public imports through `exports`, or `main` for the root import when `exports` is absent. Explicit `./` and `../` imports resolve relative to the importing file.

### Conditional compilation

Use module-level `when` blocks to select imports and declarations for the compilation target.

```typescript
when (target.os == "win32") {
    import { sleepNative } from "./sleep_windows";
} else when (target.os == "linux") {
    import { sleepNative } from "./sleep_linux";
}
```

Conditions compare `target.os` to `"win32"`, `"linux"` or `"darwin"`, or `target.arch` to `"x64"` or `"arm64"`, using `==` or `!=`. Blocks can contain nested `when` declarations, and a chain can end with an optional `else` block. The selected declarations belong to the enclosing module. The compiler checks the conditions, declaration structure and balanced delimiters across the branches. It resolves imports, checks bodies and emits code only for the selected branch. The build target comes from `--target` where supplied, including when cross-compiling.

### Standard library

Use `import { Math, console, Time, Instant, Duration } from "std";` or import from an individual module. Named imports support aliases.

| Module | Exports |
| --- | --- |
| `std:math` | `Math` |
| `std:console` | `console` |
| `std:time` | `Time`, `Instant`, `Duration` |
| `std:json` | `JSON`, `JsonValue`, `JsonParseResult`, `JsonError` |
| `std:path` | `path`, `posix`, `win32` and named path functions |
| `std:process` | `process`, `argv`, `env`, `cwd`, `chdir`, `platform`, `exit`, `system` |
| `std:child_process` | `child_process`, `ChildProcessResult`, `ChildProcess`, `spawn`, `exec`, `spawnSync`, `execSync`, `spawnStream`, `wait` |
| `std:net` | `net`, `TcpSocket`, `TcpListener` and named TCP functions |
| `std:dgram` | `dgram`, `UdpSocket`, `Datagram` and named UDP functions |
| `std:dns` | `dns`, `lookup`, `reverse`, `resolveNs` |
| `std:http` | `http`, `HttpRequest`, `HttpResponse`, `HttpStreamRequest`, `HttpStreamResponse`, `get`, `request`, `readRequest`, `respond`, `header`, `getStream`, `openRequest`, `readResponse`, `readRequestStream`, `respondStream` |
| `std:bytes` | `bytes`, `ByteBuffer`, buffer operations and named numeric readers and writers |
| `std:io` | `io`, `Stream`, memory, file and TCP streams, `pipe` and `pipeSync` |
| `std:fs` | `fs`, `promises`, `constants`, `Stats`, `FsError` and named synchronous methods |
| `std:fs/promises` | Named asynchronous methods, `promises`, `Stats` and `FsError` |
| `std:file` | `File` for operating on an open regular file |
| `std:collections` | `Map<K, V>`, `Set<T>` and `MissingKeyError` |

`Math` provides the constants `PI`, `E`, `LN2`, `LN10`, `LOG2E`, `LOG10E`, `SQRT1_2` and `SQRT2`. Its functions take and return `f64` and can be called from `pure` functions. The functions are `abs`, `sqrt`, `pow`, `exp`, `log`, `log2`, `log10`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `floor`, `ceil`, `trunc`, `round`, `min` and `max`. `round` breaks ties toward positive infinity and preserves negative zero. `min` and `max` accept two arguments and propagate NaN.

`console.log` and `console.info` write to stdout. `console.warn` and `console.error` write to stderr. They take zero or more scalar or string arguments and write one line with spaces between arguments. Calls infer the `io` effect. Run the [math and console example](examples/stdlib.paper) with `./bin/paper run examples/stdlib.paper`.

`console.flushStdout()` and `console.flushStderr()` flush the respective standard output buffer. `console.flush()` flushes both. These calls take no arguments, return `void`, infer the `io` effect, and report a source-located runtime error on failure. Flushing hands buffered bytes to the OS without waiting for durable storage.

`Time.now()` samples the monotonic clock and returns an `Instant`. `Time.elapsed(start)` measures from an earlier instant to now. Both have the `time` effect. `Time.between(start, end)` subtracts two instants and can be called from a `pure` function. `Duration.fromNanoseconds`, `fromMilliseconds` and `fromSeconds` take a `u64`. Durations support checked addition and subtraction. `Duration.toNanoseconds` returns an exact `u64`, while `toMilliseconds` and `toSeconds` return `f64`. Run the [timing example](examples/time.paper) with `./bin/paper run examples/time.paper -O2`.

For blocking delays, call `Time.sleepSync(Duration.fromMilliseconds(250))` or pass a duration constructed with `Duration.fromNanoseconds`. In an async function, `await Time.sleep(250)` waits for 250 milliseconds while other tasks can run. `Time.sleep(ms: u64)` returns a cancellable `Promise<void>`. Zero is valid for both methods. A successful wait honors the requested duration, and OS timer resolution and scheduling can delay resumption.

### JSON

Import `JSON`, `JsonValue`, `JsonParseResult` and `JsonError` from `std:json` or `std`. `JSON.parse(text)` returns a read-only result. Check `ok` before using its `value`. A failure carries `message`, a zero-based UTF-8 byte `offset`, and one-based `line` and byte `column`. The parser validates number syntax, UTF-8 and Unicode escapes and accepts up to 128 levels of nesting.

Use `JSON.kind`, `get`, `has`, `at` and `length` to navigate a JSON value. A missing key or index yields JSON null from `get` or `at`, and `has` returns false for a missing key. `get` uses the last occurrence of a repeated key. `asString`, `asBool`, `numberText` and `asNumber` extract scalar values. `get`, `has`, `at`, `length` and the scalar readers throw a checked `JsonError` on the wrong kind, both as `JSON.*` calls and as `JsonValue` methods. Use `kind` to inspect any JSON value, and catch `JsonError` or declare it with `throws` where you read it. `JSON.stringify` produces compact JSON from parsed values, strings, booleans, numbers, supported value structs, Objects and arrays. Parsed values preserve number spelling and object key order. Paper integer values serialize exactly, and nonfinite floats serialize as JSON null.

Use `value.q("data.hello?.someNumber")` or `JSON.q(value, path)` to read a nested value. Paths support dot-separated keys and zero-based array indices such as `items[0].name`. A `?.` after a null or missing value returns JSON null. The result is a `JsonValue` and supports `kind()`, `asNumber()`, `asString()`, `asBool()` and `numberText()`. A malformed path or a required step on the wrong kind throws `JsonError`. `asNumber()` returns an `f64` and throws `JsonError` for a nonnumeric value or an infinite result. Use `numberText()` to preserve the original numeric spelling.

When a class is the expected type of `JSON.parse(text)`, the compiler can call that class's accessible static `from(JsonValue)` overload. The factory must return the expected class, and its `throws` clause applies at the original call site. Malformed input throws `JsonError` before the factory runs. The ordinary `JsonParseResult` form reports malformed input through its `ok`, `message` and location fields. Import `JsonError` from `std:json` or `std` to catch it or declare it with `throws`. These checked operations follow the synchronous [exception rules](specs/SPECIFICATION.md#51-checked-exceptions).

In a `JsonValue` context, object and array literals construct a JSON value directly. For example, `let json: JsonValue = {a: 123, b: 'hello', items: [true, null, {n: 1}]}` accepts nested objects, mixed arrays, and `null`. Object literal keys use Paper identifiers. Use the JSON API to read the resulting value.

Run the [JSON example](examples/json.paper) with `./bin/paper run examples/json.paper`. JSON values own their text in the active memory domain and follow its export policy. Native builds link the JSON runtime from `paper-lang` at `28c398f` automatically. When manually linking IR or bitcode, include `runtime/json.c` and `runtime/memory.c`.

### Filesystem

`std:fs` follows Node's naming for path-based and whole-file operations. The synchronous methods end in `Sync`. Use `await fs.promises.readFile(path, "utf8")` or import `readFile` from `std:fs/promises` inside an async function. Named imports and aliases work for both forms.

| Methods available in both forms | Options and results |
| --- | --- |
| `readFile`, `writeFile`, `appendFile` | `readFile` returns `u8[]` by default, or `string` with `"utf8"`, `"utf-8"` or an inline `{ encoding: "utf8" }` option. Writes accept `string` or `u8[]` and support inline `encoding`, `mode` and `flag` options. Write flags include `w`, `wx`, `a`, `ax` and `r+`. |
| `readdir`, `mkdir`, `rmdir`, `rm`, `mkdtemp` | `readdir` returns entry names as `string[]` in filesystem order. `mkdir` accepts a numeric mode or inline `recursive` and `mode` options and returns `void`. `rmdir` removes an empty directory. `rm` accepts inline `recursive` and `force` options. `mkdtemp` returns the created directory path. |
| `stat`, `lstat`, `access`, `realpath` | `Stats` exposes `size`, `mode`, `atimeMs`, `mtimeMs`, `ctimeMs` and the methods `isFile()`, `isDirectory()`, `isSymbolicLink()`. `access` accepts `F_OK`, `R_OK`, `W_OK` and `X_OK` from `fs.constants`. |
| `rename`, `copyFile`, `unlink`, `truncate`, `link`, `readlink`, `symlink` | `copyFile` accepts `fs.constants.COPYFILE_EXCL`. `truncate` takes an optional length in bytes and defaults to zero. `symlink` accepts an optional `"file"` or `"dir"` type for Windows. |

`fs.existsSync(path)` returns a Boolean. Other filesystem operations report failures as checked `FsError` values with `code`, `operation`, `path` and the inherited `message`. Synchronous methods throw at the call. Asynchronous methods copy their arguments at submission, run on OS workers and return `Promise<T, FsError>`; the error is raised at `await`. Cancelling a task discards its result after the submitted filesystem operation finishes.

`File.openRead(path)` and `File.openWrite(path)` from `std:file` open regular files; writing mode truncates. The handle supports byte reads and writes, absolute `seek(position)`, `flush()`, `sync()` and `close()`. Writes go directly to the OS, so `flush` checks the open handle and `sync` requests durable storage. Open, seek, flush and sync report `FsError`. Copies share the underlying file offset and close state. See the [file example](examples/file.paper).

Run the [filesystem example](examples/fs.paper) with `./bin/paper run examples/fs.paper`. Native builds link the filesystem runtime automatically. For manual C or LLVM linking, include `runtime/fs.c` and `runtime/memory.c`. Async filesystem methods also need `runtime/async.c` and `runtime/synchronization.c`, with `-pthread` on Linux.

### Collections

`Map<K, V>` and `Set<T>` from `std:collections` use equality on keys and preserve insertion order internally. The first implementation uses linear lookup. `Map.set(key, value)` takes ownership of both inputs. Import the `get` extension to copy a value, call `visit` to borrow it in a callback, or call `take` to transfer it out. All three throw `MissingKeyError` for an absent key. `delete` returns whether the key was present. A set stores unique values and takes ownership on `add`. See the [collections example](examples/collections.paper).

### Paths

Import `path` from `std:path` or `std` for the target operating system's syntax. Use `path.posix` or `path.win32` to select a syntax explicitly. `std:path` also exports both variants and the seven functions as named imports.

```typescript
import { path, extname } from "std:path";

function main(): void {
    print(path.join("assets", "icons", "logo.svg"));
    print(path.posix.relative("/app/build", "/app/assets/logo.svg"));
    print(extname("logo.svg"));
}
```

All seven functions take strings and return a string. `join` and `resolve` take any number of path segments. `normalize` collapses redundant separators and dot segments. `resolve` returns an absolute path using the process working directory when needed, and `relative(from, to)` works between two resolved paths. `dirname` extracts the parent path, `basename` extracts the final component with an optional suffix to strip, and `extname` returns the last extension including its leading dot.

These are lexical operations, including for nonexistent paths and symbolic links. `resolve` and `relative` infer the `io` effect because they can read the working directory. Results use the active memory domain and follow its string export rules. For manual C or LLVM linking, include `runtime/path.c`.

### Processes

Import `process` from `std:process` or `std`. The dedicated module also exposes every member as a named import.

```typescript
import { process } from "std:process";

function main(): void {
    const args = process.argv;
    print(process.platform);
    print(process.cwd());
    if (args.length > 1) print(args[1]);
    process.env.PAPER_MODE = "demo";
    print(process.env.get("PAPER_MODE"));
}
```

Run with `./bin/paper run example.paper -- "hello world"`. `argv` is a `string[]` snapshot with the native executable invocation at index zero and user arguments starting at index one. `platform` is `"linux"` or `"win32"`.

`cwd()` reads the process working directory and `chdir(directory)` changes it. Read or assign environment variables with `env.NAME` and `env[key]`, or use `env.get(key)` and `env.set(key, value)`. Reads of missing variables return an empty string. Use `env.has(key)` to distinguish absence from an empty value and `env.unset(key)` to remove a variable.

`system(command)` runs a shell command synchronously with the current working directory, environment and inherited standard streams. It returns the signed C-style status. Linux returns the wait status, so a normal exit of 7 returns 1792. Windows returns the command interpreter's exit code. The shell interprets the command as code, including its quoting and expansions.

`exit(code)` flushes standard I/O and terminates the process immediately, bypassing Paper scope and task cleanup. The default exit code is zero. For manual C or LLVM linking, include `runtime/process.c` and add `-municode` on Windows or `-pthread` on Linux. Include `runtime/memory.c` when using `argv` or other memory-domain features.

### Child processes

Import `child_process` from `std:child_process` or `std`. The dedicated module also exposes the functions as named imports.

```typescript
import { child_process, ChildProcessResult } from "std:child_process";

async function main(): void {
    const result: ChildProcessResult = await child_process.exec("echo hello");
    if (result.error.length > 0) {
        print(result.error);
    } else {
        print(result.stdout.trim());
        print(result.stderr.trim());
        print(result.status);
    }
}
```

`spawn(executable, args?)` and `spawnSync(executable, args?)` launch an executable directly and pass the optional `string[]` as separate arguments. `exec(command)` and `execSync(command)` pass a command string to the platform shell. All four inherit the environment and working directory at launch. The child sees end-of-file on stdin.

`spawn` and `exec` return `Promise<ChildProcessResult>` in an async function. `spawnSync` and `execSync` wait and return `ChildProcessResult` directly. Both streams are buffered in memory and available as byte-preserving `stdout` and `stderr` strings when the result arrives.

`status` is the child's exit code, including nonzero exits. `signal` is zero for normal completion and carries the signal number on Linux when a signal terminates the child. `status` is `-1` if launching, capturing output, or waiting fails, or if a signal terminates the child. `error` is empty unless launching, capturing output, or waiting fails. Cancelling an async task waits for the child and discards the captured result.

`spawnStream(executable, args?)` starts a child and returns a `ChildProcess` with a writable `stdin` and readable `stdout` and `stderr`. Each field is a binary `Stream`. Calling `stdin.end()` sends EOF. `await child.wait()` or `await wait(child)` returns the exit code, or the negative signal number on Linux if a signal ended the process.

Run the [process pipeline example](examples/child-pipe.paper) with `./bin/paper run examples/child-pipe.paper`. It connects `producer.stdout` to `consumer.stdin` with `pipe`. If multiple outputs can fill up, start their drain pipes before awaiting any of them. Use `close()` on outputs you want to close instead of reading.

Native builds link the runtime automatically. For manual C or LLVM linking, include `runtime/child_process.c` and `runtime/memory.c`. On Linux, also include `runtime/process.c` and `-pthread`. The asynchronous methods also use `runtime/async.c` and `runtime/synchronization.c`. Streaming children also use the [stream runtime](#streams-and-pipes).

### Networking

Import `net`, `dgram` or `dns` from their dedicated modules or from `std`. The dedicated modules also expose named functions. All operations are synchronous.

- **TCP echo.** Run the [server](examples/network/tcp-server.paper) with `./bin/paper run examples/network/tcp-server.paper`. In a second terminal, run the [client](examples/network/tcp-client.paper) with `./bin/paper run examples/network/tcp-client.paper`. They connect on `127.0.0.1:40420`. The client prints `Hello over TCP!`, and the server exits after serving that connection.
- **UDP.** Run the [datagram example](examples/network/udp.paper) with `./bin/paper run examples/network/udp.paper`. It sends a message between two local sockets and prints the sender's address and port.
- **DNS.** Run the [resolver example](examples/network/dns.paper) with `./bin/paper run examples/network/dns.paper` for local forward and reverse lookups. Add `-- example.org` to also query NS records through your system resolver.

| API | Operations |
| --- | --- |
| TCP | `listen(host, port)`, `connect(host, port)`, `accept(listener)`, `read(socket, maxBytes)`, `write(socket, data)`, `shutdown(socket)`, `localPort(socketOrListener)`, `close(move socketOrListener)` |
| UDP | `bind(host, port)`, `send(socket, data, host, port)`, `receive(socket, maxBytes)`, `localPort(socket)`, `close(move socket)` |
| DNS | `lookup(host, family?)` returns distinct addresses. Use `0` for either family, `4` for IPv4 or `6` for IPv6. `reverse(address)` uses the system resolver to find a name. `resolveNs(host)` queries NS records. |

Use port `0` with `listen` or `bind` for an OS-assigned port. Use `"0.0.0.0"` or `"::"` to bind on all local interfaces of a specific address family. Socket strings preserve bytes, including NUL. TCP reads may return fewer bytes than requested and return an empty string at EOF. `shutdown` closes the TCP write half. UDP delivers one packet with `data`, `address` and `port` and reports a runtime error if the packet exceeds the requested limit.

Socket owners release their handles at scope exit or through `close`. `copy` creates a second owner of the same endpoint. The underlying socket closes when its last owner is released. Native failures produce source-located runtime errors.

Native builds link the network runtime automatically. For manual C or LLVM linking, include `runtime/net.c` and `runtime/memory.c`. Pass `-lresolv` on Linux and `-lws2_32 -ldnsapi` on Windows.

### HTTP

`std:http` provides HTTP/1.1 over TCP and supports HTTPS for client requests. Start the [example server](examples/network/http-server.paper) with `./bin/paper run examples/network/http-server.paper`. In a second terminal, run the [example client](examples/network/http-client.paper) with `./bin/paper run examples/network/http-client.paper`. The client prints `200` and `Hello over HTTP!`.

- `http.get(url)` and `http.request(method, url, body?, headers?)` return an `HttpResponse` with `status`, `headers`, `body` and `error`. Use an `http://` or `https://` URL with an ASCII hostname and percent-encoded non-ASCII path or query bytes. The client returns redirect statuses for the caller to handle.
- `http.readRequest(socket)` reads one request from an accepted TCP socket. An `HttpRequest` has `method`, `target`, `headers`, `body` and `error`. `http.respond(socket, status, body, headers?)` writes a response and closes the socket's write half. Supply an empty body when responding to HEAD.
- Outgoing custom headers are a `string[]` of lines such as `"Content-Type: application/json"`. The runtime supplies the framing headers. For incoming headers, `http.header(message.headers, name)` returns the first matching value, ignoring case. A missing header returns an empty string.

Bodies preserve their bytes. The parser supports `Content-Length`, chunked bodies and client responses delimited by EOF. It limits received headers to 64 KiB and buffered bodies to 16 MiB. A malformed message sets `error`; a client response with an error has `status == 0`. Socket failures use the network runtime's source-located diagnostics. Each connection carries one exchange.

#### Async client requests

Use `getAsync(url)`, `requestAsync(method, url, body?, headers?)` or `getStreamAsync(url, headers?)` inside an async function. The first two await a buffered response. The streaming variant awaits only the headers and returns a body stream for `pipe`. Request and response I/O runs on a worker while the Paper executor can run other tasks. Cancelling an HTTP task waits for the native operation to finish and releases its result.

#### Streaming HTTP bodies

- Download with `http.getStream(url, headers?)`. Check the status and `error` on the returned `HttpStreamResponse`, then use `await pipe(response.body, io.openWrite(path))`.
- Upload with `http.openRequest(method, url, headers?)`, which returns a writable stream. Use `await pipe(io.openRead(path), upload)` to send the request and finish its body, then call `http.readResponse(upload)` once. The result is an `HttpStreamResponse` whose body you can also pipe to a file.
- On a server, `http.readRequestStream(socket)` returns an `HttpStreamRequest` with a readable body. `http.respondStream(socket, status, headers?)` returns a writable response body stream. For example, `await pipe(request.body, reply)` echoes bytes as they arrive. Use `respond` for a bodyless status or a HEAD response.

Streaming reads support Content-Length, HTTP chunking, and EOF-delimited responses. Outgoing streams use HTTP chunking and send the terminating chunk when `pipe` reaches EOF or `end()` is called. Headers are exchanged synchronously. During `pipe`, body transfer runs on a worker and completes each write before reading again. The 16 MiB buffered-body limit does not apply to a streamed body. Framing errors encountered partway through a transfer produce a runtime diagnostic and may leave bytes already written to the destination.

Run the [file transfer example](examples/network/http-file.paper) with `./bin/paper run examples/network/http-file.paper -- get http://localhost:8080/file download.bin`. For an upload to a server that accepts chunked PUT, pass `put http://localhost:8080/file upload.bin reply.bin`.

HTTPS uses TLS 1.2 or newer and verifies the certificate chain and the hostname or IP address from the URL. It uses the OpenSSL default CA paths on Linux and the Windows ROOT certificate store on Windows. Set `SSL_CERT_FILE` at runtime to use a PEM bundle for a private CA or local tests.

Native builds that use `std:http` link OpenSSL 3 statically. On Linux, install the OpenSSL development package with `libssl.a` and `libcrypto.a` and make its `pkg-config` metadata available. For the Windows target, the first native build of a program using `std:http` builds the pinned OpenSSL submodule with LLVM-MinGW and caches its archives by Git revision under `build/openssl/windows`. Later builds reuse those archives. A custom installation can still be selected on either platform with `PAPER_OPENSSL_ROOT`. Its prefix must contain `include/openssl/ssl.h` and the two static archives under `lib` or `lib64`.

For manual C or LLVM linking, include `runtime/http.c`, `runtime/tls.c`, `runtime/net.c` and `runtime/memory.c`, along with the static OpenSSL archives and target networking libraries. Windows also needs the system libraries `crypt32`, `bcrypt`, `advapi32` and `user32`. On Linux, include the dependencies reported by `pkg-config --static --libs openssl` and select the two OpenSSL archives explicitly. For streaming bodies also link the [stream runtime](#streams-and-pipes).

### Byte buffers

`ByteBuffer` is an alias for the managed `u8[]` type. Its values work with `std:fs` and ordinary array indexing. Import `bytes` and `ByteBuffer` from `std:bytes` or `std`. The dedicated module also exposes named functions.

- `bytes.alloc(size)` returns a zero-filled buffer. `bytes.slice(buffer, start, end)` copies a byte range with an exclusive end offset.
- `bytes.fromString(text)` and `bytes.toString(buffer)` copy the exact bytes, including NUL. The conversions preserve byte sequences as provided.
- Numeric functions use byte offsets of type `usize` and support unaligned access. Use `readU8(buffer, offset)` and `writeU8(buffer, offset, value)` for a single byte. Multi-byte operations specify `LE` or `BE`, as in `readI32LE` and `writeF64BE`. Integer types are `U8`, `I8`, `U16`, `I16`, `U32`, `I32`, `U64` and `I64`. Floating-point types are `F32` and `F64`.

Writes require exclusive access to the buffer. An out-of-bounds read, write or slice produces a source-located runtime error. Copies allocate in the active memory domain and follow the existing export policy.

Run the [binary header example](examples/bytes.paper) with `./bin/paper run examples/bytes.paper`. It reads the same four bytes in both orders and prints the two different values.

### Streams and pipes

`std:io` exposes a byte-oriented `Stream` over a memory buffer, file or TCP connection. Use `io.memory(initial?)`, `io.openRead(path)`, `io.openWrite(path)` or `io.socket(move socket)` to create one. Opening a file for writing truncates its contents. A memory stream stores a FIFO of bytes and returns an empty buffer when drained.

In an async function, use `await source.readAsync(size?)` to read one chunk on a native I/O worker. Use `await io.openReadAsync(path)` to open a regular file for reading. Opening failures raise `FsError` at `await`. An empty chunk from a readable stream marks EOF. Cancelled operations wait for the worker and discard its result. Use a stream whose reads can finish on their own when timely cancellation is needed.

- `stream.read(maxBytes?)` returns a `ByteBuffer`, with an empty buffer at EOF. `stream.write(buffer)` writes every byte before returning. Both methods block the caller.
- `stream.end()` ends writes and leaves reads available on memory or TCP streams. For a file sink it closes the output file. `stream.close()` closes the entire stream.
- `await io.pipe(source, sink, chunkSize?)` runs on a worker and returns the byte count as `u64`. It completes each write before reading the next chunk and ends the sink at EOF. `io.pipeSync` does the same on the caller's thread. The defaults for reads and pipe chunks are 64 KiB, and the maximum is 16 MiB.

The worker holds the two endpoints until the asynchronous pipe finishes. Cancellation finishes any in-progress chunk, then stops the transfer. Native reads and writes can block until the OS completes them. Memory sinks retain their accumulated data, and pipe itself uses a single reusable chunk.

Run the [buffered pipe example](examples/io.paper) with `./bin/paper run examples/io.paper`. It writes two buffers into a stream and transfers them in four-byte chunks.

For manual linking, include `runtime/io.c`, `runtime/net.c` and `runtime/memory.c`, and the target networking libraries, with `-pthread` on Linux. Async pipes also need `runtime/async.c` and `runtime/synchronization.c`.

### Effect analysis and IR

The compiler infers effects from reachable control flow, call dependencies and implicit destruction. Effects propagate through recursive calls and project ambient memory effects into the caller's memory context. A `pure function` requires an empty inferred effect set. `local function` adds a local effect, and thread entry points reject thread-local effects.

### Arithmetic verification

`--emit boogie` lowers checked MIR to a `.bpl` file. It accepts synchronous functions using integer and Boolean values, local variables, simple assignments, comparisons, branches and returns. Each function is checked for every input in the range of its parameter types. This first version rejects calls, loops, casts, short-circuit operators and operations outside the scalar subset.

```sh
paper build examples/boogie.paper --emit boogie -o example.bpl
boogie /printModel:1 example.bpl
```

Install Boogie and an SMT solver such as Z3 to run the second command. Emitting the file needs only the Paper compiler. The example verifies `divideSafely` and reports two errors in `divideAfterIncrement`, an overflow with `value = 2147483647` and division by zero with `divisor = 0`. Diagnostics include the original Paper file, line and column. The model includes the parameter values and the values at the failed check. The same encoding checks the signed minimum divided by `-1` and follows Paper's truncation toward zero for signed division and remainder.

Run `./bin/paper emit-ir source.paper --stage hir` to see function signatures, effect summaries, typed expressions and lexical statement trees. Use `--stage mir` for the same typed expression table plus basic blocks with control transfers, resumption points, ownership operations and source locations. Both commands emit JSON using the self-hosted compiler's representation. Expression, local and block IDs are scoped to a function. The reference compiler has its own MIR instruction format.

## Source layout

- `src/lexer.paper` tokenizes source. `src/symbols.paper` resolves imports, signatures and aggregate types.
- `src/expressions.paper` and `src/statements.paper` check types and build control flow. `src/ownership.paper` verifies initialization and borrow liveness. `src/emitter.paper` emits C and `src/async_emit.paper` generates resumable frames.
- `runtime/bootstrap.c` handles file I/O, output and generic scratch storage. `runtime/target.h` provides checked arithmetic, OS calls and native ABI support to generated programs.

## License

The Paper compiler is licensed under the [Apache License 2.0](LICENSE). The bundled OpenSSL distribution includes its own license in `build/openssl/windows/LICENSE.txt`.
