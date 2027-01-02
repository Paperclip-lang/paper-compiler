# Paper Language and Runtime Specification

**Implementation baseline:** Paper v0.8.0\
**Status:** Language and runtime specification with design proposals\
**Original draft date:** 2026-12-27\
**Primary implementation:** [Paperclip-lang/paper-compiler](https://github.com/Paperclip-lang/paper-compiler)\
**Original draft:** [paper-lang at `28c398f`](https://github.com/nedobylskiy/paper-lang/blob/28c398f/docs/SPECIFICATION.md)

> Memory safety. Programmable memory. Scalability by design.

## Reading this document

This document records Paper semantics and design proposals. The implementation baseline is the [v0.8.0 release](https://github.com/Paperclip-lang/paper-compiler/releases/tag/v0.8.0). Changes marked as development describe compiler behavior added after that release. Elsewhere, requirements and examples can describe proposed behavior. For the full set of shipped features, see the [compiler README](../README.md#implemented-language). The compiler is self-hosted and emits C for Clang. The TypeScript implementation and direct LLVM lowering sketches below record earlier design work.

## Contents

1. [Vision and scope](#1-vision-and-scope)
2. [Language foundation](#2-language-foundation)
3. [Type system and inference](#3-type-system-and-inference)
4. [Ownership, access and lifetime](#4-ownership-access-and-lifetime)
5. [Resource destruction and errors](#5-resource-destruction-and-errors)
6. [Effects and asynchronous execution](#6-effects-and-asynchronous-execution)
7. [Programmable memory domains](#7-programmable-memory-domains)
8. [Memory-manager contract](#8-memory-manager-contract)
9. [Persistence, snapshots and migration](#9-persistence-snapshots-and-migration)
10. [Concurrency and message passing](#10-concurrency-and-message-passing)
11. [Distribution and compute libraries](#11-distribution-and-compute-libraries)
12. [Unsafe operations and security](#12-unsafe-operations-and-security)
13. [Compiler architecture](#13-compiler-architecture)
14. [Intermediate representation](#14-intermediate-representation)
15. [Lowering to LLVM](#15-lowering-to-llvm)
16. [Runtime and ABI](#16-runtime-and-abi)
17. [Modules, packages and tooling](#17-modules-packages-and-tooling)
18. [Implementation roadmap](#18-implementation-roadmap)
19. [Conformance and benchmarks](#19-conformance-and-benchmarks)
20. [Open decisions](#20-open-decisions)
21. [Reference material](#21-reference-material)

## 1. Vision and scope

Paper is a native systems language that adopts the familiar surface syntax of TypeScript, inferred ownership and deterministic destruction, and typed asynchronous message passing. Its main innovation is to make the physical location and storage policy of application data programmable without weakening the type system. A managed object is a typed logical entity whose representation and placement are chosen by a memory manager. Access to that entity remains subject to ownership, lifetime, bounds and domain rules.

The intended result is a language suitable for embedded systems, services, computational workloads and, through optional libraries, distributed workloads. Code should express what it computes, not hardwire a physical topology. A dataset can live in RAM today, in a tiered RAM/SSD manager tomorrow, or in a separately installed distributed memory implementation. This is placement independence, not a promise that every topology has equal latency, reliability or throughput.

### 1.1 Agreed architectural decisions

| Area | Decision |
|---|---|
| Surface syntax | TypeScript-inspired, without mandatory ECMAScript compatibility |
| Execution | Statically typed, compiled to LLVM IR/bitcode and native code |
| Compiler implementation | Self-hosted compiler in Paper with native release runners |
| Memory safety | Enforced by compilation plus narrowly scoped dynamic checks |
| Memory management | Deterministic lifetime and destruction; no mandatory tracing GC |
| Access | Inferred borrowing and lifetime; no public reference/pointer syntax in safe code |
| Explicit operations | Ownership transfer (`move`) and independent duplication (`copy`) |
| Effects | Automatically inferred; explicit effect constraints are permitted |
| Type inference | Conventional inference plus a proposed static `auto` placeholder |
| Concurrency | Isolated tasks/threads, typed asynchronous messages, optional synchronization primitives |
| Memory | Explicit, programmable memory domains; managed objects cannot escape as owned aliases |
| Managers | Compile-time description and runtime implementation; composability is optional |
| External resources | Location-bound types and transient fields with lifecycle hooks |
| Distribution | External libraries; no mandatory cluster scheduler or distributed runtime in the language |
| Language profile | One language and one set of semantic rules; target/runtime/library availability may vary |
| Intermediate representation | Dedicated Paper IR, not generated Rust/C++ source |

### 1.2 Non-goals

- Full JavaScript compatibility, Node.js interoperability by default, dynamic code evaluation or a drop-in replacement for `tsc`.
- A hidden GC, arbitrary implicit deep copies, unbounded asynchronous queues or unrestricted shared mutable memory.
- A single universal object representation for every memory manager.
- Transparent remote execution that hides network failure or guarantees speedup for arbitrary code.
- Automatic migration of arbitrary native stacks, open OS descriptors or external side effects.
- A requirement for every manager to offer relocation, persistence, encryption, thread safety or nesting.
- A requirement for all targets to provide operating-system, networking or GPU services. Absence of such services is a target/library availability issue, not a different Paper language profile.

### 1.3 Layers and trust

```mermaid
flowchart TD
  A[Paper source] --> B[Compiler: types, ownership, effects, domains]
  B --> C[LLVM native implementation]
  C --> D[Minimal runtime and manager ABI]
  D --> E[Local memory managers]
  D --> F[Optional external libraries]
  F --> G[Persistent, encrypted, distributed, GPU policies]
```

Correctness of the compiler, generated code, trusted runtime contracts, allocator and foreign implementations is part of the trusted computing base. An unsafe or malicious manager can invalidate memory safety; declaring a capability is not proof that its implementation is correct. Manager authors are responsible for honoring the contract, while the implementation SHOULD minimize this trusted code and make compliance testable.

## 2. Language foundation

### 2.1 Surface language

Paper retains familiar `const`, `let`, `function`, `class`, `interface`, `struct`, `type`, `import`, `export`, `if`, `switch`, `for`, `while`, `return`, closures, generics, optional chaining and `async`/`await`. It adds contextual or reserved words such as `memory`, `move`, `copy`, `auto`, `local`, `transient`, `pure` and `unsafe`. The final keyword strategy MUST avoid silently changing the meaning of identifiers in supported TypeScript-like syntax.

```typescript
struct Point {
    x: f32;
    y: f32;
}

function distanceSquared(a: Point, b: Point): f32 {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return dx * dx + dy * dy;
}
```

A source file is a module. Imports, declarations and executable entry points are resolved statically; the compiler reports unresolved symbols and cyclic initialization dependencies. Initial source encoding is UTF-8. Initial lexical grammar follows a well-defined TypeScript-compatible subset, with line comments, block comments, string literals, numeric literals, operators and deterministic precedence. Identifier normalization, automatic semicolon insertion, full Unicode identifiers and decorators are deferred grammar decisions rather than implicit ECMAScript adoption.

### 2.2 Native execution semantics

`const` prevents rebinding a local binding; it does not necessarily mean the object is deeply immutable. Deep immutability is a separately checked property. `let` permits rebinding with the same static type. Mutation is governed by inferred access and ownership; assigning to a field through a read-only access is an error. Initial implementation SHOULD define explicit evaluation order (left to right for evaluated arguments and operands; short-circuit logical operations), avoiding evaluation-order-dependent ownership bugs.

Fixed fields on structures/classes have declared types. Arbitrary new properties, prototype mutation, `eval`, `with`, unchecked coercions and dynamic `any` are not part of safe Paper. Dynamic dictionaries exist as typed libraries such as `Map<K,V>`. Runtime type inspection, if provided, exposes checked metadata and cannot forge typed identities or bypass ownership.

### 2.3 Illustrative grammar fragments

This is a non-exhaustive grammar sketch, not a parser-ready full grammar. `TypeScriptSubset` is the documented subset selected during parser implementation; these productions augment it rather than implement all JavaScript.

```ebnf
MemoryStatement  = "memory" "(" Expression ")" Block ;
UnsafeStatement  = "unsafe" Block ;
TransferExpr     = ("move" | "copy") AssignableExpr ;
AutoType         = "auto" ;
Parameter        = ["move"] Identifier ":" Type ;
FieldDecl        = ["transient"] Identifier ":" Type ["=" Expression] ";" ;
LocalTypeDecl    = "local" "type" Identifier ["=" Type] ";" ;
EffectModifier   = "pure" | "local" ;
FunctionDecl     = {EffectModifier} ["async"] "function" Identifier
                   [TypeParameters] "(" [ParameterList] ")" ":" Type Block ;
```

The syntax for compound effect declarations, explicit domain parameters, implementation contracts and opaque resource definitions is intentionally left open. Initial implementation MUST fail clearly on unsupported constructs rather than parse them with unintended TypeScript semantics.

### 2.4 Switch statements

`switch (value) { case expression: ... default: ... }` accepts integer, floating-point, and `string` selectors. The selector is evaluated once. Case expressions have the selector type and are evaluated in source order until the first match. Numbers use ordinary equality, including floating-point equality. String comparisons use the full UTF-8 byte sequence.

An optional `default` handles a selector for which no case matches. It may appear anywhere and at most once. Execution starts at the matching clause, or at `default` if no case matches. Failing both, execution continues after the switch. Entering a subsequent clause by fallthrough runs its body without evaluating its case expression.

Each clause has its own lexical scope. Leaving it releases owned values in that scope, including on fallthrough. `break` exits the nearest enclosing switch or loop. `continue` targets the nearest enclosing loop. A string selector is borrowed or held by an owned temporary during dispatch. Its borrow or temporary ends before the selected body executes.

### 2.5 Function values

A synchronous function can be stored in a binding, passed as an argument or returned from a function. A function value can refer to a named function, including an imported function, or use one of these literal forms.

```typescript
function apply(f: (value: i32) => i32, value: i32): i32 {
    return f(value);
}

function main(): void {
    const double = function (value: i32): i32 { return value * 2; };
    const increment = (value: i32) => value + 1;
    const decrement = (value: i32): i32 => { return value - 1; };
    print(apply(double, 20));
    print(apply(increment, 20));
    print(apply(decrement, 20));
    print(apply(value => value * 3, 20));
}
```

A function type has the form `(ParameterTypes) => ResultType`. Parameter names are optional in types. Compatibility requires identical parameter and result types and identical ownership transfer for managed parameters. A literal can infer its parameter types from an expected function type and its result from an expected result type or its body. The single-parameter spelling `value => expression` requires an expected function type. An expression body supplies the result directly. A block body uses explicit `return` for a non-void result.

The callee is evaluated before its arguments, which are evaluated from left to right. Borrowing and `move` follow the same rules as named calls. For an unqualified function type, an indirect call conservatively unions the effects and parameter access requirements of all functions used as values with that signature in the compiled module graph. This can include targets in imported functions that are never called.

Development. A synchronous callback without captures can use a type such as `pure (i32) => i32`. In a context expecting that type, a named function or a capture-free literal is checked to have an empty inferred effect set. Pure callback types have their own target sets, so an effectful callback of the same unqualified signature cannot affect calls through the pure type. Keep the qualifier on bindings, parameters and results that pass the callback on.

```typescript
pure function twice(f: pure (i32) => i32, value: i32): i32 {
    return f(f(value));
}

function main(): void {
    print(twice(value => value + 1, 40));
}
```

Async, thread and extern declarations use their dedicated call mechanisms. Function values cannot take concurrency handles as parameters.

### 2.6 Captures and closure lifetimes

A literal captures an outer local when its body refers to that name. A copyable local is captured by value at closure creation. A scoped closure borrows managed captures. The borrow is shared for reads and exclusive when the body writes through the capture or passes it to a call that requires exclusive access. Write `move` before an arrow or anonymous `function` to transfer ownership of its managed captures once, at creation. Each transfer requires an initialized owning local in the destination memory domain. Copyable captures are snapshots in either form.

```typescript
function addTo(base: i32): closure (i32) => i32 {
    return (value: i32) => base + value;
}

function measured(move text: string): closure () => usize {
    return move () => text.length;
}

function measureNow(f: scoped () => usize): usize {
    return f();
}

function main(): void {
    const text = "Paper";
    print(measureNow(() => text.length));
    const measure = measured(move text);
    print(measure());
    print(addTo(10)(32));
}
```

`(T) => R` is the type of a function without an environment. `closure (T) => R` is an owning closure. It follows the usual ownership rules for bindings, parameters and returns. Moving it transfers the environment. Copying it deep-copies the owned captures into the destination domain, subject to the source domain's export policy. Destruction releases owned captures once in reverse capture order. The order of captures is the order in which the literal body first refers to them.

`scoped (T) => R` is a closure with a scoped lifetime. It can be used as a temporary, stored in a `const` local, or passed as a borrowing argument to a synchronous function. A capture borrow remains live through the last use of the closure or its aliases, including argument evaluation and the call itself. While an exclusive capture is live, access to the original place conflicts with the closure's borrow. The original place can be accessed again on paths with no later use of the closure. A live capture borrow cannot cross `await`. Scoped closures cannot be moved, copied, returned, stored inside another value or captured by another closure.

Captured bindings cannot be reassigned. A scoped closure can modify the object behind an exclusive capture. Snapshot and moved captures are read-only in the closure body. Memory managers, concurrency handles and lock guards cannot be captured. Creating a closure with an environment allocates in the current memory domain. Effects include that allocation, the possible call targets and cleanup of owned captures.

### 2.7 Class methods, inheritance and interfaces

A class can declare synchronous methods with an implicit borrowing receiver named `this`. A method can read its receiver, modify fields when it has exclusive access, and call other methods. Reads, writes, consuming parameters, returned values and effects use the same checks as named functions.

An ordinary synchronous instance method can explicitly reborrow its entire receiver with `const that = borrow this;`. The binding holds exclusive access to the receiver. It can be used to call methods, modify fields, or lend access to a scoped callback. Conflicting accesses to the receiver are rejected while the reborrow is live.

Returning that binding makes the method result an exclusive borrow of its receiver. The compiler infers this contract from the body. The return type is the class of the receiver and can be inferred or written as a normal result type. Every successful return must agree on result ownership. Inherited method contracts must also agree on result ownership. Interface signatures continue to describe owned results.

A call can use the borrowed result directly as the receiver of the next call or bind it to a `const` local. The receiver's owner remains at the call site and can be used again after the last use of the borrowed result. A result from a temporary receiver can only be used within the same full expression. A borrowed result cannot be transferred as an owned value. An exception raised by the method yields no borrowed result.

A cascade statement evaluates a class receiver once and performs instance calls on it in order:

```paper
with (slider) {
    .setMin(0.0);
    .setMax(100.0);
}
```

Each entry must be an instance method call and ends with a semicolon. Results are discarded under normal ownership rules, and task results cannot be discarded. The block holds exclusive access to an existing receiver until its last use. A temporary receiver remains owned by the block. If an entry throws, subsequent entries are skipped and the usual scope cleanup applies.

```typescript
interface Resettable {
    reset(): void;
}

class Counter {
    value: i32;

    add(amount: i32): void { this.value += amount; }
    addOne(): void { this.add(1); }
}

class BoundedCounter extends Counter implements Resettable {
    limit: i32;

    override add(amount: i32): void {
        if (this.value + amount <= this.limit) super.add(amount);
    }

    reset(): void { this.value = 0; }
}

function main(): void {
    const counter = new BoundedCounter(0, 0);
    counter.addOne();
    print(counter.value);
}
```

Overloads share a name and differ by their number of explicit arguments or by exact parameter types. The receiver, result type, effects and ownership modifiers do not distinguish overloads. Resolution considers arity first and chooses a unique match for the argument types. It ranks the default type of a bare numeric literal ahead of a fitting contextual conversion. If candidates require equally ranked conversions, supply a typed argument or an explicit cast. Argument expressions are evaluated once, from left to right after the receiver.

A class has at most one concrete base class. The base appears first in an `extends` list, and a class may inherit multiple interface contracts through `extends` or `implements`. Each class contributes its overloads. A matching method signature overrides the inherited implementation and preserves its result type and parameter ownership. `override` requires such a match. `super.method(...)` resolves the call starting at the direct base.

Explicit `constructor(...)` declarations are selected by `new` using the same overload rules. A constructor has a `void` result and may omit the result annotation. A derived constructor first calls `super(...)` on its base initializer. Then each field declared by the class must receive exactly one initial assignment of the form `this.field = expression`, in any order, before ordinary body statements run. Local bindings may compute initializer values. Initializer expressions may use parameters and local bindings, with receiver access available once all fields have been initialized. Managed field initializers require owned values in the object's domain. Constructor bodies and base calls contribute their inferred effects to the construction expression.

A class with no explicit constructor and no explicit constructor in its ancestry uses its field values as positional arguments, from the oldest base to its own fields. A subclass that adds no fields may inherit an explicit constructor. A subclass that adds fields to a base with an explicit or inherited constructor needs its own constructor. `super(...)` uses the corresponding constructor or positional initializer of the base class.

Public classes are declared with `export class`. Named imports such as `import { Counter as RemoteCounter } from "./remote"` assign local aliases that resolve to the original class identity in type annotations, inheritance clauses and construction expressions.

Development. Overload resolution uses the receiver's static type and the argument types. Calls to public and protected instance methods then dispatch to the most-derived implementation of the selected signature on the active receiver. An inherited method keeps its declaring class as the static type of `this`. Calls on that receiver still dispatch virtually. A call such as `super.addOne()` selects only the base body directly. If that body calls `this.add(1)`, the nested call selects the active receiver's implementation of `add`. Private methods and static methods use static dispatch.

A non-consuming parameter of a base class type can borrow a derived object. The borrow retains the active receiver, preserves the allocation's memory domain and checks access against the original owner. Overloads prefer an exact argument type and, among base conversions, a closer ancestor. Passing an owner to a `move` parameter, assigning to a binding and returning an object require the exact type.

The compiler checks virtual calls against the union of possible implementations' effects and parameter access requirements. An override preserves the result type and parameter ownership and can propagate only exceptions covered by the inherited signature. During execution of a constructor or destruction of a class subobject, dispatch is limited to the class currently being constructed or destroyed. Once construction returns, the complete object's class is active.

An `interface` declares method signatures and can extend other interfaces. Its name is used exclusively in inheritance clauses. A concrete class satisfies an inherited interface when its visible methods cover each required overload with the same result and ownership rules. A `pure` requirement also checks the implementation's inferred effects. Interface declarations carry no object layout or runtime dispatch.

Class fields, methods and constructors can declare `public`, `protected` or `private`. Public access is the default. A private member can be used in the declaring class. A protected member can also be used in subclasses. These checks use the lexical class, including closures declared inside its methods. Implicit positional construction checks access to the fields it initializes. An override may widen visibility, and interface requirements must be satisfied by public instance methods.

Static methods are called through a class name and have no implicit receiver. They support overloads and static inheritance. From a static method, `super` resolves a static member starting at the direct base class. An inherited static field refers to the same storage declared by the base. A subclass may declare a new static field of the same name to give it separate storage.

Static fields have explicit types. Copyable fields without an initializer start at zero. Managed fields require an owned initializer value. An initializer runs once, on first access, in the default memory domain. A recursive initializer is a runtime error. Managed reads produce owned copies in the active domain. Assignments replace the stored value in the default domain, and managed static storage is released at process exit. Static field access has the `local` effect and includes the initializer's effects.

Development. A direct mutation through a managed static read is rejected, including array `push`, assignments to nested fields or elements, and calls that require exclusive access to the copied value. Bind the copy to a local, modify it, then replace the static field with the updated owner.

#### Instance properties

A class can declare a computed property by defining a getter, a setter, or both. The getter takes no parameters and requires an explicit non-void result type. The setter takes one typed parameter, can declare it `move`, and returns `void`. The setter may omit `: void`. A getter and setter for the same property have matching result and value types. Each accessor has its own visibility. The first version supports class instance properties.

```ts
class InvalidPort extends Exception {}

class ServerConfig {
    private storedPort: i32;

    constructor(port: i32) { this.storedPort = port; }

    get port(): i32 {
        return this.storedPort;
    }

    set port(value: i32) throws InvalidPort {
        if (value < 1 || value > 65535) throw new InvalidPort("invalid port");
        this.storedPort = value;
    }
}
```

Reading `config.port` calls the getter. A property without a getter cannot be read. Plain assignment evaluates the receiver and right-hand side once, in that order, then calls the setter. The receiver is kept valid while evaluating the value. The setter holds exclusive access during the call, so a right-hand-side read such as `config.port = config.port + 1` is allowed if the read ends before the setter runs. A conflicting borrow that remains live during the setter is a compile-time error. A property without a setter cannot be assigned. Compound assignments and increment or decrement require an explicit read and plain assignment in this version. Bind an awaited result before assigning it to a property.

The accessor body is a method and follows ordinary ownership, memory-domain and effect rules. A managed getter result must be owned. Returning a copy of a backing field uses `return copy this.field`. A setter with a `move` parameter requires an owned argument, such as `config.name = move label`. The parameter is cleaned up by the setter on a checked failure if ownership has not otherwise been transferred. Either accessor can declare `throws`. Reading or assigning the property must catch or declare the corresponding checked exceptions.

Instance accessors use virtual dispatch and can be overridden under the existing method contract rules. `super.name` selects the base accessor directly. An accessor cannot share its name with an instance field or ordinary instance method in the same class hierarchy. A getter and setter are separate accessors for override and visibility checks. Properties have no backing storage of their own and do not participate in field enumeration or decomposition. Use an explicit read to include a property in an Object, as in `{ port: config.port }`. The [properties example](../examples/properties.paper) includes a managed setter and a checked exception.

## 3. Type system and inference

### 3.1 Built-in types

| Family | Proposed types | Notes |
|---|---|---|
| Signed integers | `i8`, `i16`, `i32`, `i64` | Fixed-width two's-complement values |
| Unsigned integers | `u8`, `u16`, `u32`, `u64` | Fixed-width |
| Target-sized values | `usize`, `isize` | Sized by target; portable formats specify explicit width |
| Floating point | `f32`, `f64` | IEEE-oriented semantics; no silent reassociation by default |
| Boolean | `bool` | No automatic truthiness for arbitrary objects |
| Text | `string` | Immutable UTF-8-oriented abstraction; byte and character operations distinguished |
| Unit and bottom | `void`, `never` | No normal return for `never` |
| Optional | `T?` | Tagged absence, proposed equivalent to `T | null` |
| Arrays | `T[N]`, `T[]` | Fixed inline storage vs managed dynamic collection |
| Records | `struct`, `class` | Value aggregates vs identity-bearing objects |
| Unions | `A | B` | Statically known alternatives; tagged layout by default |
| Generics | `T`, `T extends Base` | Named functions and classes specialize for concrete type arguments |

The type `number` from JavaScript is not a necessary primitive. A possible TS-compatibility alias `number = f64` remains an explicit design decision; integer widths and conversions must not depend accidentally on JS numeric representation. Integer literal inference uses a documented default (proposed `i32` when representable) and contextual typing when available. Constant conversion must be checked. Overflow policy in safe code is proposed to be checked arithmetic with explicit wrapping/saturating operations; failure semantics must be defined before implementation. Floating-point exceptional values and conversion to integers need specified behavior. There is no implicit narrowing, pointer-to-integer casting or unchecked reinterpretation in safe source.

### 3.2 Static `auto`

`auto` instructs the compiler to solve a static type, not to postpone checking until execution. It can occur in type annotations and inferred result types:

```typescript
const x: auto = 100;
const user: auto = new User("Andrew");
function getUser(): auto { return new User("Andrew"); }
```

A proposed extension permits `Promise<auto>` and other solvable nested placeholders. Unresolved or ambiguous constraints are errors. Recursive signatures may need explicit annotations when inference cannot find a unique result. A public inferred type is written into module metadata; a later change is an API change. `auto` cannot erase effects, domain identity, ownership, mutability, or location restrictions. Ordinary TS-like inference without writing `auto` remains supported.

### 3.3 Values, objects and conformance

`struct` defines a value aggregate with fields; it is copyable only if all fields meet copy rules. A `class` defines an identity-bearing, normally owned object. A value may contain an owner; then copying is not an implicit bitwise operation. The compiler tracks separate properties such as trivially copyable, deep-copyable, transferable, shareable, local and snapshot-compatible. These are proposed internal traits, not forgeable empty interfaces. Implementations of unsafe intrinsic traits need trusted validation.

Interface conformance is opt-in through `extends` or `implements`, as described in [§2.7](#27-class-methods-inheritance-and-interfaces). The compiler checks required public method signatures, ownership rules and any `pure` requirement. Interface names are used in inheritance clauses only. Virtual calls use class receivers.

Generic substitutions preserve ownership, effects, domain relationships, resource locality and ABI identity. Proposed discriminated-union narrowing relies on checked tags and exhaustive discriminant analysis. A type assertion must preserve lifetime and memory safety.

### Object literals and JSON

Implemented since v0.3.0. An object literal such as `{ task: "compile", files: 3, ok: true }` creates an owned Object with fixed field names and inferred types. Field names are identifiers. Initializers evaluate in written order, and Objects with the same field names and types have the same inferred type regardless of field order. An existing managed value used to initialize a field must be transferred with `move` or duplicated with `copy`.

`Object.keys(value)` evaluates a fixed-shape Object once and returns a new `string[]` of its field names, sorted by identifier bytes. This order is independent of literal field order and does not change initializer evaluation order.

When the expected type is `JsonValue`, object and array literals construct JSON directly and can include mixed arrays and JSON `null`. `JSON.stringify` also accepts supported Paper scalars, structs, Objects and arrays and produces compact JSON. Import `JSON` and `JsonValue` from `std:json` or `std`. See the [JSON example](../examples/json.paper) for parsing and serialization.

Development. A context that expects a concrete class can use `JSON.parse(text)` directly. The compiler selects an accessible static overload named `from` with exactly one `JsonValue` parameter and the expected class as its result. The factory receives the successfully parsed value under the normal parameter ownership rules. Its inferred effects and checked exceptions apply at the call site. Invalid JSON throws `JsonError` before the factory runs. The ordinary `JsonParseResult` form reports syntax errors as values.

```typescript
import { JSON, JsonValue, JsonError } from "std:json";

class ConfigError extends Exception {}

class Config {
    timeoutMs: f64;

    static from(json: JsonValue): Config throws ConfigError, JsonError {
        const timeout = json.q("server?.timeoutMs");
        if (timeout.kind() != JSON.Number) throw new ConfigError("expected a numeric timeout");
        return new Config(timeout.asNumber());
    }
}

function main(): void {
    try {
        const config: Config = JSON.parse('{"server":{"timeoutMs":250.5}}');
        print(config.timeoutMs);
    } catch (error) {
        print(error.message);
    }
}
```

`value.q(path)` and `JSON.q(value, path)` return an owned `JsonValue`. Use dot-separated property names and zero-based bracket indices. The empty path copies the root value. A missing final property or out-of-range index yields JSON null. The optional operator `?.` short-circuits on a null or missing receiver, including before a bracket index as in `items?.[0]`. A required step on the wrong kind and a malformed path throw `JsonError`. Use `JSON.get` for literal property names containing path separators. `asNumber()` converts a JSON number to `f64` and throws `JsonError` for a different JSON kind or an infinite result. `numberText()` returns the exact numeric text.

`JsonError` is a checked subclass of `Exception` exported by `std:json` and `std`. Catch or declare it according to the [synchronous checked exception rules](#51-checked-exceptions). Both namespace calls and instance methods declare `JsonError` when reading a value can fail. `get` and `has` require an object, and `at` and `length` require an array. A missing key yields JSON null from `get` and false from `has`. An out-of-range index yields JSON null from `at`. `asString`, `asBool`, `numberText` and `asNumber` require the corresponding JSON kind. The same checked exception applies to contextual parsing and path queries. `kind` inspects any JSON value without throwing. Ordinary `JSON.parse` reports invalid input through `JsonParseResult`.

### 3.4 Collections and strings

Dynamic `T[]`, strings, maps and slices are library-backed or compiler-known managed abstractions. A dynamic array owns its allocated buffer and any owned elements. Array indexing checks bounds unless the compiler proves the check redundant. Slicing produces a safe, scoped view or an independently owned copy; no view may survive reallocation, destruction or conflicting access. Iteration over mutable collections must not invalidate active views. Strings do not expose mutable bytes unless there is a distinct, checked buffer API. For `string`, `.length` is the number of UTF-8 bytes and `text[i]` reads a bounds-checked byte of type `u8`.

Dynamic arrays provide these length-changing operations. Indexes are zero-based and the remaining elements keep their relative order.

| Method | Operation | Result |
|---|---|---|
| `push(value)` | Append a value | `void` |
| `unshift(value)` | Insert a value at the front | `void` |
| `insert(index, value)` | Insert before the indexed element. An index equal to `.length` appends the value. | `void` |
| `pop()` | Remove the last element | `T` |
| `shift()` | Remove the first element | `T` |
| `removeAt(index)` | Remove the indexed element | `T` |

Empty removals and invalid indexes are bounds errors with a source-located runtime diagnostic. Fixed arrays have a constant length. A length-changing operation requires exclusive access to the array. Insertions consume managed inputs, so use `move`, `copy`, or an owned temporary. Removals return the element by value and transfer ownership of managed elements into the result. Extraction of a managed element requires the array's memory domain to be active. A named task array also supports these methods. Its removed tasks continue to require explicit consumption. See the [array mutation example](../examples/array-mutations.paper).

- `left + right` concatenates two strings and returns an owned string. `==` and `!=` compare the full byte sequences, including embedded zero bytes. Comparisons do not normalize Unicode.
- `text.slice(start, end)` and `text[start:end]` copy the half-open byte range into an owned string. The end may be omitted and defaults to `.length`. In bracket syntax, an omitted start defaults to zero. Negative or reversed ranges, endpoints beyond `.length`, and endpoints inside a UTF-8 scalar are errors.
- `text.trim()` returns an owned string with leading and trailing Unicode White_Space removed.
- `text.split(separator)` returns an owned `string[]`. A nonempty separator matches literal UTF-8 bytes from left to right with nonoverlapping matches. Empty fields are preserved, including at the ends. An empty separator splits by Unicode scalar value and gives an empty array for empty input.
- `text.includes(needle)` returns whether the literal UTF-8 byte sequence occurs in `text`. An empty needle always matches. The operation borrows both strings.
- Operands and receivers are borrowed. New strings and split arrays are allocated in the active domain. Producing text in another domain requires permission to export the source text. Comparisons and reading a split separator only borrow their inputs.

#### Collection iteration

The forms `for (const item of collection)` and `for (const key in collection)` evaluate the collection expression once before the first iteration. Use `const` or `let` with a single identifier and an optional type annotation. The binding is local to the loop body. `break` exits the loop and `continue` advances to the next item.

| Collection | `for … of` | `for … in` |
|---|---|---|
| Fixed or dynamic array of ordinary values | Elements in index order | Zero-based `usize` indices |
| `string` | UTF-8 bytes as `u8` | Zero-based byte offsets as `usize` |
| Fixed-shape `Object` | — | Sorted keys as `string`, in the same order as `Object.keys` |

Array and string index iteration snapshots the length at entry. Later changes to an array's length do not change the emitted index range. Value iteration keeps the source available across iterations. A copyable element is bound by value, and a managed element is borrowed read-only. Use `copy item` to retain an independent managed value. The ordinary borrow checker applies to source mutation and suspension. An owned temporary used for value iteration is dropped when control leaves the loop. See the [collection loop example](../examples/collection-loops.paper).

### 3.5 Quoted strings and templates

Implemented since v0.5.0. Single and double quotes both produce a `string` and use the same escape rules. The other quote can appear unescaped. Escapes include `\n`, `\x41`, `\u0041` and `\u{1F642}`. A backslash followed by a line break continues a quoted literal without adding a newline. Legacy octal and decimal escapes are rejected.

A backtick template can span lines. In an untagged template, each `${expression}` must produce a string, Boolean or numeric scalar. Substitutions evaluate from left to right and are converted to text in the resulting string. Escape a backtick or the interpolation opener with a backslash.

A tagged template calls a callable expression. The tag is evaluated first, followed by the substitutions from left to right. The first argument is a `string[]` of decoded text chunks, with one more chunk than there are substitutions. Empty chunks are preserved. Each substitution is passed as a separate argument of its original type. Ordinary call typing and ownership rules apply, and the tagged expression has the tag's result type.

```typescript
function doubled(parts: string[], count: i32): string {
    return `${parts[0]}${count * 2}${parts[1]}`;
}

function main(): void {
    const name = 'Paper';
    print(`Hello ${name}!`);
    print(doubled`Total ${21}.`);
}
```

### 3.6 Generic functions and classes

```ts
class Box<T> { value: T; }

function box<T>(value: move T): Box<T> {
    return new Box<T>(move value);
}

function get<T>(value: Box<T>): T {
    return copy value.value;
}

const first = box<i32>(42);
const second = new Box("Paper");
print(get(first));
print(get(second));
```

Named functions and classes may declare comma-separated type parameters. A concrete class type, such as `Box<i32>`, is distinct from other instantiations of the same declaration. Type parameters may occur in signatures, fields and bodies. An exported generic declaration is instantiated in its defining module, including when imported under an alias.

A function call can supply all type arguments explicitly or infer them from its value arguments. Inference follows occurrences in parameter types, including matching arrays, classes and callable signatures. A class construction can infer from a contextual class type, from its sole constructor, or from the positional fields of a class with no constructor or base class. Supply explicit type arguments when an argument cannot be inferred. A generic function used as a function value requires explicit type arguments.

`T extends Name` accepts a named class or interface as a bound. The concrete type must be that class, derive from it, or conform nominally to that interface, including inherited conformance. The compiler checks the bound before compiling a new specialization. Functions and class methods are checked for each concrete substitution. Fields and calls retain the ordinary rules for visibility, moves, copies, checked exceptions and effects. An owning parameter of type `T` consumes the argument according to the concrete type. When `T` is a promise, its owner must still await, cancel, detach or transfer it under the usual rules.

Type arguments are specialized at compile time. The compiler reuses the same instantiation for repeated uses of the same declaration with the same concrete arguments. The [generics example](../examples/generics.paper) demonstrates an interface bound.

An error discovered while checking a specialization keeps its original source location. The compiler adds source-located notes for the sites that requested the specialization and lists the concrete type arguments. For nested specializations the notes run from the innermost site back to the original use.

### 3.7 Array slices, spread and destructuring

`values[start:end]` copies the half-open element range of a fixed or dynamic array into an owned `T[]` in the active memory domain. Omitted endpoints default to zero and the source length. Bounds are checked. Negative endpoints, reversed ranges and endpoints past the source length cause a runtime diagnostic. The source and endpoints are evaluated once, from left to right.

An array literal with spread has a dynamic array result. Its ordinary and spread elements must have one common type. A fixed-shape Object literal can spread other fixed-shape Objects. Field names remain known statically, and duplicate fields are a compile-time error. Spread operands are evaluated once, in source order. The ownership rules are as follows.

- `...value` uses ordinary value copies for copyable elements or fields.
- `copy ...value` uses the normal copy operation for managed elements or fields. Copies allocate in the active memory domain and enforce domain export rules. Directly spreading a slice can copy its range into the result in one pass.
- `move ...value` consumes an owning dynamic array or Object and transfers its managed contents. For a fixed array of copyable values it follows ordinary value-copy semantics. The operand of a move spread must be a whole array or Object. The usual memory-domain rules apply to transfers.

```ts
const numbers = [1, 2, 3, 4];
const [first, ...rest] = [...numbers[:3]];

const report = { task: "compile", files: 3, ok: true };
const summary = { copy ...report, cached: false };
const { task: label, ...details } = move summary;
```

`const` and `let` accept flat array and Object binding patterns. An Object entry `field: name` renames the local binding, and a final `...name` collects the unselected fields or remaining elements into a new owned value. Array patterns require enough source elements for their positional entries. Unknown Object fields are compile-time errors. Nested patterns, defaults and assignment patterns are reserved for later work.

The right-hand side is evaluated once. An owned source, including `move source`, `copy source` or an owned temporary, transfers selected managed contents into the new bindings. A borrowed source yields ordinary copies of copyable parts and checked borrows of managed parts. Collecting managed contents into a rest binding requires an owned source. Unselected managed contents of an owned source are released with the source. A task array supports whole-array `move ...tasks` into another task array, which assumes the obligation to consume its tasks. Slices and destructuring bindings apply to ordinary arrays. The [decomposition example](../examples/decomposition.paper) shows the implemented forms.

## 4. Ownership, access and lifetime

### 4.1 Invariants

For exclusive owned memory, each live owned allocation has one logical owner; an object can be a root or a child owned by another object. Ownership is affine: consuming an owner invalidates the source, and unused owned values are destroyed. A borrowed view permits an access but never becomes an independent owner. A moved or destroyed place is uninitialized until a valid new value is assigned. Trivially copyable scalars have value semantics. Explicit shared types are exceptions to exclusive ownership and implement their own checked sharing contracts.

No safe constructs can create a use-after-free, double destruction, out-of-bounds access, forged handle or conflicting mutable aliases, assuming a correct compiler and compatible trusted runtime. Memory safety does not imply absence of deadlocks, algorithmic races, resource exhaustion or application logic bugs.

### 4.2 Source-level rules

```typescript
const user = new User("Andrew");
print(user);                  // inferred read access
rename(user);                 // inferred exclusive access if body writes
const cloned = copy user;     // independent duplication
const owner = move user;      // consumes the owner
print(user);                  // ERROR: use after move
```

The initial rule for an ordinary declaration `const b = a` when `a` is a non-copyable object is a scoped, non-owning alias (not a silent move or clone). This draft choice keeps move costs explicit; if alias escapes or conflicts, compilation fails. A new allocation or an owned return binds its produced owner normally. A scalar assignment copies the value. An owning field initialization, collection insertion or by-value consuming parameter requires a fresh owned expression or explicit `move`/`copy`. `move` cannot consume a borrowed alias. Temporary borrowing through function arguments or field access is implicit; all such operations are explicit in IR.

`copy` creates an independent value for trivially copyable types and duplicates the owned graph of exclusive managed objects in the destination domain. Copies follow the applicable export and import policies. A resource type can forbid copying or specify how its owners share the resource.

Copying a class with a `drop` method, including an inherited one, requires its own public synchronous `clone(): ClassName` method. The method borrows the source read-only, declares no checked exceptions, and returns a new owner in the destination domain. The copy operation invokes the method after checking the source's export policy. The method implements any resource duplication the type needs. Arrays, Object fields, and closure captures that are copied use the same rule for their managed values. Array slices and copy spreads check the element type. For opaque closure captures and dynamically typed exceptions, the runtime also checks the concrete type before copying a resource.

`TcpListener`, `TcpSocket`, `UdpSocket`, `ChildProcess` and `Stream` are shared resource types with reference-counted native state. An explicit `copy` retains another owner of that state, sharing the original native descriptor or endpoint. Dropping an owner releases its reference, and the final release performs the resource's cleanup. See [child processes](#66-child-processes), [sockets](#67-tcp-udp-and-dns) and [streams](#610-streams-and-pipes) for the effects of close, shutdown and wait operations.

### 4.3 Inferred access and function contracts

A function parameter of non-copyable type without `move` is a non-owning use. A body that reads a parameter requires read access; a body that modifies it requires exclusive access to the relevant place; a body that stores the parameter in an owning field without explicit ownership transfer is rejected. A consuming signature is explicit:

```typescript
function register(move user: User): void {
    records.push(move user);
}
```

Returning an independent owned result must consume an owned value or produce a fresh result. Returning an inferred borrowed view is permissible only when its origin is a parameter or other provably longer-lived place and the interface records that relationship; returning a view into a local allocation is rejected. For the first implementation, restricting borrowed returns to obvious single-origin access is appropriate; ambiguous signatures should fail with actionable diagnostics. The language does not require user-written reference or lifetime syntax.

Within one place, many simultaneous read accesses or one exclusive write access are allowed, not both. Disjoint fields and proven non-overlapping slices may be accessed independently. An access ends after last use along a control-flow path, not necessarily at lexical block end. Moving/destroying a place, replacing its owner, reallocating a collection or relocating affected storage while an access is live is prohibited or coordinated by the manager. Branches, loops, matches, early returns, closures and exceptions require flow-sensitive analysis. Generic constraints and exported metadata record read/write/access-origin and ownership behavior. A separately compiled callee cannot strengthen an access effect invisibly.

### 4.4 Example diagnostics

```typescript
function bad(): auto {
    const localUser = new User("A");
    return localUser.profile;  // ERROR if result is a borrowed local view
}

function conflict(a: User): void {
    const view = a.profile;
    a.replaceProfile(new Profile());
    print(view);               // ERROR: invalidated view is still live
}
```

The diagnostic SHOULD point at the origin of the access, the conflicting operation and the later use, and suggest an explicit copy, a shorter scope or ownership transfer when appropriate. Escaping closures have inferred capture modes; capture by move must be explicit, captured borrowed data cannot outlive its owner, and async/task captures have additional transferability restrictions.

### 4.5 Cycles and shared ownership

Exclusive ownership must not create self-owning or mutually owning cycles. The first implementation can restrict unsafe recursive graph construction: non-owning links are lifetime-scoped, or represented via checked logical IDs whose resolution may fail. Optional library types `Rc<T>`, `Arc<T>`, `Weak<T>`, immutable shared values and synchronization-backed handles may be added. Reference counting is explicit and may leak if strong cycles are permitted; there is no tracing collector required to recover them. Generational handles into an arena are an alternative for graphs. Domain destruction may free all arena storage, but must not silently skip required resource finalization.

## 5. Resource destruction and errors

Objects are destroyed at deterministic points dictated by ownership and control flow. Live local owners are dropped in reverse declaration order when control leaves their scope. A class can define `drop(): void`, which runs before its owned fields are released. Cleanup respects initialization and ownership transfers, including on early returns and checked exception paths. Resource APIs requiring asynchronous shutdown use an explicit close operation.

```typescript
class Connection {
    private transient socket: SocketDescriptor?;
    drop(): void {
        if (this.socket != null) {
            this.socket.close();
        }
    }
}
```

Recoverable failures can be represented as return values or checked exceptions. Runtime panics, including bounds failures, checked integer overflow and allocation failure, terminate execution outside the checked exception mechanism. Process kill, power loss and abort do not guarantee destructor completion. Durable resources need explicit transactions or recovery logs.

### 5.1 Checked exceptions

Implemented since v0.8.0. `Exception` is a built-in managed class with a `string` message and a `formatStackTrace(): string` method. A subclass can add fields and methods. Its constructor initializes the base with `super(message)`.

```typescript
class InvalidPort extends Exception {
    port: i32;

    constructor(port: i32) {
        super("Port must be between 1 and 65535");
        this.port = port;
    }
}

function validatePort(port: i32): void throws InvalidPort {
    if (port < 1 || port > 65535) throw new InvalidPort(port);
}

function main(): void {
    try {
        validatePort(70000);
    } catch (error: InvalidPort) {
        print(`${error.message}: ${error.port}`);
        const trace = error.formatStackTrace();
        if (trace.length > 0) print(trace);
    }
}
```

- A function declares exceptions it can propagate after its result type, using `throws Type1, Type2`. Each listed type must be `Exception` or a subclass. A declared type covers its subclasses. The compiler checks a synchronous throwing call at the call site and checks the declared exceptions of an async task at `await`. A `throw` is checked using the operand's static type.
- Every checked exception must be covered by an enclosing catch or the current function's `throws` clause. A typed catch covers its type and all subclasses. A narrower catch can handle matching objects at runtime, but it does not discharge a broader declaration. The entry function `main` cannot declare `throws`, so all exceptions reaching it must be handled.
- Each `try { ... }` has one `catch (name: Type) { ... }` or `catch (name) { ... }`. Omitting the type catches all `Exception` values. At runtime the innermost matching catch receives the exception according to its concrete class. The catch applies to the try body. Use nested try blocks to handle multiple cases or to catch errors thrown by a handler.
- `throw` consumes an owned exception. Throw a fresh object with `throw new Type(...);` or transfer a named owner with `throw move error;`. The catch binding owns the exception, including its concrete class, subclass fields and existing trace. Crossing a scope on an exceptional path destroys live local owners and releases guards as on other scope exits.
- Checked exception constructs and direct synchronous throwing calls work in synchronous and async functions, including inside `memory (manager)`. Within one domain the exception is transferred by ownership. If propagation reaches a handler in another domain or leaves a function's selected domain, the exception is deep-copied to the handler's domain or the function's incoming domain before the source is destroyed. This copy obeys the source domain's export policy. Catch inside the selected domain to handle an exception without exporting it.
- If a local manager is constructed with a literal `false` export flag, the compiler rejects a throw or throwing call with any exception path out of that domain. A matching catch in the same domain discharges that path. When the export policy is determined at runtime, the export check runs before the copy and a denial is a runtime error.
- Synchronous callable types can declare a checked exception as in `scoped (string) => i32 throws ConfigError` or a list as in `() => i32 throws (ConfigError, IOError)`. Calls through values check the callable's declared errors. Constructors, `pure` functions and callbacks, thread functions, interface methods and foreign declarations cannot declare `throws`. There is no `finally` clause.

A generic function can forward the checked errors of a callback. In the example below, `E` is inferred from the callback. A callback that can raise multiple types supplies the full set, while a nonthrowing callback supplies the empty set. When supplying individual type arguments explicitly, use `void` for the empty set. An inline callback can infer its escaping exceptions in this generic context. A catch inside the callback handles errors before they become part of the call contract.

```typescript
function apply<T, U, E>(value: T, f: scoped (T) => U throws E): U throws E {
    return f(value);
}
```

Arguments to `new Class(...)` are evaluated left to right before the instance is allocated. If an argument throws, earlier owned arguments are dropped and the exception propagates normally. This applies to explicit constructors and positional class initialization. Object literal fields and ordinary array literals containing a spread use the same evaluation and cleanup rules. In other managed array literals a throwing element initializer must be evaluated before the literal.

### 5.2 Exception stack traces

The compiler emits source-located frames along checked exception paths. The trace starts at the original throw and records call sites crossed during propagation, including the call whose exception is caught. Frames show the Paper function and source file, line and column. The trace is collected by the generated code, so it remains available in optimized native builds without a native debugger.

`formatStackTrace()` returns an owned string. Pass `--no-stack-trace` to `paper build` or `paper run` to disable frame collection. The method then returns an empty string while exception matching, ownership and cleanup retain their ordinary behavior. See the [complete exception example](../examples/exceptions.paper).

## 6. Effects and asynchronous execution

### 6.1 Effects as inferred contracts

Effects express observable actions in addition to the value type. A function's effects are inferred from its body, calls, declared foreign behavior, captures and the selected memory-manager contract. The analysis computes a conservative fixed point over recursive call-graph components. Exported functions and dynamic calls carry checked summaries. Unknown foreign code is never assumed pure. Explicit annotations restrict a function, and violations are compile errors. The exact syntax for an effect set remains open; `pure` and `local` below are illustrative.

| Effect | Meaning |
|---|---|
| `pure` | No externally observable effects beyond its result; local temporaries may be permitted if unobservable |
| `memory.read(D)` | Reads managed state of domain D |
| `memory.write(D)` | Mutates managed state of domain D |
| `memory.allocate(D)` | Allocates managed data in D |
| `io` | External resource interactions, including network, OS, file or environment |
| `local` | Requires a particular execution context/device |
| `async` | May suspend and resume |
| `unsafe` | Performs operations outside safe semantics |
| `fail` (proposed) | May report a specified recoverable failure |

```typescript
pure function square(x: f32): f32 { return x * x; }
local function sensorValue(): f32 { return device.sensor.read(); }
function load(path: string): auto { return File.read(path); } // inferred I/O
```

Effects are not authorization tokens. An effect-free function with capture data that cannot leave a domain is not automatically transferable. A pure function must not be assumed deterministic across floating-point implementations unless numerical semantics and inputs guarantee it; the scheduler may not duplicate or reorder computations in ways that change observables. Access effects and error effects are relevant for specialization, reordering and remote library dispatch. An async/remote manager cannot silently strengthen a synchronously checked interface: either the type contract allows suspension, a blocking adapter is explicitly chosen, or compilation fails.

### 6.2 `async` and `await`

An async function lowers to a state machine with owned frame fields for values that survive suspension. The type checker rejects captures and live accesses that cannot safely cross suspension or change of thread; scoped local tasks may permit additional accesses when exclusivity is proven. Awaiting a value does not imply moving to a different operating-system thread. Futures/tasks own unfinished work and their cancellation policy must be defined, including dropping active frames exactly once. Structured concurrency is preferred: task scopes join or cancel children before captured state can disappear. An explicitly detached task must own its transferable inputs and cannot borrow enclosing locals.

Scheduling, timers, event loops and I/O executors are replaceable runtime/library services. The language only requires the async semantic contract used by that program; a target without an executor cannot link code requiring it rather than quietly reinterpret semantics.

Implemented since v0.6.0. Inside an async function, the unsafe intrinsic `externalTask(operation: usize): Promise<usize>` adopts a fresh native operation described by the [external operation ABI](../runtime/external.h). The returned promise is linear. The native package defines the result's meaning and cleanup. The executor drives one shared event source for pending external operations, limits its wait to the nearest Paper timer, and wakes it on worker completion. The native driver and its state must outlive the operations that use them.

#### Checked exceptions in async tasks

An async function can declare checked errors with `throws`. This applies to named functions, anonymous functions and parenthesized arrows. Its call returns an owned task immediately. `Promise<T, E1, E2>` records its success type and the set of checked exception types. `Promise<T>` has no checked errors. An async callable type uses the same notation on its right side, for example `async () => Promise<i32, ConfigError>`. An async function may also declare its result as `Promise<T, E1, E2>` in place of `T throws E1, E2`.

```typescript
class ConfigError extends Exception {}

async function load(): i32 throws ConfigError {
    await yieldNow();
    throw new ConfigError("config is missing");
}

async function main(): void {
    const task = load();
    try {
        const value = await task;
        print(value);
    } catch (error: ConfigError) {
        print(error.message);
    }
}
```

If an exception escapes the async body, the task owns it until consumption. `await` takes the value or raises the stored exception at its own source location. At that site every checked type must be handled or declared, even when the value is discarded. A synchronous exception raised while evaluating an argument to the async call is checked at the argument expression. A propagating task preserves the concrete exception and adds the `await` location to the existing trace. `--no-stack-trace` applies to async frames as well.

A standalone expression that yields a `Promise` is a compile-time error. Bind the promise, await it, or cancel it with `cancel(task)`. Use `detach task;` or `detach save();` to transfer a `Promise<T>` with no checked exceptions to the executor. To run a throwing operation in the background, catch its exceptions inside an async wrapper and detach the wrapper's task. `detach` consumes the owner without suspending the caller. The executor continues running detached tasks after `main` returns and discards their results. On executor failure, such as a deadlock, it cancels pending detached tasks and releases their state.

Every owned promise must be consumed on each path out of its scope. The compiler rejects implicit cancellation at scope exit, including on an exception path, and rejects overwriting a binding that may still own a task. Consuming a task with `await`, `detach` or `cancel` empties its binding. Passing it to an owning parameter or returning it transfers the obligation to the new owner.

```typescript
function forward(task: move Promise<void, ConfigError>): Promise<void, ConfigError> {
    return move task;
}

function stop(task: move Promise<void, ConfigError>): void {
    cancel(task);
}
```

Both `task: move Promise<T>` and `move task: Promise<T>` declare an owning parameter. A synchronous function can forward a promise as its return value. An async function uses `return await task;` to propagate its result, handling or declaring any checked exception. If a later argument can throw, evaluate it before moving a promise into the call.

A dynamic array of tasks, written `Promise<T>[]` or `Promise<T, E1, E2>[]`, owns every task added to it. An array literal transfers ownership of each element and infers the common result type and the union of checked exceptions. An empty literal requires a type annotation. A named task array supports `.length` and the length-changing methods in §3.4. Each added task must have the declared result type and its checked exceptions must be covered by the element's declared exceptions. A removed task has the array's element type and transfers its ownership obligation to the caller. Task arrays cannot be copied or indexed. On each exit path the array must be passed to `Promise.all`, cancelled as a whole with `cancel(tasks)`, or transferred to another owner.

```ts
const first = loadFirst();
const second = loadSecond();
const results = await Promise.all([move first, move second]);
```

`Promise.all` runs in an async body and takes ownership of the entire array. When passing a named array, write `Promise.all(move tasks)`. The group is itself an owned promise. Its result is a dynamic array of values in input order. A group of `Promise<void>` tasks yields `void`, and an empty group succeeds immediately. Its checked exceptions are those of the element type and are checked at `await`. The executor observes any ready failure without waiting for earlier input tasks. If multiple failures are ready when it polls the group, it picks the first in input order. It cancels remaining tasks, drops any collected results, and forwards the selected exception with its original type and payload. Cancelling the group also releases its children and their results.

`Promise.timeout(move task, milliseconds)` runs in an async body and takes ownership of one task. Its result type is the child's result type and its checked exception set includes the child's exceptions and `TimeoutError` from `std:time`. The deadline uses a monotonic timer and a `u64` duration in milliseconds. If both tasks are ready when polled, the wrapper delivers the child result or error. If the timer wins, it cancels the child and raises `TimeoutError` at `await`. Cancelling the wrapper cancels both tasks. Native worker cancellation can wait for submitted I/O to finish.

Cancelling a pending task cancels its work. Cancelling a finished task destroys its unconsumed result or exception without raising it in the caller. Executor-driven cancellation, such as cancelling a parent task, still releases its pending children. An async `main` must catch every checked exception that reaches it. The restrictions on suspension across active memory selections, locks and live borrows apply inside both `try` and `catch`.

The [named async example](../examples/async-exceptions.paper) shows error propagation and stack traces. The [async callback example](../examples/async-exception-callback.paper) shows explicit cancellation, an error handled at `await` and a detached task.

### 6.3 Filesystem I/O

The `std:fs` module provides Node-style synchronous path operations and an asynchronous namespace imported through `fs.promises` or `std:fs/promises`. Operations have the `io` effect. The asynchronous forms also have the `async` effect and produce linear promises. An operation snapshots its path, options and input bytes before submission. OS workers operate on private native buffers. The Paper executor materializes the result in its default domain after completion, while synchronous calls use the selected domain.

Paths are UTF-8 strings relative to the process working directory or absolute paths. The implementation uses wide path APIs on Windows. A path containing a NUL byte is invalid. File data can contain any byte. Reading with UTF-8 encoding replaces malformed sequences with U+FFFD. Filesystem failures raise a checked `FsError` with `code`, `operation`, `path` and an inherited `message`. Synchronous operations raise at the call site and asynchronous operations produce `Promise<T, FsError>`; `await` raises the stored error. The existence predicate returns false on failure.

`std:file` exports `File`, which opens regular files for reading or truncating writes. An open file has a byte offset that `seek(u64)` sets absolutely. Writes use the OS descriptor directly. `flush()` checks the open file, and `sync()` requests durability from the OS. Open, seek, flush and sync failures have the same `FsError` contract. Copies share the underlying resource, offset and close state.

The scheduler may wait for worker progress after all runnable tasks have blocked. Cancelling an asynchronous filesystem task waits for the submitted operation to finish and releases its native buffers. Operations that modify the filesystem may take effect even if their result is cancelled. Recursive removal handles symbolic links as directory entries without traversing their targets. Operation names, available options and an executable example are listed in the [filesystem documentation](../README.md#filesystem).

### 6.4 Path manipulation

`std:path` provides Node-style `join`, `resolve`, `normalize`, `relative`, `basename`, `dirname` and `extname`. Its default namespace uses the target operating system's path syntax. Explicit POSIX and Win32 namespaces select a syntax independently of the target. Win32 syntax recognizes drive roots, drive-relative paths, both path separators, and UNC roots. `basename` accepts an optional literal suffix to remove from the final component.

Path operations work on strings without accessing the referenced filesystem entries. `resolve` and `relative` may read the process working directory and therefore infer `io`. Returned strings are owned by the active memory domain. Input bytes carried into the result are subject to the string export policy.

### 6.5 Process state and shell execution

`std:process` exports the `process` namespace and its individual members. `std` also exports the namespace. `argv: string[]` is a snapshot of the native argument vector with the executable invocation at index zero. `platform: string` identifies the compilation target as `"linux"` or `"win32"`.

`cwd(): string` and `chdir(directory: string): void` access the process-wide working directory. `env` accesses the process-wide environment. It supports reads and plain assignments with dot or string index syntax, and methods `get(key): string`, `set(key, value): void`, `has(key): bool` and `unset(key): void`. A missing key reads as an empty string. `has` distinguishes an unset key from an empty value. Environment keys must be nonempty and cannot contain `=` or NUL. Values, paths and commands passed to the OS cannot contain NUL. Native operation errors for the working directory and environment produce source-located runtime errors.

`system(command: string): i32` waits for the system shell with the process environment, working directory and standard streams. Linux returns the C `system` result, including the encoded wait status. Windows runs the command through the Windows command interpreter and returns its exit code. `exit(code?: i32)` terminates control flow, flushes native I/O and ends the process with code zero by default. It bypasses Paper cleanup and task cancellation.

Strings and argument snapshots use the active memory domain. Argument and environment reads, working directory operations, shell execution and exit infer `io`. Working directory and environment mutations, shell execution and exit also infer `local` and are rejected in OS thread entry points. `platform` requires no I/O.

### 6.6 Child processes

`std:child_process` exports `child_process`, `ChildProcessResult`, `ChildProcess`, and the functions `spawn`, `exec`, `spawnSync`, `execSync`, `spawnStream` and `wait`. The `std` module also exports the namespace and both types. `spawn` and `spawnSync` launch a native executable with an optional `string[]` argument vector. `exec` and `execSync` run one command string using `/bin/sh` on Linux and the command interpreter on Windows. The child inherits the working directory and environment at launch. These four capture methods give the child end-of-file on stdin.

All four methods capture stdout and stderr separately and drain both streams before completing the operation. `ChildProcessResult` contains read-only `stdout`, `stderr` and `error` strings, plus `status: i32` and `signal: i32`. The stream strings preserve the bytes emitted by the child. Normal completion produces the exit code in `status` and zero in `signal`. On Linux, termination by signal produces `status == -1` and a nonzero `signal`. Launch, capture and wait failures produce `status == -1` and a diagnostic in `error`. NUL bytes in command or argument strings produce a launch error.

The synchronous methods block the caller and allocate the result in the active memory domain. The asynchronous methods require an async function and return `Promise<ChildProcessResult>`. They copy their inputs into native buffers at submission, use an OS worker, and materialize the result in the default domain on the executor. Cancelling a task waits for the worker and discards the result. All methods infer `io` and the asynchronous methods also infer `async`.

`spawnStream(executable: string, args?: string[]): ChildProcess` returns after launch, or reports a source-located runtime error if launch fails. Each read-only field contains a `Stream`: `stdin` is writable and `stdout` and `stderr` are readable. The streams retain binary bytes and use native pipe buffering. `stdin.end()` closes its write endpoint and delivers EOF after the submitted bytes. Read or pipe both outputs concurrently when the child can fill both buffers. Copying a process or any of its stream fields shares the corresponding native resource.

`child.wait()` and `wait(child)` require an async function and return `Promise<i32>`. They resolve with the exit code, the negative signal number on Linux for signal termination, or `-1` for a native wait failure. Waiting leaves the streams open. Cancelling a wait leaves the process running and allows another wait. Dropping the last process owner releases its stream owners and the native process handle. Linux reaps the child even when no Paper task waits for it. Launch and wait infer `io`, and wait also infers `async`.

### 6.7 TCP, UDP and DNS

`std:net` exposes TCP listeners and connections through separately typed `TcpListener` and `TcpSocket` owners. `std:dgram` exposes `UdpSocket` owners and `Datagram` results. Each module exports its namespace and named functions. `std` also exports the `net`, `dgram` and `dns` namespaces.

Sockets use the target operating system's IPv4 and IPv6 networking. Listen and bind accept port zero for an ephemeral port. `localPort` reads the assigned port. A socket owner is released at scope exit or consumed by `close`. Copying an owner creates another owner of the same endpoint. The final release closes the native socket.

TCP `read` returns at most the requested byte count and returns the empty string on EOF. Its accepted limit is 1 through 16,777,216 bytes. `write` sends all bytes or raises a runtime error. `shutdown` closes the write half. A UDP receive returns one datagram with read-only `data: string`, `address: string` and `port: i32` fields. The receive limit is 1 through 65,535 bytes. Over-limit packets produce a runtime error. Payload strings preserve arbitrary bytes.

`std:dns` provides `lookup(host, family?): string[]` and `reverse(address): string` using the system resolver, plus `resolveNs(host): string[]` using an NS-record query. DNS lists omit duplicate names or addresses. `lookup` accepts family 0 (either), 4 or 6. Hostnames and addresses passed to native APIs cannot contain NUL.

Network calls block the caller and infer `io`. Socket destruction also contributes `io`. Socket wrappers, packets, and DNS results allocate in the active memory domain. Native errors produce source-located diagnostics.

### 6.8 HTTP

`std:http` exports the `http` namespace, `HttpRequest`, `HttpResponse`, and the named functions `get`, `request`, `readRequest`, `respond` and `header`. The client accepts absolute `http://` and `https://` URLs and uses HTTP/1.1 with one exchange per connection. It returns the response's status, header block and byte-preserving body. HTTPS uses TLS 1.2 or newer with certificate-chain and hostname or IP address verification. The native runtime links OpenSSL statically and reads trusted CA certificates from the platform trust sources or the PEM bundle specified by `SSL_CERT_FILE`. A server uses an accepted `TcpSocket` to read a request and write a response on the same connection. It receives the original method and request target. Writing a response closes the write half of the socket.

Incoming framing supports one valid `Content-Length` header or a `Transfer-Encoding: chunked` header. Ambiguous framing is an error. When neither is present, a response body can run until EOF and a request has an empty body. The client skips informational responses and treats HEAD responses and bodyless status codes as having an empty body. The decoder consumes chunk trailers separately from the exposed header block. Header lines, header blocks and buffered bodies have limits of 8 KiB, 64 KiB and 16 MiB respectively.

Custom outgoing headers use an array of header lines. The runtime supplies connection and framing headers, including the request host. Header lookup is case-insensitive and returns the first matching value or an empty string. HTTP records are read-only and allocate in the active domain. Protocol errors populate the record's `error` field, and a client error sets `status` to zero. Network operations block and infer `io`. Header lookup reads and allocates strings without using network I/O.

The streaming variants export `HttpStreamRequest` and `HttpStreamResponse`. Their read-only fields mirror the buffered records with a readable `Stream` in `body`. `getStream(url, headers?)` returns a response after reading its headers. `openRequest(method, url, headers?)` sends request headers and returns a writable body stream. After ending the upload stream via `end()` or completing a pipe into it, `readResponse(upload)` reads the response headers once and returns a streaming response. `readRequestStream(socket)` returns a request after reading its headers. `respondStream(socket, status, headers?)` sends response headers and returns a writable body stream. Use the buffered `respond` with an empty body for HEAD and for statuses that forbid bodies.

Streaming input handles Content-Length, chunked framing, and response bodies delimited by EOF. Streaming output uses chunked framing and emits the final chunk on `end()`. On the server it then shuts down the socket's write half. The streaming parser uses bounded buffers and retains the line, header and trailer limits. The buffered body size and aggregate chunk-metadata limits do not apply to streamed bodies. Header parsing errors appear in the record's `error` field. Body framing errors discovered during a read or pipe produce a source-located runtime diagnostic. Closing or dropping an output stream releases its socket reference. Call `end()` or complete a pipe for a normally terminated message. Synchronous streaming operations infer `io`; the asynchronous pipe also infers `async`.

`getAsync` and `requestAsync` return `Promise<HttpResponse>`. `getStreamAsync` returns `Promise<HttpStreamResponse>` after reading the response headers. These client methods require an async function, infer `io` and `async`, and export submitted arguments to native worker storage before starting the task. The result is materialized in the default domain after the worker finishes. Cancelling waits for the native operation and discards the result, including any open response stream.

### 6.9 Byte buffers

`std:bytes` exports the `bytes` namespace, the `ByteBuffer` alias for `u8[]`, and the named buffer functions. `std` also exports the namespace and alias. The alias retains the ordinary dynamic array representation, ownership and memory-domain behavior.

`alloc(size: usize): ByteBuffer` returns a zero-filled buffer. `slice(buffer, start, end)` copies the half-open byte range. `fromString` and `toString` copy bytes between strings and buffers without interpreting UTF-8. Copies allocate in the active memory domain and enforce export permissions.

Numeric functions are named `read<T>` and `write<T>` for the one-byte types `U8` and `I8`. Wider types append `LE` or `BE` for little-endian or big-endian byte order. Supported wider types are `U16`, `I16`, `U32`, `I32`, `U64`, `I64`, `F32` and `F64`. Signed integers use two's complement and floating-point values use IEEE binary32 or binary64. Offsets are measured in bytes and may be unaligned. Read operations borrow the buffer and return the corresponding scalar type. Write operations take the buffer, offset and scalar value in that order, require exclusive access, and return `void`. The entire access range is checked before any write. Range errors produce source-located runtime diagnostics.

### 6.10 Streams and pipes

`std:io` exports `io`, `Stream` and its named functions. `std` also exports the namespace and stream type. `memory(initial?)` constructs a FIFO byte stream from an optional `ByteBuffer`. `openRead` and `openWrite` open binary file streams. `socket(move tcpSocket)` adapts an owned TCP socket to a stream. Stream copies share the endpoint and its close state. Closing a stream releases its native resource, and dropping its last owner closes it implicitly. A stream operation cannot use an endpoint held by an in-flight pipe.

`read(maxBytes?)` returns up to the requested number of bytes, or an empty buffer at EOF. For a memory stream, EOF represents exhaustion of its current queue. `write(buffer)` finishes the whole write before returning. Writes and memory initialization copy from the buffer into native storage and check export into the default domain. Read results use the caller's active memory domain. `end()` finishes writes, preserving the read half of TCP and memory streams. Chunk sizes must be between 1 and 16,777,216 bytes.

In async code, `await stream.readAsync(maxBytes?)` reads one chunk on a native I/O worker. An empty chunk from a readable stream marks EOF. `await io.openReadAsync(path)` opens a regular file for reading and raises `FsError` if opening fails. Cancellation waits for a submitted worker operation to finish and discards its result.

`pipe(source, sink, chunkSize?)` returns `Promise<u64>` and requires an async function. `pipeSync` returns `u64` after blocking on the transfer. Each pipe repeatedly reads at most the chunk size, completes the entire write and then reads again. It ends the sink at EOF and returns the number of bytes transferred. A single reusable buffer is used for the transfer. The asynchronous form holds both endpoints until completion, and cancellation waits for any in-progress chunk before releasing them. When cancellation stops the transfer before EOF, it can leave a partially transferred stream and the sink stays writable. Streams expose the same operations through instances, including `source.pipe(sink)`. Native stream operations infer `io`, and asynchronous pipes also infer `async`.

### 6.11 Time and delays

`std:time` and `std` export `Time`, `Instant` and `Duration`. `Time.now()` samples a monotonic clock. `Time.elapsed(start)` measures from an earlier instant to now, and `Time.between(start, end)` subtracts two instants without sampling the clock. Duration constructors take a `u64` count in nanoseconds, milliseconds or seconds.

Implemented since v0.4.0. `Time.sleepSync(duration: Duration): void` blocks the calling thread. Use `Duration.fromMilliseconds(ms)` or `Duration.fromNanoseconds(ns)` for the requested unit. In an async function, `await Time.sleep(ms)` takes milliseconds as a `u64` and consumes a cancellable `Promise<void>`. Other runnable tasks can progress during the wait. Zero is valid for both waits. Timer resolution and scheduling can delay resumption.

### 6.12 Standard output buffering

`std:console` and `std` export `console`. The synchronous `console.flushStdout()` and `console.flushStderr()` flush the C runtime buffer for the corresponding standard stream, and `console.flush()` flushes both. All three take no arguments, return `void`, and infer the `io` effect. A failed flush reports a source-located runtime error. Flushing does not close either stream or ensure durable writes to a redirected file.

## 7. Programmable memory domains

### 7.1 Domain identity and boundaries

A memory domain is a logical allocation and access scope managed by a particular manager instance. Domain identity is distinct from manager type: two `HeapMemory` instances are different domains unless explicitly constructed as views of the same domain. The type checker tracks the lifetime and identity of domains, and the runtime enforces instance identity where it cannot be proved statically. Internal objects carry domain affiliation in type/IR metadata or a validated runtime handle as required by the representation.

```typescript
const scratch = new ArenaMemory(false);
memory (scratch) {
    const label = "temporary";
    print(label.length);
}
```

A `memory (manager) { ... }` scope sets the ambient domain for new managed allocations. Allocation context propagates through constructors, collections, nested calls and generic code unless a function explicitly selects a different authorized domain. Stack/register scalars and inline value fields do not automatically become separately allocated objects; the language must distinguish the domain of managed backing storage from temporary computation. A strict isolation/encryption manager might require an additional policy for spills, stack temporaries, register contents and scratch buffers; encrypted storage alone does not provide complete plaintext isolation.

Memory scopes and manager lifetimes are not the same: exiting an allocation-selection scope restores the previous allocation context, while the domain remains alive as long as its valid owning handle and required roots exist. Locals are destroyed according to ownership. Persistent roots owned by a manager may survive the block and can be reopened through a manager API; they do not become free-floating outside owners. Destroying a domain must not invalidate live borrowed access without a checked transition.

### 7.2 No owned escape across domains

Objects remain owned within the domain to which they belong. There must not be a persistent external owner or ordinary field alias into another independent domain. A scoped use from outside may be possible through a manager-authorized borrow/access mechanism with sufficient lifetime and policy checks; it is not external ownership. The initial checker should err on the conservative side and reject arbitrary cross-domain access or storing addresses from different domains.

```typescript
let outside: User;
const arena = new ArenaMemory();

memory (arena) {
    const user = new User("Andrew");
    outside = user;       // ERROR: borrowed alias escapes allocation domain
    outside = move user;  // ERROR: owning move crosses domain boundary
    outside = copy user;  // copies into the destination domain, if policy permits
}
```

The destination domain of a copy must be determined unambiguously from the owning place or an explicit manager context, not inadvertently from the source allocation scope. If it cannot be inferred, a checked library operation such as `destination.copyFrom(source, value)` is more appropriate. A copy must maintain the internal topology of supported owned graphs without preserving unapproved cross-domain links. Local resource, non-exportable, non-copyable and incompatible-layout objects reject copying. Failure must not partially publish the destination or corrupt the source. A manager may permit narrower export transformations, e.g. export a signature but never a private key, through its API.

The optional final `false` on current managers disables checked cross-domain copies. It is an ownership and copying policy. Code with access to the data can read scalar values or string bytes, construct new data from those reads, and send them to I/O. Confidentiality requires a separate policy that controls access and output.

Moving the owner of an entire domain is different from moving one of its objects outside the domain. A transferable domain may be moved as a unit after active accesses and affine handles have been settled; the objects remain affiliated with the same logical domain. A runtime may change its physical location without changing domain identity, provided the manager supports relocation and the operation is synchronized. A domain manager that does not support transfer, relocation or persistence is still valid.

### 7.3 Logical object identity

Safe Paper does not surface raw addresses as references. An identity-bearing object may have an opaque logical identity understood by its manager. Managers choose direct address representation, relative offsets, index/generation handles, persistent IDs or remote identifiers. A safe program cannot construct or arithmetically modify these internal identities. A relocatable manager can maintain a table like the following (illustrative, not a normative wire format):

```text
Domain identity: D7
Opaque object:   slot 42 / generation 9
Entry:           state=live, type=User, location=RAM/page12/offset128
                 size=48, alignment=8, access_state=exclusive
After eviction:  location=SSD/block31/offset128; logical identity unchanged
```

Bounds, generation, type, domain identity, initialization and access rights must be validated wherever not proven statically. Stale handles are rejected, not rebound to a different object after slot reuse. Generation wrap and handle reuse must have a defined safety strategy. Relative offsets do not eliminate the need for bounds and provenance checks. Internal identities are not general business identifiers; external references such as database primary keys use application-defined stable IDs resolved through manager APIs.

### 7.4 Placement and access leases

Relocation must not invalidate an active native access. A manager can provide a scoped access lease/pin, scoped mapping, or bounded read/write operations. During a mapped lease the manager guarantees that the relevant storage stays valid and that no conflicting access, eviction or reclamation occurs. On release the manager may write back modified data or move it. Native access addresses must never leak to safe source or outlive the lease. A lease spanning an `await`, reentrant callback, external call or relocation barrier is prohibited unless a precise contract makes it safe; first implementation SHOULD prohibit it.

Managers with stable direct addresses may optimize these operations to ordinary machine loads/stores when the compiler proves the conditions. Managers without direct mappings use read/write primitives or batches. A manager can allocate in RAM, on disk, in device memory or on a remote node, but physical placement has different cost and failure modes. Async access and blocking behavior must be declared in its effect contract. Lexical code should acquire contiguous spans for arrays and tensors instead of performing one RPC for each element. The compiler must not reorder or coalesce writes that are observable or cross transactional boundaries.

### 7.5 Candidate library implementations

| Manager | Placement/representation | Optional capabilities |
|---|---|---|
| `HeapMemory` | Native dynamic allocations | Direct stable access, local ownership |
| `ArenaMemory` | Contiguous or segmented arena | Bulk release; deterministic drops where required |
| `PortableMemory` | Relative offsets or logical handles | Relocation, explicit portable snapshots |
| `EncryptedMemory` | Encrypted blocks, controlled plaintext windows | No-export policies, zeroization, authenticated backing |
| `PersistentMemory` | Durable records, pages or mapped file | Commit/rollback, crash recovery, schema upgrades |
| `SnapshotMemory` | Versioned state / copy-on-write pages | Consistent snapshots, rollback |
| `TieredMemory` | RAM plus additional tiers | Admission, eviction, prefetch, capacity quotas |
| `RemoteMemory` | Opaque remote object IDs | Async access, remotely managed lifetimes |
| `ClusterMemory` | Distribution across authorized nodes | Placement, migration, optional replication |

These are example implementations, not mandatory classes in the core standard library. Composition is optional: `EncryptedMemory(new PersistentMemory(...))` is valid only if both implementations declare and uphold the required contract. Some managers cannot be nested, some cannot offer synchronous access, and some cannot be transferred. Every operation must respect all active domain policies; wrapping a non-exportable manager must not make its contents exportable by accident.

### 7.6 Worked tiered-memory example

The current `TieredMemory` pages collection and string byte buffers. Managed object storage, sequence headers and buffer handles remain resident and count against the budget. A workload with many small strings or objects can exhaust the resident budget even when its byte buffers can spill.

A manager can enforce a RAM budget, evict unpinned data to a disk-backed store and fault it back into memory when accessed. It can use whole-page or whole-object storage with batching for larger contiguous spans. Candidate eviction algorithms include LRU, frequency/size-aware cost and application hints. Before evicting, the implementation must serialize a consistent state or write dirty pages and handle I/O errors; no access may use the evicted address. It should report physical usage, logical bytes, dirty bytes, hits, misses, bytes transferred and latency. Under pressure it may refuse allocations rather than silently violate a capacity or security limit. The same manager code can treat remote placement as another tier if its valid operation contract supports it; it cannot conceal network failures behind a guarantee of ordinary RAM behavior.

## 8. Memory-manager contract

### 8.1 Compile-time description and runtime implementation

Each manager has a compile-time contract (representation, capabilities, operations, effects, locality, ownership and export policy) plus a runtime realization that manages actual storage and dynamically checks unresolved properties. Static manager selection permits specialization and potentially inlining; dynamic selection requires a common ABI or vtable/dispatch representation with capability checks. A compatible runtime implementation may choose placement at runtime without recompilation as long as it does not change the declared representation or effects. Runtime configuration cannot silently replace a direct synchronous contract with an async, fallible or incompatible one. Dynamic capabilities must be negotiated/validated before operations whose semantics depend on them.

Potential declarative metadata (illustrative JSON):

```json
{
  "name": "portable-memory",
  "managerAbiVersion": 1,
  "representation": "opaque-handle",
  "access": "synchronous",
  "capabilities": {
    "stableMapping": false,
    "scopedMapping": true,
    "relocation": true,
    "snapshot": true,
    "domainTransfer": true,
    "composable": false,
    "threadSafe": false
  },
  "effects": {
    "alloc": ["memory.allocate", "fail"],
    "map": ["memory.read", "fail"],
    "write": ["memory.write", "fail"]
  }
}
```

The compiler must not execute arbitrary untrusted user-supplied code during compilation merely to obtain a layout. Initial contracts should be declarative and checked. A capability declaration states a required behavior, not a cryptographic proof. Trusted primitives or unsafe manager modules are audited and verified through conformance tests. A manager is not necessarily a conventional malloc/free allocator; it may be an object store or virtual address space. The contract still preserves Paper's lifetime invariants.

### 8.2 Proposed logical API

The API below is a design sketch, not the final ABI. Typed `Allocation<T>` and `Field<T,V>` descriptors are compiler-issued or validated opaque values. Field descriptors carry layout/type provenance; managers must not accept arbitrary byte offsets as typed safe field accesses. Native implementations may use byte ranges only through checked intrinsics or `unsafe`.

```typescript
interface MemoryManager {
    allocate<T>(layout: TypeLayout<T>): Result<Allocation<T>, MemoryError>;
    release<T>(move allocation: Allocation<T>): void;
    read<T,V>(object: AllocationView<T>, field: Field<T,V>): Result<V, MemoryError>;
    write<T,V>(object: ExclusiveView<T>, field: Field<T,V>, move value: V): Result<void, MemoryError>;
}
```

Ownership-bearing field reads cannot produce a second owner; the final API distinguishes scoped access, trivial copy, explicit deep copy and removal/move. Likewise replacing a field atomically transfers the new owner and destroys or returns the old one exactly once; on failure the API must define ownership of the supplied value. The generic read/write sketch above stands for those separate checked operations; it is not a license to copy arbitrary `V`. Compiler-issued access views are internal protocol values, not public unsafe reference syntax. A safe manager implementation can delegate to bounded storage primitives, while raw address operations require a trusted native implementation.

Optional interfaces include `ScopedMapping`, `RelocatableMemory`, `SnapshotMemory`, `TransferableDomain`, `ExportableMemory`, `AsyncMemory` and `ThreadSafeMemory`. No manager must implement all of them. Separate async signatures express suspension and explicit failure. Runtime policy can reject operations even when a manager type supports them (e.g. a configured no-export domain). On release, a manager must reject double release, cannot leave a live allocation mapping dangling, and must preserve destruction order. Deallocation generally must be reliable at the logical level; delayed storage reclamation and durable-write failures need explicit policy rather than making an already dropped owner reappear.

### 8.3 Required access modes

- **Read:** validate an initialized place, permit concurrent read access only if contract allows it, produce a scoped view or trivial value.
- **Exclusive mutation:** prevent conflicting readers/writers and any incompatible relocation; preserve type/layout and ownership of fields.
- **Move out:** invalidate the source place and transfer the owner when both domain and type permit it; partial moves require drop flags.
- **Independent copy:** allocate in destination, duplicate allowed state without illicit aliasing, roll back on failure.
- **Release:** consume an owner once and reclaim or retire backing storage according to manager policy.
- **Bulk access:** efficiently expose a bounded span/batch under a valid lease or a block I/O API; it must not return an unchecked raw pointer to safe Paper code.

Synchronization and relocation rules must cover concurrent calls, reentrancy, panics, cancellation and nested scopes. An instance that is not thread safe may only be accessed by its owning execution context or after safe transfer. Adding a thread-safe wrapper is conditional on the inner manager's allowed usage. A manager's physical placement decisions cannot circumvent lexical borrowing or the domain's export restrictions.

### 8.4 Compile-time and runtime decision matrix

| Known at compilation | Runtime choice | Expected lowering |
|---|---|---|
| Stable direct `HeapMemory` contract | Actual allocator addresses | Native layout + direct memory operations after proof/checks |
| Opaque relocatable manager type | RAM or disk location | Handle lookup and scoped map / bulk operations |
| Generic manager parameter | Concrete implementation linked | Monomorphized version or checked generic ABI |
| Dynamic interchangeable manager | Instance selection or placement | Capability-compatible dispatch table |
| Async remote manager | Network routing and availability | Async calls, explicit status, transferable batches |

Two manager-specific instantiations of a function may have different layout and ABI. Cross-manager linkage uses a common representation or explicit conversion, never reinterpretation. Version target layout, descriptor schema and manager ABI. Specialization must preserve the same observable semantics and failure modes as the generic contract; no optimizer can eliminate required policy checks just because storage is local.

## 9. Persistence, snapshots and migration

### 9.1 State versus environment binding

Native descriptors, sockets, thread handles, process-local locks, external pointers, GPU contexts and similar resources are not ordinary portable data. Paper introduces location-bound type declarations and transient fields:

```typescript
local type FileDescriptor;
local type SocketDescriptor;
local type ThreadHandle;

class PortableFile {
    path: string;
    offset: u64;
    mode: FileMode;
    transient fd: FileDescriptor?;

    async suspend(): void {
        if (this.fd != null) {
            await this.fd.flush();
            this.offset = this.fd.position();
            this.fd.close();
            this.fd = null;
        }
    }

    async resume(): void {
        this.fd = await File.openExisting(this.path, this.mode);
        this.fd.seek(this.offset);
    }
}
```

`local` propagates through containing types and generics unless excluded by a valid transient contract. Such values cannot be sent or stored in portable state directly. A transient field belongs to runtime/environment binding, never to the portable snapshot or transfer format. It must start in a defined empty/uninitialized state after restore, and code must not access it before lifecycle readiness. A manager can implement transient storage separately from its portable backing. The file wrapper is illustrative: a production implementation verifies file identity/version, prevents destructive reopen, handles missing files and permissions, and defines concurrent modification semantics. A TCP socket ordinarily cannot be resumed on another machine merely by restoring a descriptor; a protocol-aware client may reconnect and reconcile its session.

### 9.2 Optional lifecycle hooks

| Hook | Meaning |
|---|---|
| `constructor()` | Create fresh application state |
| `beforeSnapshot()` | Prepare a coherent representation; does not necessarily release resources |
| `suspend()` | Quiesce an object, detach environment-bound resources and persist recovery metadata |
| `resume()` | Reacquire declared external resources and establish a new binding |
| `afterRestore()` | Perform validation or post-restore actions after relevant graph/resources are ready |
| `drop()` | Final destruction of an owned live object |

A possible protocol also supports a snapshot-specific completion hook and explicit state codecs/restore adapters when a type cannot use default field serialization. Hooks declare effects, error behavior, dependencies and retry/cleanup policy. The compiler can identify statically known dependencies; runtime object graphs require runtime traversal or registered dependency metadata. Restore uses at least two phases: create identities/initialize portable fields, then reconnect bindings in a valid dependency order. Cycles require a defined multi-phase strategy or rejection. Constructors are not automatically rerun on restored objects; they may cause duplicate allocation or external effects.

### 9.3 Snapshot format and consistency

Portable snapshots include a format/version identifier, domain description, schema/type IDs and versions, object table, stable logical IDs, field encodings, roots and the required graph relationships. Native pointers, virtual addresses, padding, uninitialized bytes, transient fields and arbitrary execution stacks are not serialized as canonical state. Fixed widths and endianness must be specified. A compact same-target image may be an optional separate format only when its layout/ABI contract is compatible. Parsing untrusted snapshots requires limits, type/tag and graph validation, duplicate-ID checks, integrity verification where specified, and rejection of forged external handles. Snapshots of secret domains must honor export policy and may require encryption/authentication; do not assume storage encryption automatically protects snapshot exports.

Quiescent snapshotting is the safe initial strategy: suspend mutating tasks, end outstanding access leases, capture roots and a consistent graph, write output atomically, then resume if required. Copy-on-write or transactional snapshots may allow live mutation as a manager-specific feature with well-defined guarantees. Persistent managers need explicit durability semantics, e.g. acknowledged commits survive supported crash conditions, not just memory writes. Object destruction while a snapshot is active must preserve required historical data or be coordinated. Snapshot and migration are different: creation of a backup does not transfer ownership or require dropping live resources.

### 9.4 Migration protocol

A transferable domain has a state machine such as `active → quiescing → suspended → exporting → imported → ready/active` with failure/rollback paths. To move it to a new process or machine, the implementation coordinates active accesses, stops relevant tasks at supported boundaries, captures state, transmits validated bytes or transfers logical authority, restores the destination, and commits the transfer. There must not be two active exclusive owners after migration. Network partitions require a library-defined authority/epoch/fencing or equivalent protocol; a lost acknowledgment cannot justify the source and destination both resuming. External effects may need idempotency, compensation or a user-visible unresolved state. Migration failure must define whether local authority remains, is released, or requires recovery.

```typescript
const snapshot = await portable.snapshot();
await transport.send(move snapshot); // sends a copy/snapshot, not necessarily authority
// Library-managed migration may transfer the entire domain authority instead.
await migrationService.migrate(move domain, targetNode);
```

A snapshot stores state, not arbitrary suspended machine code, native stacks, open connections or pending RPCs. To migrate computation, a library can schedule restartable tasks or explicit serializable continuations whose code/version and state schema are available on the target. Cross-architecture execution requires target-compatible compiled code and a portable data representation. This is possible by design but not provided automatically for every function.

## 10. Concurrency and message passing

### 10.1 Tasks, threads and messages

An `async function` runs as a task on the cooperative executor. Tasks on that executor can exchange typed messages through a bounded `Channel<T>`. The channel takes ownership of a managed value sent with `move`, and the receiving task takes ownership on delivery.

```typescript
class Job {
    id: i32;
}

async function produce(outbox: Channel<Job>): void {
    const job = new Job(42);
    await outbox.send(move job);
}

async function main(): void {
    const jobs = new Channel<Job>(1);
    const producer = produce(jobs);
    const job = await jobs.receive();
    await producer;
    print(job.id);
}
```

An OS thread starts with `spawn` and a call to a `thread function`. Its entry point accepts copyable values and supported synchronized handles. `join` consumes the thread handle and returns the result. Scope exit joins any remaining handles.

```typescript
thread function twice(value: i32): i32 {
    return value * 2;
}

function main(): void {
    const worker = spawn(twice(21));
    print(join(worker));
}
```

The transfer rules below also guide proposed messaging APIs for other execution contexts. Those APIs must account for domain identity, resource locality and the lifetime of the underlying storage.

### 10.2 Transfer properties

The compiler derives properties analogous to Send and Sync from fields, captures, manager contracts and resource locality. These are trusted constraints, not empty user-implementable structural interfaces. A uniquely owned value may be transferable but not safe to access concurrently. An immutable shareable value still requires an appropriate lifetime protocol. A local native descriptor is not transferable unless a trusted explicit capability implements a valid handoff. A domain with non-thread-safe internals can be moved to another context only if its thread-affinity contract allows that transition and it is not actively used elsewhere.

### 10.3 Channels and failure

A channel declares message schema, capacity, send semantics, receiver ownership and closure behavior. Bounded queues and backpressure are preferred; an unbounded policy is explicit and may run out of memory. Once an ownership-consuming send begins, it must be clear when the transfer commits. A failed enqueue should return the undelivered owner or explicitly drop it according to a documented API; cancellation cannot leave two owners or leak the value. On successful send the endpoint owns the message until delivery or destruction. Closing an endpoint resolves pending send/receive operations and destroys or returns queued owners according to its contract. Ordering and parallel receiver semantics are specified by the channel implementation. Request/response can be library sugar using correlation IDs and typed reply channels; timeouts and cancellation are explicit.

### 10.4 Shared memory

Optional library types include `Atomic<T>`, `Mutex<T>`, `RwLock<T>`, `Rc<T>`, `Arc<T>`, `Weak<T>` and `Channel<T>`. The compiler verifies their safe interfaces and enforces that protected data access cannot escape a guard's lifetime. Atomic ordering (e.g. relaxed, acquire, release and sequentially consistent) must map correctly to LLVM and target behavior; a documented safe default is required. Higher-level locks may deadlock; memory safety does not guarantee deadlock freedom or eliminate logical race conditions. Ordinary non-atomic shared mutable access is rejected. Lock guards must not cross suspension or thread boundaries unless their contract permits it. Distributed shared state is not implicitly made atomic by a local mutex; use a library-provided distributed protocol.

## 11. Distribution and compute libraries

### 11.1 No built-in distributed runtime

The core language provides memory domains, manager contracts, typed ownership transfer, effects, portable state hooks, async and a task/message model. Cluster membership, placement, scheduling, consensus, protocol negotiation, replication, retries, remote object lifetime, GPU code deployment and failure recovery belong to external libraries. There is no required `compute` statement or core cluster manager. A future language extension is considered only when the necessary safety or expressiveness cannot be provided through the existing primitives.

```typescript
import { ClusterMemory, ClusterCompute } from "@distributed/runtime";

const memory = new ClusterMemory(config.nodes);
const cluster = new ClusterCompute(config.nodes);

memory (memory) {
    const task = new TransformTask(input);
    const result = await cluster.execute(move task);
    print(result);
}
```

This example is a possible library interface: cluster and manager ownership/export contracts must be compatible. Libraries should ship target-compatible kernels or compiled task implementations, not arbitrary native pointers. A task may need explicitly declared capture/input schemas, allowed effects, required accelerators and code IDs. A compiler-generated descriptor for a transferable closure or function can enable this without prescribing a scheduler. `pure` alone does not imply remote portability, replay safety, ability to access a domain or deterministic results across targets.

### 11.2 Data and compute placement

A library may choose to move data to computation, move computation to data, or implement a hybrid policy based on data sizes, compute cost, available RAM/VRAM, communication cost and topology. For managed arrays, batched spans or tensor kernels are essential to avoid a remote lookup per scalar access. Remote functions need authorized data, compatible versions and explicit error/retry semantics. A library may transparently page between RAM and disk within a declared blocking contract; async network access needs corresponding async effects and cannot silently turn every local read into a suspension. The type system must prevent migrating a `local` resource or consuming a value with a live incompatible access.

### 11.3 Inference and numerical workloads

The motivating workload is neural-network inference on heterogeneous nodes. A library can place weights and KV cache in RAM, VRAM, disk or multiple machines. It may group layers, ship activations between nodes, prefetch weights, and schedule matrix multiplication near resident tensors. A neutral source program can retain the same algorithm while configuration changes placement:

```yaml
# Hypothetical external runtime configuration; not Paper language syntax.
memory:
  policy: hierarchical
  tiers:
    - type: vram
    - type: ram
      limit: 32GB
    - type: ssd
      limit: 500GB
    - type: cluster
compute:
  policy: prefer_data_locality
  devices: [node-1/gpu-0, node-2/gpu-0, node-3/gpu-0]
```

Pipeline parallelism splits layers; tensor parallelism splits operations and needs communication primitives; data parallelism distributes independent inputs and may replicate weights. None is automatically derivable from arbitrary scalar code. High-performance inference requires efficient tensor layouts, specialized kernels, prefetching, batching, synchronization, accelerator code generation or external libraries. Paper's role is to make the necessary storage and execution abstractions expressible safely and independently of the algorithm. The example is not a claim that inference on a cluster always outperforms a single machine, or that SSD bandwidth can substitute for VRAM without latency cost.

### 11.4 Failure model

Distributed memory is not reliable local memory. Libraries must define partial failure, network partitions, loss of a node, remote object expiry, timeout, retries, consistency and authority revocation. A failed write may have an uncertain outcome. Retrying external side effects is not safe unless operation is idempotent or coordinated. Exactly-once execution is not an implicit language guarantee. A snapshot of state is not a complete recovery guarantee when external dependencies are missing. Configuration must enforce export restrictions and data residency when required; an execution scheduler cannot move secrets merely for convenience. Resource quotas, authentication and encrypted transport are library/runtime responsibilities, while Paper ownership/effects constrain legal code-level access.

## 12. Unsafe operations and security

Raw machine pointers (normally virtual addresses on hosted targets), pointer arithmetic, unchecked memory interpretation, arbitrary MMIO, foreign ABI calls and trusted manager internals are available only in explicitly marked `unsafe` code or compiler-provided trusted intrinsics. No source-level pointer or reference operator is needed in ordinary safe Paper. Passing through `unsafe` does not suspend unrelated type or ownership checks; unsafe operations have specific preconditions the author must uphold. Safe wrappers validate bounds, alignment, lifetimes, initialized bytes, transferability and any foreign behavior. A safe public wrapper must not leak raw pointer authority even if it internally uses it.

```typescript
unsafe {
    const ptr = Pointer.fromAddress<u32>(address);
    ptr.write(0xFF);
}
```

On an MMIO/embedded target, physical address access is available only through target-specific primitives and appropriate hardware rules; host virtual addresses are not interchangeable with physical locations. Foreign C ABI calls require explicit ownership conventions for borrowed/owned inputs, callbacks and return values, allocator pairing, nullability and thread guarantees. Untrusted plugins are not automatically sandboxed. Compiler/runtime verification and external process isolation are separate mechanisms.

Implemented since v0.6.0. The native driver dynamically loads foreign libraries by default. For `paper build` and `paper run`, `--static-ffi <library> <archive>` links bindings with the matching `extern ... from "library"` directly to symbols from the archive. Other bindings keep their default loading behavior. Use `--link-archive` and `--link-lib` for additional linker inputs. Static linking preserves the same unsafe-call requirements.

An encrypted memory manager can encrypt at rest and restrict plaintext windows; an active calculation normally needs plaintext or specialized hardware/cryptographic computation. Claims about secrecy must consider CPU registers, stack spills, cached pages, debugger/crash dumps, swapping, copies, side channels, keys, authenticated encryption and nonce correctness. Zero-on-release requires a suitable non-elidable clearing primitive and a threat model; it does not erase every historical copy or prove protection against hardware attacks. Manager policy should allow denying export, snapshots, transfer and logging. Secret-bearing objects must not be inadvertently placed in unprotected domains by copy or nested allocations. A validated safe wrapper for a trusted manager is not a proof of cryptographic security.

## 13. Compiler architecture

### 13.1 Toolchain decision

The released compiler uses a self-hosted scanner, resolver and checker. It exposes Paper HIR and MIR for inspection and emits C for Clang, which produces LLVM IR, bitcode or native executables. Node.js is used by the bootstrap and test tooling. The distributed compiler runners and generated native programs run without Node.js.

The following pipeline is the original design sketch for a backend that lowers Paper IR directly to LLVM.

```mermaid
flowchart TD
  A[Source files] --> B[Lexer / parser / AST]
  B --> C[HIR: names, types, declarations]
  C --> D[MIR: typed control flow and accesses]
  D --> E[Ownership / domains / lifetimes / effects]
  E --> F[MIR drop elaboration and transformations]
  F --> G[LIR: layouts, ABI, manager specialization, SSA]
  G --> H[LLVM IR .ll]
  H --> I[LLVM bitcode .bc]
  I --> J[Optimizer / machine code / linker]
  J --> K[Native binary + selected runtime libraries]
```

### 13.2 Passes and invariants

| Pass | Input → output | Key invariant |
|---|---|---|
| Parse | Text → AST | Full source spans, no silent reinterpretation |
| Resolve | AST → bound AST/HIR | Every name resolves to a declaration or diagnostic |
| Type checking | HIR → typed HIR | All concrete types/constraints resolved, no dynamic `any` |
| Desugar | typed HIR → MIR | Explicit evaluation order, control-flow blocks, places and operations |
| Ownership and domains | MIR → checked MIR | Every owner/access valid, no illegal escape/transfer |
| Effects | MIR/summary graph → checked MIR | Callee/capture/manager effects conservatively represented |
| Async/closure transforms | checked MIR → checked MIR | Frame/capture lifetimes, cancellation and ownership retained |
| Drop elaboration | checked MIR → elaborated MIR | Exactly-once destruction on supported control paths |
| Specialization | MIR → specialized MIR/LIR | Manager and generic contracts preserved |
| Layout and lowering | checked MIR → LIR | ABI, object representation and checks fully specified |
| Codegen | LIR → LLVM IR | No undefined operations for valid inputs, valid LLVM IR |
| Link | Objects + runtime → artifact | Compatible ABI, target and required symbols/capabilities |

Type and effect inference may need a joint constraint fixed point before final checking. The pipeline is conceptual rather than hardcoding one pass for each concern. IR-changing transformations must be verified, and some analyses must be rerun after inlining, async lowering or specialization. Cross-module checks read verified interface metadata; public dependencies must not bypass ownership checks. Compiler diagnostics should retain source mappings through HIR/MIR/LIR.

### 13.3 Repository structure (proposed)

```text
paper-lang/
  docs/                     # specification, design notes, RFCs
  packages/
    parser/                 # parser + source locations
    ast/
    hir/
    type-checker/
    mir/
    ownership/              # access and lifetime analyses
    effects/
    memory-model/           # manager contracts, domains
    lir/
    llvm-backend/
    cli/
    language-server/        # after syntax and diagnostics stabilize
  runtime/
    core/                   # native minimal ABI and intrinsics
    heap/
    arena/
    threading/
  stdlib/
    collections/
    io/
    async/
    sync/
  examples/
  benchmarks/
  tests/
    syntax/
    compile-pass/
    compile-fail/
    execution/
    ir/
    manager-contracts/
    integration/
```

Start with a small monorepo or even fewer packages while iterating; directory separation is an architectural guide, not mandatory modularity on day one. Distributed runtime and GPU integration are independent libraries/repos. Avoid requiring a separate service to compile or run a minimal program. A native runtime can be bootstrapped in a small trusted implementation language (e.g. C with an explicit ABI or low-level LLVM) and migrated to Paper where feasible; that is distinct from generating another source language as the compiler backend.

## 14. Intermediate representation

### 14.1 Why a Paper IR is required

LLVM IR models low-level operations, but does not know Paper's owner graphs, domain-bound identity, language-level lifetimes, effect contracts or resource migration rules. Emitting LLVM directly from AST would lose those semantics before they can be checked and transformed. Paper should implement a typed IR in TypeScript with explicit discriminated unions and verifier functions. Initially it is an in-memory data structure, with a human-readable dump and deterministic JSON/debug serialization; do not prematurely stabilize a binary IR format. Every IR node carries or maps to a source position. IDs should be deterministic within a compilation unit; persistent public interface/schema IDs need a separately versioned definition.

### 14.2 HIR (High-level Intermediate Representation)

HIR preserves semantic structure: resolved modules, symbol IDs, generic parameters, instantiated or abstract types, classes/fields, functions, effect constraints and lexical allocation-context nodes. It removes parsing ambiguity. It should retain enough information to diagnose inferred `auto` and to show why a function became mutating or effectful. Source syntax sugar (e.g. optional chaining) is elaborated before MIR. A class method is resolved to the applicable implementation or checked dispatch contract. HIR does not contain physical addresses.

### 14.3 MIR (Mid-level Intermediate Representation)

MIR is a typed control-flow graph. It explicitly represents values, places, projections, owners, domain affiliations, access tokens, effects, allocation operations, calls and terminators. Use a simple mutable-local CFG initially, rather than forcing all addressable places into SSA before ownership analysis. SSA can be used for temporaries where convenient and promoted after checks. A place denotes an addressable logical location (local, owned field, indexed element); it is not a source-level or machine pointer.

Illustrative instruction vocabulary:

| Category | Operations |
|---|---|
| Locals | `local.declare`, `init`, `assign`, `invalidate` |
| Domain | `domain.enter`, `domain.leave`, `domain.create`, `domain.transfer` |
| Ownership | `alloc`, `move`, `copy`, `drop`, `drop_if_initialized` |
| Access | `access.begin.read`, `access.begin.exclusive`, `access.end`, `project` |
| Data | `load`, `store`, `replace`, `bounds.check`, `tag.check` |
| Calls | `call`, `invoke`, `call.indirect` |
| Control flow | `goto`, `branch`, `switch`, `return`, `fail`, `unreachable` |
| Async | `await`, `suspend`, `resume`, `cancel.cleanup` |
| Transfer | `message.send`, `message.receive`, domain-aware import/export contracts |

Not every library operation needs a dedicated opcode. For example, message send/receive may initially be ordinary checked calls carrying transfer and async effects. Use intrinsic instructions only for semantics that require verifier participation. Memory domain identity and owner relationships must survive lowering into the verifier's checked form. Effect and access metadata are internal facts, not user-writeable optimization promises.

Example lower-level flow for a write function (schematic):

```text
func @rename(user: place<User>, name: place<string>) -> void
  contract: user=exclusive, name=read; effects={memory.write, memory.read, memory.allocate, fail}
  bb0:
    %a = access.begin.exclusive user, field=name
    %b = access.begin.read name
    %tmp = copy %b into domain(user)     ; fallible owned result
    access.end %b
    replace %a, move %tmp               ; drop old string exactly once
    access.end %a
    return
  ; failure path must end both accesses and drop any initialized temporary
```

### 14.4 TypeScript implementation sketch

The below describes *compiler implementation data*, not Paper surface syntax. Use typed IDs or branded numbers, arrays/maps, explicit tagged unions and diagnostics rather than dynamic class hierarchies. Refactor once the verifier grows.

```typescript
type Id<K extends string> = number & { readonly __kind: K };
type TypeId = Id<"type">;
type LocalId = Id<"local">;
type BlockId = Id<"block">;
type DomainId = Id<"domain">;
type AccessId = Id<"access">;

type Projection =
  | { kind: "field"; index: number }
  | { kind: "index"; local: LocalId };

interface Place {
  root: LocalId;
  path: readonly Projection[];
}

interface Local {
  id: LocalId;
  type: TypeId;
  domain?: DomainId;
  sourceSpan: number;
}

type Operation =
  | { op: "move"; from: Place; to: Place }
  | { op: "copy"; from: Place; to: Place; domain: DomainId }
  | { op: "borrow"; place: Place; access: AccessId; exclusive: boolean }
  | { op: "endAccess"; access: AccessId }
  | { op: "drop"; place: Place };

type Terminator =
  | { op: "goto"; target: BlockId }
  | { op: "branch"; condition: LocalId; yes: BlockId; no: BlockId }
  | { op: "return"; value?: LocalId };

interface BasicBlock {
  id: BlockId;
  operations: Operation[];
  terminator: Terminator;
}
```

A real IR needs call/exception/failure edges, constants, allocation, typed values, layout-independent projections, dynamic domain parameters, suspension and access provenance. The example is deliberately small. The final IR verifier should be able to consume an IR fixture independently of the parser, report invalid moves/accesses and produce reproducible snapshots for tests.

### 14.5 Ownership/lifetime algorithm for the initial checker

1. Construct CFGs and identify places and projection overlap. Treat unknown indices as potentially aliasing; prove disjointness only with sufficient information.
2. Compute forward definite/maybe initialization and move state with a worklist; branch joins preserve safety (a place is definitely initialized only on all incoming reachable paths). Track partial moves where supported; initially reject overly complex partial move cases.
3. Build read/exclusive access constraints from calls, aliases and projections. Associate each access token with an origin and region/domain. Infer lifetimes over control-flow points using backward liveness and constraint propagation; a view must not outlive or cross invalidation of its origin.
4. Check accesses, writes, moves, frees, reallocation and domain transitions against live constraints; enforce manager locality and effect summaries.
5. Infer function contracts and propagate through strongly connected call-graph components, widening conservatively or require annotations for unsolved cases. Public exported functions use stable summaries.
6. Elaborate destruction using move state, initialized-field masks, and explicit cleanup blocks on early return/error/cancellation paths. Check every reachable exit.
7. Verify MIR invariants again after transforms; prohibit lowering to native code if checks fail.

Borrow inference is not trivial or unconstrained: some safe programs will be rejected until the checker can prove them. The appropriate failure is a diagnostic requiring a clearer access pattern, explicit duplication or a constrained API — not automatically introducing reference counting or relaxing safety. Formalizing the core subset and constructing adversarial negative tests are more important than quickly accepting every TypeScript idiom.

### 14.6 LIR (Low-level Intermediate Representation)

LIR lowers manager-aware operations to concrete ABI operations, data layout and checked memory access. It can use SSA registers and explicit blocks, block arguments or phi nodes. It contains fixed integer/floating types, addresses internal to code generation, explicit size/alignment, call conventions, checked arithmetic, panic/error edges and concrete dispatch. For direct memory, a proven access lowers to pointer/load/store; for opaque manager memory, operations lower to resolve/map/unmap or runtime calls. For dynamic dispatch, use a versioned compatible interface. LIR verifier must ensure every access requiring a lease is dominated by acquiring it, lease release occurs on every exit, and no internal pointer survives an invalidating operation. It must not reintroduce raw pointer access bypassing effects. LLVM-specific machine-independent optimizations follow after language invariants are preserved.

### 14.7 Specialization and separate compilation

Generic functions can be monomorphized over ordinary types and manager contracts when known, then optimized using layout/capability information. Avoid combinatorial growth with deduplicated instantiations and a generic dispatch path where valid. Interface metadata records generic constraints, effects, domain parameters, access origins, transfer behavior, ABI and schema versions. Cross-module optimization must respect these contracts; an implementation change that adds effects or changes an exported layout can require recompilation. Debug IR is not a stable portable artifact until a versioning specification is written; source or versioned interface artifacts are authoritative.

## 15. Lowering to LLVM

### 15.1 Initial backend

The shipped backend emits C. The driver invokes Clang to produce LLVM IR or bitcode, or to link a native program with the selected runtime. The direct-LLVM workflow below is a design sketch.

Generate textual LLVM IR (`.ll`) for easy inspection and assemble to LLVM bitcode (`.bc`) with the LLVM tools. This avoids native Node.js bindings in the first compiler. Later the backend can use maintained bindings or other suitable LLVM frontend APIs, provided the same verified Paper IR is the input. No intermediate Rust/C++ source is necessary. A tiny example (unchecked modular integer addition at LLVM level; a safe checked Paper addition may require overflow checks):

```llvm
define i32 @add_unchecked_wrapping(i32 %a, i32 %b) {
entry:
  %result = add i32 %a, %b
  ret i32 %result
}
```

Example tool invocations with a compatible LLVM/Clang installation:

```bash
llvm-as program.ll -o program.bc
opt -passes='default<O2>' program.bc -o optimized.bc
llc -filetype=obj optimized.bc -o program.o
clang program.o -o program # link required Paper runtime libraries when used
```

Pin a tested LLVM version and target triple, use supported tool invocations, verify emitted modules, run tests at multiple optimization levels. The target data layout specifies widths, alignment and byte ordering; LLVM bitcode can include target-dependent assumptions and is not guaranteed to be an architecture-neutral portable executable format. Recompile from Paper source or an explicitly supported neutral Paper IR for other targets. The language permits targets such as x86-64, ARM/AArch64, RISC-V and WebAssembly where LLVM/toolchain/runtime support exists; initial development should pick one known target and expand systematically. A freestanding target uses the same language with only its available libraries and target facilities, not a separate profile.

### 15.2 Safety-preserving code generation

- Arithmetic overflow checks, array bounds, union tags, nullability and initialization checks must be implemented or removed only with a valid proof. LLVM poison/undefined behavior must not be used as a safe-language result. For checked arithmetic, use overflow intrinsics or an equivalent verified sequence.
- Emit pointer attributes, alias scopes, `noalias`, alignment, `inbounds`, and optimizer promises only when their precise LLVM preconditions are established. Ownership source rules alone are not blanket permission to add every aliasing attribute.
- Native object layout is a target property; portable state encoding is separate. Zero-size types, over-aligned structs, padding and object identity need documented rules.
- Generic or managed accesses may require runtime checks. Specialization may eliminate redundant checks, not export policies or observable failure behavior.
- Threading/atomics must follow a defined memory model with correct lowering; volatile or MMIO semantics are separate from atomics.
- Async frames are emitted with explicit states, owned fields and cleanup; native unwind/personality or abort policy must be selected rather than mixing incompatible models.

An optional later tensor library can target specialized kernel code or MLIR/tensor lowering independently of the core scalar backend. The language does not require MLIR or a GPU compiler for ordinary programs.

## 16. Runtime and ABI

### 16.1 Minimal required contract

The runtime supplies only operations a program needs: native allocation/free, fatal diagnostics or failure handling, basic initialization, manager-dispatch ABI and checked helpers as appropriate. Async/thread/channel, files, network, snapshots and compute scheduling may be linked library features. A program that only manipulates native values need not depend on heap allocation or an async executor. A toolchain may provide target-specific startup glue. Link-time dead stripping/specialization should remove unused facilities, but the project should measure rather than promise zero overhead in every configuration.

There is one universal Paper language profile. Target data layout/CPU features, supported platform facilities and chosen libraries are configuration. If an operation is not supported on a target, compilation/linkage must report the missing capability or dependency rather than silently switch to a different source semantics. Distributions or optional language extensions should be versioned separately and must not weaken base-language safety.

### 16.2 Manager ABI principles

Define a versioned native ABI (e.g. C-compatible vtable for dynamic managers) for allocation/read/write/map/unmap/drop/copy plus optional capability tables. Context pointers and raw mapped spans are internal to the trusted ABI. The checked runtime handle includes enough provenance to resolve/validate the correct domain, type and generation where needed. Operation result/ownership conventions are explicit. Native representation cannot be guessed from the public type name; it depends on target and manager contract. Do not encode host addresses in portable formats. Runtime callbacks must preserve reentrancy rules, thread restrictions, lease lifetime, and error behavior. The final ABI layout, stable module metadata format, allocation identifiers and padding are deliberately unresolved until proof-of-concept benchmarks.

### 16.3 Faults and memory accounting

The runtime/manager reports allocation failure, invalid manager/version, capacity limit, failed import/export, unsupported operation, closed domain and asynchronous I/O failure through defined paths. Use a coherent convention (typed status/result or fatal path for invariant violation) and never return dangling references. For performance observability, optional instrumentation should count allocations/releases, retained bytes, live roots, mapped/pinned bytes, residency by tier, copies/moves, queues, and time/bytes for transport. Instrumentation must not leak sensitive state. Debug builds can add generation, domain and access assertions while optimized builds elide statically redundant checks. Resource limits are not automatically enforced by memory safety; managers and applications must support appropriate limits.

### 16.4 Native C exports

`export c function name(parameters): Result { ... }` marks a module-level function for both Paper imports and the C ABI. `paper build <source> --emit shared` exports the marked functions of the input module under their source names and generates a companion C header. Dependencies are linked as needed and their declarations remain internal to the library. Shared builds require at least one marked function and do not call or require `main`. The library uses the host process. `std:process.argv` is empty because a shared library receives no Paper executable startup arguments.

An exported function is synchronous, non-generic and has an explicit result type. Its parameters and result use the scalar C representations of numeric types and `bool`, with `void` also allowed as the result. Checked exceptions must be handled within the function and cannot cross the ABI. Managed strings, collections and objects cannot cross this boundary. The generated header declares each public symbol and provides C linkage when included from C++.

## 17. Modules, packages and tooling

Use an explicit static module graph and package metadata. The released compiler supports:

```bash
paper check src/main.paper
paper emit-ir src/main.paper --stage mir
paper build src/main.paper --emit llvm-bc
paper build src/main.paper --target x86_64-unknown-linux-gnu -O2
paper run src/main.paper
```

Paper source uses the `.paper` extension and Paperclip packages use `paperclip.json`. A proposed interface artifact (`.pmi`) could expose exported types, effects, ownership, domain/access contracts and ABI/schema versions without shipping implementation source. A future separate compilation cache would need to account for compiler versions, target, flags, dependency interfaces and manager specialization inputs.

### 17.1 Extension methods

A module can expose a method by exporting an ordinary function whose first parameter is the receiver. An explicit `import extension { name as method } from "./library";` makes calls of the form `value.method(args)` available in the importing module. The receiver becomes the first argument of the selected function. Its type must exactly match the first parameter. Argument evaluation, ownership and effect inference follow the ordinary call rules.

`import extension * from "./library";` makes the module's exported Paper functions that have a receiver available as extensions under their original names. This includes generic functions. The wildcard does not introduce ordinary bindings or include private functions, foreign declarations, thread functions, or functions without parameters. The same symbol imported under the same extension name more than once counts as one candidate.

An exported generic function may be imported as an extension. The compiler matches the receiver against the first parameter, binds type parameters from the receiver, then infers the remaining parameters from the arguments. For a callback literal, known input types can supply its parameter types while its inferred return type supplies a remaining generic argument. The caller can also specify all type arguments explicitly, as in `values.map<i32, string>(render)`. The specialized first parameter still needs an exact type match. Generic bounds, checked exceptions, and obligations for owning parameters apply as in a named call. As an example, an extension with a `move` receiver can be called as `(move values).take()`. Multiple matching imports with the same method name make the call ambiguous. See the [generic extension example](../examples/generic-extension/main.paper).

Built-in members and declared fields take precedence. Imported extensions can share a method name for different receiver types. A call matching two distinct imported functions is a compile-time error. Extension imports are local to the importing module and do not install any global runtime methods.


### 17.2 Paperclip package resolution

Bare specifiers such as `helper`, `@network/fetch` and `@network/fetch/async` resolve statically. First try a source file relative to the importer, then relative to the nearest enclosing `paperclip.json` or the entry file's directory if no manifest exists. Then search ancestor directories for `paper_modules/`. Scoped names consume their first two path components as the package name. Explicit relative imports search from the importer only. Standard imports retain their own namespace.

In a package manifest, `exports["."]` names the root entry and `exports["./subpath"]` names a public subpath. When `exports` exists, missing entries are errors. Without it, the root uses `main` or `index.paper`, and subpaths resolve as source files within the package. Entry paths must start with `./` and stay inside the package after canonicalization. A manifestless module may be a source file in `paper_modules/` or an `index.paper` inside a package directory. The compiler canonicalizes resolved paths before assigning module identities.

### 17.3 Target-conditional compilation

Implemented since v0.4.0. At module scope, `when (condition) { ... }` selects declarations and imports for the compilation target. A chain can contain `else when` branches and a final `else`. The first matching branch is selected. If none matches, the final `else` is selected when present. Blocks can contain nested `when` declarations.

```typescript
when (target.os == "win32") {
    import { platformName } from "./platform_windows";
} else when (target.arch == "arm64") {
    import { platformName } from "./platform_arm64";
} else {
    import { platformName } from "./platform_other";
}
```

A condition compares `target.os` to `"win32"`, `"linux"` or `"darwin"`, or `target.arch` to `"x64"` or `"arm64"`, using `==` or `!=`. It uses the build target, including an explicit `--target` for cross-compilation. Declarations in the chosen branch belong to the enclosing module. All branches must have valid conditions, declaration structure and balanced delimiters. Only the chosen branches participate in import resolution, semantic checks and code generation. No runtime condition is emitted.

Paper v0.8.0 ships native compiler archives for Windows x64, Linux x64 and ARM64, and macOS x64 and ARM64. See the [toolchain and target requirements](../README.md) for native builds and cross-compilation.

## 18. Implementation roadmap

### Stage A — semantics and native compiler baseline

- Freeze a small source subset: modules/functions, integer and boolean values, arithmetic, conditionals, loops, struct fields and fixed arrays.
- Implement parser, type checker, HIR, CFG MIR and testable textual IR dumps.
- Implement LIR/LLVM textual generation, assembler/optimizer integration, link/run on one target, source diagnostics.
- Establish spec-based compile-pass and compile-fail tests before expanding syntax.
- Exit test: identical result in checked debug and optimized native builds for generated arithmetic/control-flow cases, including defined failure on invalid operations.

### Stage B — ownership and deterministic destruction

- Choose and test alias/assignment semantics, explicit `move`/`copy`, value classes, strings and dynamic arrays.
- Implement definite initialization and move analysis, conservative access/lifetime constraints, explicit destruction and cleanup paths.
- Test nested objects, early returns, branch joins, loops, partial initialization, failed allocations and illegal accesses.
- Exit test: native program with nested allocations and deterministic destructor log; compiler rejects deliberate use-after-move, invalidated aliases and double-owner creation.

### Stage C — programmable memory (signature feature)

- Implement domain identity, ambient allocation context and cross-domain escape checks.
- Establish minimal versioned manager contract and compile-time descriptions. Implement `HeapMemory`, `ArenaMemory` and an opaque handle test manager.
- Implement manager specialization and a generic compatible dispatch path; explicit cross-domain copies, direct and mapped access contracts.
- Add budgeted RAM/SSD prototype and stable logical identity through relocation; start with quiescent or scoped mapping, not fully concurrent compaction.
- Exit test: same algorithm runs with direct heap and a manager under a strict measured RAM budget; fault-in/eviction and invalid handle tests pass.

### Stage D — effects and concurrency

- Infer/export effects and access summaries; explicit `pure` checks, external-call contracts.
- Implement async state machines, cancellation/drop behavior, bounded typed channels and safe ownership transfer.
- Add thread portability/shareability checks and minimal atomic/synchronization libraries.
- Exit test: typed producer/consumer pipeline with exact resource cleanup; illegal captures and shared mutation rejected; failure/cancellation tests pass.

### Stage E — persistence and portable state

- Define portable encoding and type/resource locality; `local`, `transient`, lifecycle hooks, root graph handling.
- Implement coherent snapshot/restore; optional persistent manager with durable commit policy and crash tests.
- Test round-trip graphs, invalid input, schema/version rejection, domain transfer and external resource restore failures.
- Exit test: process restart restores a dataset from persisted state while explicit location-bound resources are reconstructed; stale ID or incompatible schema fails safely.

### Stage F — external distributed libraries

- Separate repository/library: remote/cluster manager, typed transport, distributed ownership authority, cancellation and recovery.
- Execute explicitly transferable tasks close to data, batch remote operations, validate effects and code/schema versions.
- Demonstrate a numerical workload over two local processes and then two nodes. Simulate disconnect/failure, avoid duplicate ownership.
- Optional tensor library: layer placement, weight offloading, device-aware buffers and GPU kernels. Compare to a relevant baseline; report throughput and traffic rather than promise linear scaling.
- Exit test: one algorithm runs with local and distributed placement policies, with explicit correct failure semantics. The core compiler does not need a cluster scheduler.

Stages are dependency milestones rather than date promises. Early prototypes of domains and effects should inform the design of core ownership types even if full implementations come later. Do not claim production memory safety or distributed persistence based on a single demo.

## 19. Conformance and benchmarks

### 19.1 Acceptance matrix

| Category | Positive test | Negative/failure test |
|---|---|---|
| Types | Inferred `auto`, union narrowing, generic instantiation | Ambiguous auto, invalid conversion, unsupported dynamic JS |
| Ownership | Valid move/copy, read/exclusive calls | Use after move, two owners, conflicting mutable access |
| Lifetime | Short non-owning alias, returned parameter view | Return local view, escaping capture, invalidated slice |
| Initialization | Full and valid conditional initialization | Read uninitialized value, partial move misuse or double drop |
| Domain | Local allocation, authorized deep copy, whole domain move | External owned alias, wrong-domain handle, no-export copy |
| Manager | Static and dynamic compatible dispatch | Incompatible capabilities, missing ABI, stale generation |
| Relocation | Unpinned data moves, pinned access remains valid | Evict during active lease, pointer escape, concurrent reclaim |
| Async | Owned frame/cancellation cleanup | Borrow across prohibited suspension, invalid task capture |
| Checked exceptions | Catch a subclass and read its fields, propagate with cleanup, build with and without traces | Uncovered exception, `throws` on `main`, invalid throw or catch type |
| Threading | Bounded channel move, synchronized shared object | Unapproved local resource send, conflicting shared mutation |
| Snapshot | Valid round-trip and resource resume | Malformed data, transient handle present, unsupported schema |
| Persistence | Durable acknowledged commit and recovery | Interrupted write, full disk, corrupted journal |
| Distribution | One authority after successful migration | Lost acknowledgment, partition, interrupted restore |
| Native safety | Correct code at -O0 and -O2 | Out of bounds, overflow, invalid tag, allocation failure |

### 19.2 Testing methodology

Use unit tests for compiler data structures, IR verification and individual analyses; golden diagnostics and IR dumps; compile-fail tests; execution tests; allocation/drop counters; property-based generation of small programs; randomized copy/transfer/move/access graphs; fuzz parser and snapshot decoder with malformed input; verify LLVM modules and exercise optimized code. Compare a simple reference interpreter of the checked IR against native execution on the supported subset if feasible. Native sanitizers and allocator instrumentation provide complementary evidence, not proof of language safety. Manager contract tests must cover failures, partial initialization and concurrency; distributed library tests must simulate delays, disconnects, duplicate messages and recovery. Public guarantees should be narrowed to the implemented/tested subset until stronger validation exists.

### 19.3 First meaningful demonstration

Use a deterministic dataset processing or tiled numeric workload. Run the identical pure calculation with a native heap manager and a tiered RAM/SSD manager under a budget below the dataset size. Include a persistent snapshot/restore demonstration. Illustrative source:

```typescript
function sum(data: i64[]): i64 {
    let total: i64 = 0;
    for (const value of data) {
        total += value;
    }
    return total;
}
```

A benchmark needs an implementation that obtains bounded bulk access spans; an iteration over a managed vector must not allocate the full dataset on heap by accident. Record correctness, target, compiler flags, dataset size, logical/physical resident bytes (including overhead), allocations, copy volume, native overhead relative to direct memory, disk/remote bytes, cache hit/miss counts, wall time and throughput. Compare estimates with actual peak RSS, not only manager-reported capacity. Run multiple repetitions and disclose hardware. A later compute demo partitions an operation graph across two nodes and evaluates latency, transfer costs and fault behavior. Benchmarks are planned, not measured in this draft.

## 20. Open decisions

The following are deliberately not silently fixed by this draft. Resolve them in small RFCs and tests while implementing the initial subset.

| Topic | Question / proposed starting point |
|---|---|
| Grammar | Extend subset/fork vs dedicated grammar; contextual keyword policy; exact source extension |
| Alias semantics | Scoped non-owning aliases by default; borrowed return syntax/diagnostic when inference is ambiguous |
| Deep copy | Exact rules for graph cycles, shared values, anchors/IDs and resource-specific clone contracts |
| Class semantics | Future runtime interface values with checked ownership and effects |
| Type inference | Integer default, numeric widening, `number` alias, `auto` in generic and recursive signatures |
| Strings | Grapheme-aware operations and a standard text library |
| Arithmetic | Checked integer failures, explicit wrapping/saturation, float environment |
| Domain tracking | Static generative identity versus runtime identity checks; precise cross-domain scoped access |
| Manager ABI | Handle layout, capability metadata, dynamic dispatch, typed field and bulk lease representation |
| Failure | Result/error ABI, allocation failure policy, exception handling across suspension |
| Effects | General effect sets beyond pure callbacks, polymorphic summaries, locality and effect interaction with generic managers |
| Async | Executor integration, cancellation, structured scopes, lease/lock restrictions across suspension |
| Persistence | Canonical type/schema IDs, snapshot encoding, migration adapters, identity and atomic commit semantics |
| Transient storage | How managers physically separate bindings; hook order, retry, failure and cleanup |
| Runtime implementation | Minimal trusted implementation and bootstrap/self-hosting strategy |
| Package ABI | Module format, symbol/version compatibility, target and manager specialization hashes |
| Distribution | External library's authority protocol, transport, restartable tasks, accelerator compatibility |
| Formal safety | A precise core operational semantics, proof/test boundary for compiler and trusted manager code |

## 21. Reference material

These are implementation references, not dependencies on the language semantics of another project:

- TypeScript Compiler API: [Using the Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API) — parser/AST tooling and compiler API reference.
- LLVM: [Language Reference](https://llvm.org/docs/LangRef.html), [LLVM Assembler](https://llvm.org/docs/CommandGuide/llvm-as.html), [Static Compiler](https://llvm.org/docs/CommandGuide/llc.html), [LLVM Bitcode format](https://llvm.org/docs/BitCodeFormat.html), [Opt](https://llvm.org/docs/CommandGuide/opt.html) — target IR and toolchain.
- Rust Compiler Development Guide: [MIR borrow check](https://rustc-dev-guide.rust-lang.org/borrow_check.html) — relevant flow-sensitive analysis reference; Paper is not a Rust transpiler.
- MLIR: [Bufferization dialect](https://mlir.llvm.org/docs/Dialects/BufferizationOps/) — optional future reference for specialized tensor compilation, not a mandatory core dependency.

---

Paper should stay small at its core: define typed values, safe ownership, programmable domain boundaries and inferred effects. Let library authors decide how physical memory, storage, devices and clusters implement those abstractions. The success criterion is not that every computation can be moved without constraints, but that safe, portable computations can be expressed once and executed under different compatible placement policies without rewriting their business logic.
