/**
 * What is known not to be the project's without looking at the project: the classes of the languages themselves, and the
 * modules Node.js brings along.
 *
 * Both lists are written down here and not asked of the running Node.js (`globalThis`, `module.builtinModules`): the same
 * source has to give the same graph whatever version egr runs on. A name that is missing from them costs an edge that is
 * a guess (0.4); a name that is here and should not be costs a right one. So only names nobody else gives are listed.
 */

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

/** Classes and class-like types every TypeScript / JavaScript file sees: ECMAScript, TypeScript's library, browsers, Node.js. */
const ECMA_CLASSES = words(`
  AbortController AbortSignal AggregateError Array ArrayBuffer ArrayLike AsyncGenerator AsyncIterable
  AsyncIterableIterator AsyncIterator Atomics Audio BigInt BigInt64Array BigUint64Array Blob Boolean BroadcastChannel
  Buffer ByteLengthQueuingStrategy CSSStyleDeclaration CompressionStream Console CountQueuingStrategy Crypto CryptoKey
  CustomEvent DOMException DOMParser DataView Date DecompressionStream Document Element Error EvalError Event
  EventTarget File FileReader FinalizationRegistry Float32Array Float64Array FormData Function Generator HTMLCanvasElement
  HTMLElement HTMLInputElement Headers History Image Int16Array Int32Array Int8Array IntersectionObserver Intl Iterable
  IterableIterator Iterator JSON KeyboardEvent Location Map Math MessageChannel MessageEvent MessagePort MouseEvent
  MutationObserver Navigator Node NodeJS NodeList Number Object Performance PerformanceEntry PerformanceMark
  PerformanceMeasure PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming Promise PromiseLike
  Proxy RangeError ReadableByteStreamController ReadableStream ReadableStreamBYOBReader ReadableStreamBYOBRequest
  ReadableStreamDefaultController ReadableStreamDefaultReader ReadonlyArray ReadonlyMap ReadonlySet ReferenceError
  Reflect RegExp Request ResizeObserver Response Set SharedArrayBuffer Storage String SubtleCrypto Symbol SyntaxError
  TemplateStringsArray TextDecoder TextDecoderStream TextEncoder TextEncoderStream TransformStream
  TransformStreamDefaultController TypeError URIError URL URLSearchParams Uint16Array Uint32Array Uint8Array
  Uint8ClampedArray WeakMap WeakRef WeakSet WebAssembly WebSocket Window Worker WritableStream
  WritableStreamDefaultController WritableStreamDefaultWriter XMLHttpRequest
`);

/** The classes of Python's `builtins` (3.15, with those older versions had), and `open`, which gives an object of one of its own. */
const PYTHON_CLASSES = words(`
  ArithmeticError AssertionError AttributeError BaseException BaseExceptionGroup BlockingIOError BrokenPipeError
  BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError
  ConnectionResetError DeprecationWarning EOFError EncodingWarning EnvironmentError Exception ExceptionGroup
  FileExistsError FileNotFoundError FloatingPointError FutureWarning GeneratorExit IOError ImportCycleError ImportError
  ImportWarning IndentationError IndexError InterruptedError IsADirectoryError KeyError KeyboardInterrupt LookupError
  MemoryError ModuleNotFoundError NameError NotADirectoryError NotImplementedError OSError OverflowError
  PendingDeprecationWarning PermissionError ProcessLookupError PythonFinalizationError RecursionError ReferenceError
  ResourceWarning RuntimeError RuntimeWarning StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError
  SystemExit TabError TimeoutError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError UnicodeError
  UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning WindowsError ZeroDivisionError bool bytearray bytes
  classmethod complex dict enumerate filter float frozendict frozenset int list map memoryview object open property
  range reversed set slice staticmethod str super tuple type zip
`);

/** Whether `name`, which nothing in the file binds, is a class of the language (`Map`, `Intl.NumberFormat`, `ValueError`). */
export function isLanguageClass(language: string, name: string): boolean {
  return (language === "python" ? PYTHON_CLASSES : ECMA_CLASSES).has(name.split(".")[0]!);
}

/**
 * The modules of Node.js that can be imported without `node:`. Those that cannot (`node:test`, `node:sqlite`, `node:sea`)
 * are not here: `import ... from "test"` is a package or a path alias.
 */
const NODE_MODULES = words(`
  assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns
  dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net os path path/posix
  path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers
  stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi
  worker_threads zlib
`);

/** Whether an import names a module of Node.js: `certain` with the `node:` before it, `usual` by a name a file of the project could have too. */
export function nodeModule(spec: string): "certain" | "usual" | undefined {
  if (spec.startsWith("node:")) return "certain";
  return NODE_MODULES.has(spec) ? "usual" : undefined;
}
