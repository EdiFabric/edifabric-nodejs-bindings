/*
 * Node.js bindings for ediFabric Native X12 (see c-abi-edifabric_x12_tools.h).
 *
 * Load the platform shared library (edifabric-x12-tools.dll / .so / .dylib) and call
 * the wrappers below. All payloads cross the boundary as UTF-8 byte buffers.
 * Native return codes: 0 = success, 1 = InsufficientCapacity (grow-and-retry),
 * anything else is an error whose message comes from getError.
 *
 * The wrappers handle grow-and-retry internally and throw EdiFabricError on failure.
 *
 * Native 2.0.0 added models by value (addModel), buildWithModels, parseStream, and split and
 * merge sessions (openSplit, openMerge) that can run at once.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const koffi = require('koffi');

const SUCCESS = 0;
const INSUFFICIENT_CAPACITY = 1;

/** mode argument for parse / startSplit. */
const ParseMode = Object.freeze({
    JSON: 1,
    JSON_VALIDATE: 2,
    JSON_VALIDATE_ACK: 3,
});

/** minLevel argument for initLogger. */
const LogLevel = Object.freeze({
    TRACE: 0,
    DEBUG: 1,
    INFORMATION: 2,
    WARNING: 3,
    ERROR: 4,
    ALL: 5,
});

/** Library-level error codes. Validation codes come from the engine. */
const ErrorCode = Object.freeze({
    SUCCESS: 0,
    INSUFFICIENT_CAPACITY: 1,
    UNKNOWN: 501,
    NO_CONNECTION: 502,
    MODEL_MAP_INVALID: 503,
    INCORRECT_INPUT: 611,
    LOGGER_INITIALIZATION: 612,
    MAP_DESERIALIZATION: 613,
    INCORRECT_CAPACITY: 614,
    MAP_NOT_SET: 615,
    INCORRECT_MODE: 616,
    NO_JSON: 617,
    VALIDATION_UNAVAILABLE: 618,
    VALIDATION_SERIALIZATION: 619,
    INCORRECT_TOKEN: 620,
    CONFIG_DESERIALIZATION: 621,
    SPLIT_SEGMENT_ID_MISSING: 622,
    SPLIT_NOT_STARTED: 623,
    NO_RESULT: 624,
    RESULT_SIZE_MISMATCH: 625,
    MERGE_NOT_STARTED: 626,
    INCORRECT_OUTPUT_POINTER: 627,
    INCORRECT_SERIAL: 628,
    LICENSE_NOT_INSTALLED: 629,
    APP_VERSION_EXCEEDED: 630,
    TOKEN_EXPIRED: 631,
    TOKEN_MISSING: 632,
    MAX_LICENSES_EXCEEDED: 633,
    LICENSE_SNAPSHOT_MISSING: 634,
    LICENSE_NOT_SET: 635,
    RATE_EXCEEDED: 636,
    INVALID_JSON: 637,
    INCORRECT_LICENSE: 638,
    LICENSE_QUOTA_EXCEEDED: 639,
    LICENSE_SERVER_UNREACHABLE: 640,
    MODEL_INCORRECT: 641,
    MODEL_NOT_FOUND: 642,
    SESSION_NOT_FOUND: 643,
    OUTPUT_ABORTED: 644,
});

/** Thrown when a native call returns a non-zero status code. */
class EdiFabricError extends Error {
    constructor(code, nativeMessage, api = '') {
        super(`${api ? `${api}: ` : ''}error ${code}: ${nativeMessage}`);
        this.name = 'EdiFabricError';
        this.code = code;
        this.nativeMessage = nativeMessage;
        this.api = api;
    }
}

let native = null;

// ---------------------------------------------------------------------------
// Library loading
// ---------------------------------------------------------------------------

function libraryFilename() {
    if (process.platform === 'win32') return 'edifabric-x12-tools.dll';
    if (process.platform === 'darwin') return 'edifabric-x12-tools.dylib';
    return 'edifabric-x12-tools.so';
}

function isDirectory(candidate) {
    try {
        return fs.statSync(candidate).isDirectory();
    } catch {
        return false;
    }
}

function isFile(candidate) {
    try {
        return fs.statSync(candidate).isFile();
    } catch {
        return false;
    }
}

/** Path of the library in the @edifabric/x12-<platform>-<arch> package npm installed, or null. */
function bundledLibrary() {
    try {
        return require(`@edifabric/x12-${process.platform}-${process.arch}`);
    } catch {
        return null;
    }
}

function candidates(explicit) {
    const name = libraryFilename();
    const found = [];
    const resolve = (value) => (isDirectory(value) ? path.join(value, name) : value);
    if (explicit) found.push(resolve(path.resolve(explicit)));
    if (process.env.EDIFABRIC_X12_LIB) found.push(resolve(path.resolve(process.env.EDIFABRIC_X12_LIB)));
    found.push(path.join(__dirname, name), path.join(__dirname, '..', name), path.join(process.cwd(), name));
    const bundled = bundledLibrary();
    if (bundled) found.push(bundled);
    return found;
}

const SIGNATURES = [
    'int init_logger(const uint8_t *path, int path_len, int min_level)',
    'int shutdown_logger()',
    'int clear_cache()',
    'int ensure_token(const uint8_t *serial, int serial_len, int seconds)',
    'int get_app_version(_Out_ int *app_version)',
    'int get_token(const uint8_t *serial, int serial_len, uint8_t *output, int output_capacity, _Out_ int *output_length)',
    'int validate_token(const uint8_t *token, int token_len)',
    'int set_token(const uint8_t *token, int token_len)',
    'int get_token_expiration(uint8_t *expiration_utc)',
    'int set_serial(const uint8_t *serial, int serial_len)',
    'int set_map(const uint8_t *map, int map_length)',
    'int parse(const uint8_t *input, int input_length, int mode, const uint8_t *config, int config_length, ' +
        'uint8_t *output, int output_capacity, _Out_ int *output_length, _Out_ int *output_offset)',
    'int start_split(const uint8_t *input, int input_length, int mode, const uint8_t *config, int config_length)',
    'int split(_Out_ int *result_size, _Out_ int *result_offset, _Out_ uint8_t *last)',
    'int build(const uint8_t *input, int input_length, const char *postfix, ' +
        'uint8_t *output, int output_capacity, _Out_ int *output_length)',
    'int start_merge(const uint8_t *input, int input_length)',
    'int merge(_Out_ int *result_size)',
    'int get_result(uint8_t *buffer, int buffer_size)',
    'void *get_error(int error_code)',
];

// parse_stream's callback: int write(const unsigned char* data, int length, void* state).
const WriteFn = koffi.proto('int edifabric_write_fn(const uint8_t *data, int length, void *state)');

// The exports added in Native 2.0.0. A 1.x library loads without them; calling one throws.
const V2_SIGNATURES = [
    'int add_model(const uint8_t *key, int key_length, const uint8_t *model, int model_length)',
    'int remove_model(const uint8_t *key, int key_length)',
    'int clear_models()',
    'int count_models()',
    'int build_with_models(const uint8_t *input, int input_length, const char *postfix, ' +
        'const uint8_t *model, int model_length, uint8_t *output, int output_capacity, _Out_ int *output_length)',
    'int parse_stream(const uint8_t *input, int input_length, int mode, const uint8_t *config, int config_length, ' +
        'edifabric_write_fn *write, void *state, _Out_ int64_t *output_length, _Out_ int64_t *output_offset)',
    'int split_open(const uint8_t *input, int input_length, int mode, const uint8_t *config, int config_length, ' +
        '_Out_ int64_t *session)',
    'int split_next(int64_t session, _Out_ int *result_size, _Out_ int *result_offset, _Out_ uint8_t *last)',
    'int merge_open(const uint8_t *input, int input_length, _Out_ int64_t *session)',
    'int merge_open_with_models(const uint8_t *input, int input_length, const uint8_t *model, int model_length, ' +
        '_Out_ int64_t *session)',
    'int merge_next(int64_t session, _Out_ int *result_size)',
    'int session_result(int64_t session, uint8_t *buffer, int buffer_size)',
    'int session_close(int64_t session)',
];

// dlopen flags for pinning the library: RTLD_NOW | RTLD_NOLOAD | RTLD_NODELETE.
const PIN_FLAGS = { linux: 0x2 | 0x4 | 0x1000, darwin: 0x2 | 0x10 | 0x80 };
const PIN_LIBRARIES = { linux: ['libc.so.6', 'libdl.so.2'], darwin: ['libSystem.B.dylib'] };

/**
 * Keep the loaded library in memory until the process ends, on Linux and macOS.
 *
 * The library is a .NET Native AOT build, which can't be unloaded while its runtime threads run. If it were
 * unloaded as Node shuts down, one of those threads could run code that is no longer mapped and crash the
 * process (SIGSEGV) after all the work is done. Opening the already loaded library again with RTLD_NODELETE
 * marks it never to be unloaded; RTLD_NOLOAD makes sure this doesn't load a second copy. Windows doesn't
 * need it. Returns whether the library is pinned.
 */
function pin(libraryPath) {
    const flags = PIN_FLAGS[process.platform];
    if (!flags) return false;
    for (const name of PIN_LIBRARIES[process.platform]) {
        try {
            const dlopen = koffi.load(name).func('void *dlopen(const char *filename, int flags)');
            if (dlopen(libraryPath, flags)) return true;
        } catch {
            // try the next runtime
        }
    }
    return false;
}

function bind(libraryPath) {
    const lib = koffi.load(libraryPath);
    pin(libraryPath);
    const raw = {};
    for (const signature of SIGNATURES) {
        const name = /\*?(\w+)\(/.exec(signature)[1];
        raw[name] = lib.func(signature);
    }
    try {
        raw.free_error = lib.func('void free_error(void *ptr)');
    } catch {
        raw.free_error = null;
    }
    for (const signature of V2_SIGNATURES) {
        const name = /(\w+)\(/.exec(signature)[1];
        try {
            raw[name] = lib.func(signature);
        } catch {
            raw[name] = null;
        }
    }
    return { path: libraryPath, lib, raw };
}

/**
 * Load and bind the native library.
 *
 * libraryPath may be the library file or the folder containing it. When omitted, the
 * EDIFABRIC_X12_LIB variable, this module's folder, its parent, the current working
 * directory, and the library bundled in the @edifabric/x12-<platform>-<arch> package
 * are tried in that order. Cached after the first success.
 *
 * Returns { path, lib, raw }; raw holds the unwrapped C functions by their ABI names.
 */
function loadLibrary(libraryPath) {
    if (native && !libraryPath) return native;

    let lastError = null;
    const tried = candidates(libraryPath);
    for (const candidate of tried) {
        if (!isFile(candidate)) continue;
        try {
            native = bind(candidate);
            return native;
        } catch (error) {
            lastError = error;
        }
    }

    throw new Error(
        `Could not load ${libraryFilename()}. Tried: ${tried.join(', ')}. Last error: ${lastError ? lastError.message : 'none'}`
    );
}

function raw() {
    return (native || loadLibrary()).raw;
}

/** Return a Native 2.0.0 export, or throw when the loaded library is older. */
function v2(name) {
    const fn = raw()[name];
    if (!fn) throw new Error(`${name} needs ediFabric Native 2.0.0 or later; the loaded library is older.`);
    return fn;
}

// ---------------------------------------------------------------------------
// Buffer / error helpers
// ---------------------------------------------------------------------------

/** Return [buffer, length]; [null, 0] for null/undefined so the ABI receives a null pointer. */
function utf8(data) {
    if (data === null || data === undefined) return [null, 0];
    let buffer;
    if (typeof data === 'string') buffer = Buffer.from(data, 'utf8');
    else if (Buffer.isBuffer(data)) buffer = data;
    else if (ArrayBuffer.isView(data)) buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else if (data instanceof ArrayBuffer) buffer = Buffer.from(data);
    else throw new TypeError('Expected a string, Buffer, TypedArray, or ArrayBuffer');
    return [buffer, buffer.length];
}

let crtFree;

/** Fallback for builds that do not export free_error. */
function crtFreeFunction() {
    if (crtFree !== undefined) return crtFree;
    const names = {
        win32: ['ucrtbase.dll', 'msvcrt.dll'],
        darwin: ['libSystem.B.dylib'],
    }[process.platform] || ['libc.so.6', 'libc.so'];
    crtFree = null;
    for (const name of names) {
        try {
            crtFree = koffi.load(name).func('void free(void *ptr)');
            break;
        } catch {
            // try the next runtime
        }
    }
    return crtFree;
}

/**
 * Release a string returned by the raw get_error export.
 *
 * getError() below already does this; call freeError only when you invoke the
 * raw export yourself.
 */
function freeError(pointer) {
    if (!pointer) return;
    const fns = raw();
    if (fns.free_error) {
        fns.free_error(pointer);
        return;
    }
    const free = crtFreeFunction();
    if (free) free(pointer);
}

/** Decode a NUL-terminated native string pointer. */
function decodeString(pointer) {
    return koffi.decode(pointer, 'char', -1);
}

/** Return the message for an error code, releasing the native string. */
function getError(errorCode) {
    const pointer = raw().get_error(Number(errorCode));
    if (!pointer) return `Unknown error ${errorCode}`;
    try {
        return decodeString(pointer) || `Unknown error ${errorCode}`;
    } finally {
        freeError(pointer);
    }
}

/** Throw EdiFabricError unless rc is SUCCESS. */
function check(rc, api = '') {
    if (rc !== SUCCESS) throw new EdiFabricError(rc, getError(rc), api);
}

/** Run a grow-and-retry output call; call(buffer, capacity, outLength) -> rc. */
function withGrowth(capacity, api, call) {
    let cap = Math.max(1, Math.floor(capacity));
    for (;;) {
        const buffer = Buffer.alloc(cap);
        const outLength = [0];
        const rc = call(buffer, cap, outLength);
        if (rc === INSUFFICIENT_CAPACITY) {
            cap = outLength[0] > cap ? outLength[0] : cap * 2;
            continue;
        }
        check(rc, api);
        return buffer.subarray(0, outLength[0]);
    }
}

// ---------------------------------------------------------------------------
// Lifecycle and logging
// ---------------------------------------------------------------------------

/** Write a log file at logPath; minLevel is 0=Trace through 4=Error. */
function initLogger(logPath, minLevel = LogLevel.INFORMATION) {
    const [buffer, length] = utf8(logPath);
    check(raw().init_logger(buffer, length, minLevel), 'init_logger');
}

/** Flush and stop the logger. */
function shutdownLogger() {
    check(raw().shutdown_logger(), 'shutdown_logger');
}

/** Reset the model map and added models, split/merge state and sessions, last result, license, and logger. Call it when nothing else is running. */
function clearCache() {
    check(raw().clear_cache(), 'clear_cache');
}

// ---------------------------------------------------------------------------
// Licensing
// ---------------------------------------------------------------------------

/**
 * Cache a token for runtime authorization against the license server.
 *
 * Retrieves a new token if the cached token expires within the specified
 * number of seconds.
 */
function ensureToken(serial, seconds) {
    const [buffer, length] = utf8(serial);
    check(raw().ensure_token(buffer, length, seconds), 'ensure_token');
}

/** Return the library application version. */
function getAppVersion() {
    const version = [0];
    check(raw().get_app_version(version), 'get_app_version');
    return version[0];
}

/** Fetch a signed license token for the serial. Requires internet access. */
function getToken(serial, capacity = 4096) {
    const [serialBuffer, serialLength] = utf8(serial);
    return withGrowth(capacity, 'get_token', (buffer, cap, outLength) =>
        raw().get_token(serialBuffer, serialLength, buffer, cap, outLength)
    ).toString('utf8');
}

/** Validate a token without caching it. */
function validateToken(token) {
    const [buffer, length] = utf8(token);
    check(raw().validate_token(buffer, length), 'validate_token');
}

/** Cache a token for this process. */
function setToken(token) {
    const [buffer, length] = utf8(token);
    check(raw().set_token(buffer, length), 'set_token');
}

/** Return token expiry as .NET UTC ticks (BigInt); 0n when no token is set. */
function getTokenExpiration() {
    const expiration = Buffer.alloc(8);
    check(raw().get_token_expiration(expiration), 'get_token_expiration');
    return os.endianness() === 'LE' ? expiration.readBigInt64LE(0) : expiration.readBigInt64BE(0);
}

/** Cache a serial for runtime authorization against the license server. */
function setSerial(serial) {
    const [buffer, length] = utf8(serial);
    check(raw().set_serial(buffer, length), 'set_serial');
}

// ---------------------------------------------------------------------------
// Model map
// ---------------------------------------------------------------------------

/** Load the template map JSON. Call once before parse or startSplit. */
function setMap(mapJson) {
    const [buffer, length] = utf8(mapJson);
    check(raw().set_map(buffer, length), 'set_map');
}

// ---------------------------------------------------------------------------
// Parse, split, build, merge
// ---------------------------------------------------------------------------

/**
 * Parse a whole interchange and return { output, offset }.
 *
 * offset is 0 for mode 1; for modes 2 and 3 it marks where the validation and
 * acknowledgment section begins inside output, as a string index.
 *
 * config is the ParseConfig JSON; {"json": {"typed_numbers": true}} writes the R and Nn
 * elements as JSON numbers (build those back with buildWithModels).
 *
 * Without capacity, the library is asked for the output's size first and keeps the output,
 * so the second call only copies it. With capacity, the output buffer starts at that size.
 */
function parse(edi, mode = ParseMode.JSON, config = null, capacity = null) {
    const [inputBuffer, inputLength] = utf8(edi);
    const [configBuffer, configLength] = utf8(config);
    let cap = capacity;
    if (capacity === null || capacity === undefined) {
        const size = [0];
        const sizeOffset = [0];
        const rc = raw().parse(inputBuffer, inputLength, mode, configBuffer, configLength, null, 0, size, sizeOffset);
        if (rc === SUCCESS) return { output: '', offset: 0 };
        if (rc !== INSUFFICIENT_CAPACITY) check(rc, 'parse');
        cap = Math.max(1, size[0]);
    }

    for (;;) {
        const buffer = Buffer.alloc(cap);
        const outLength = [0];
        const outOffset = [0];
        const rc = raw().parse(
            inputBuffer, inputLength, mode, configBuffer, configLength, buffer, cap, outLength, outOffset
        );
        if (rc === INSUFFICIENT_CAPACITY) {
            cap = outLength[0] > cap ? outLength[0] : cap * 2;
            continue;
        }
        check(rc, 'parse');
        // The native offset counts bytes; convert it so output.slice(offset) works on the string.
        const head = buffer.toString('utf8', 0, outOffset[0]);
        const tail = buffer.toString('utf8', outOffset[0], outLength[0]);
        return { output: head + tail, offset: head.length };
    }
}

/** Begin a streaming split. config must contain a split section with segment_id. */
function startSplit(edi, mode = ParseMode.JSON, config = null) {
    const [inputBuffer, inputLength] = utf8(edi);
    const [configBuffer, configLength] = utf8(config);
    check(raw().start_split(inputBuffer, inputLength, mode, configBuffer, configLength), 'start_split');
}

/**
 * Advance the split stream and return { size, offset, isLast }.
 *
 * Fetch the payload with getResult(size) whenever size is greater than zero.
 */
function split() {
    const size = [0];
    const offset = [0];
    const last = [0];
    check(raw().split(size, offset, last), 'split');
    return { size: size[0], offset: offset[0], isLast: Boolean(last[0]) };
}

/**
 * Build X12 EDI from transaction-set JSON.
 *
 * postfix is appended after each segment terminator, for example "\r\n".
 * Pass null for compact single-line output.
 */
function build(json, postfix = null, capacity = null) {
    const [inputBuffer, inputLength] = utf8(json);
    const cap = capacity !== null && capacity !== undefined ? capacity : Math.max(4096, inputLength);
    return withGrowth(cap, 'build', (buffer, current, outLength) =>
        raw().build(inputBuffer, inputLength, postfix, buffer, current, outLength)
    ).toString('utf8');
}

/**
 * Build X12 EDI from JSON by the model of each transaction (Native 2.0.0).
 *
 * The models are found as parse finds them (setMap, addModel), from each transaction's ST and
 * the GS and ISA it's in, or by model, a map's model name. JSON with typed numbers (parse with
 * {"json": {"typed_numbers": true}}) must be built with this, not build.
 */
function buildWithModels(json, postfix = null, model = null, capacity = null) {
    const fn = v2('build_with_models');
    const [inputBuffer, inputLength] = utf8(json);
    const [modelBuffer, modelLength] = utf8(model);
    const cap = capacity !== null && capacity !== undefined ? capacity : Math.max(4096, inputLength);
    return withGrowth(cap, 'build_with_models', (buffer, current, outLength) =>
        fn(inputBuffer, inputLength, postfix, modelBuffer, modelLength, buffer, current, outLength)
    ).toString('utf8');
}

/** Begin a streaming merge from a full interchange JSON document. */
function startMerge(json) {
    const [buffer, length] = utf8(json);
    check(raw().start_merge(buffer, length), 'start_merge');
}

/** Return the size of the next segment, or 0 at the end of the stream. */
function merge() {
    const size = [0];
    check(raw().merge(size), 'merge');
    return size[0];
}

/** Copy the last split or merge result as a Buffer. size must match the reported size. */
function getResult(size) {
    if (!Number.isInteger(size) || size < 0) throw new RangeError('size must be an integer of zero or greater');
    const buffer = Buffer.alloc(size);
    check(raw().get_result(buffer, size), 'get_result');
    return buffer;
}

// ---------------------------------------------------------------------------
// Models by value (Native 2.0.0)
// ---------------------------------------------------------------------------

/**
 * Add a model (Native JSON) by value, as well as or instead of the map.
 *
 * key is a map key ("850", "850:004010", "837:005010X222A1:sender", ...). Without one the
 * model is added under {transaction}:{version} and {transaction}:{model} of each of its
 * messages. The model is copied; a key added already is replaced. A parse or split looks for
 * its model in the models added first, then in the map. Throws 641 (MODEL_INCORRECT) when the
 * JSON isn't a model or has nothing to map it by.
 */
function addModel(model, key = null) {
    const fn = v2('add_model');
    const [keyBuffer, keyLength] = utf8(key);
    const [modelBuffer, modelLength] = utf8(model);
    check(fn(keyBuffer, keyLength, modelBuffer, modelLength), 'add_model');
}

/** Remove the model added under key; 642 (MODEL_NOT_FOUND) when there's none. */
function removeModel(key) {
    const fn = v2('remove_model');
    const [keyBuffer, keyLength] = utf8(key);
    check(fn(keyBuffer, keyLength), 'remove_model');
}

/** Remove every model added with addModel; the map stays. */
function clearModels() {
    check(v2('clear_models')(), 'clear_models');
}

/** Return the number of keys models were added under. */
function countModels() {
    return v2('count_models')();
}

// ---------------------------------------------------------------------------
// Streaming parse (Native 2.0.0)
// ---------------------------------------------------------------------------

/** A function, a file descriptor, or anything with a synchronous write(buffer). */
function sinkWriter(output) {
    if (typeof output === 'function') return output;
    if (typeof output === 'number') return (block) => fs.writeSync(output, block);
    if (output && typeof output.write === 'function') return (block) => output.write(block);
    throw new TypeError('Expected a function, a file descriptor, or an object with write()');
}

/**
 * Parse a whole interchange, giving the output to output as it's made, in blocks.
 *
 * output is a function that takes each block (a Buffer), a file descriptor from fs.openSync,
 * or anything with write(buffer). Each block is given synchronously, during the call: to write
 * a large file without holding it in memory, pass a file descriptor. Returns { length, offset }:
 * the total bytes written and, for modes 2 and 3, the byte offset where the validation section
 * begins. An error thrown by output stops the parse and is thrown again here.
 */
function parseStream(edi, output, mode = ParseMode.JSON, config = null) {
    const fn = v2('parse_stream');
    const write = sinkWriter(output);
    const [inputBuffer, inputLength] = utf8(edi);
    const [configBuffer, configLength] = utf8(config);
    let failure = null;
    const callback = koffi.register((data, length) => {
        try {
            write(Buffer.from(koffi.decode(data, koffi.array('uint8_t', length))));
            return 0;
        } catch (error) {
            // Never let an error unwind into the native library.
            failure = error;
            return 1;
        }
    }, koffi.pointer(WriteFn));
    try {
        const outLength = [0];
        const outOffset = [0];
        const rc = fn(inputBuffer, inputLength, mode, configBuffer, configLength, callback, null, outLength, outOffset);
        if (failure) throw failure;
        check(rc, 'parse_stream');
        return { length: Number(outLength[0]), offset: Number(outOffset[0]) };
    } finally {
        koffi.unregister(callback);
    }
}

// ---------------------------------------------------------------------------
// Split and merge sessions (Native 2.0.0)
// ---------------------------------------------------------------------------

/** A split or merge of its own. Use one session at a time, and close it when done. */
class Session {
    constructor(handle) {
        this._handle = handle;
    }

    /** The native session handle. */
    get handle() {
        if (this._handle === null) throw new Error('The session is closed');
        return this._handle;
    }

    _result(size) {
        const buffer = Buffer.alloc(size);
        check(v2('session_result')(this.handle, buffer, size), 'session_result');
        return buffer;
    }

    /** Release the session. Closing it again does nothing. */
    close() {
        const handle = this._handle;
        this._handle = null;
        if (handle === null) return;
        const rc = v2('session_close')(handle);
        // clearCache closes every session, so one already gone isn't an error.
        if (rc !== SUCCESS && rc !== ErrorCode.SESSION_NOT_FOUND) check(rc, 'session_close');
    }
}

if (typeof Symbol.dispose === 'symbol') {
    Session.prototype[Symbol.dispose] = function dispose() {
        this.close();
    };
}

/** A split opened with openSplit. Iterate it for { payload, offset, isLast }. */
class SplitSession extends Session {
    /** Advance one step and return { payload, offset, isLast }; payload is empty on steps without data. */
    next() {
        const size = [0];
        const offset = [0];
        const last = [0];
        check(v2('split_next')(this.handle, size, offset, last), 'split_next');
        return { payload: size[0] > 0 ? this._result(size[0]) : Buffer.alloc(0), offset: offset[0], isLast: Boolean(last[0]) };
    }

    *[Symbol.iterator]() {
        for (;;) {
            const step = this.next();
            if (step.payload.length > 0) yield step;
            if (step.isLast) break;
        }
    }
}

/** A merge opened with openMerge or openMergeWithModels. Iterate it for X12 segments (Buffers). */
class MergeSession extends Session {
    /** Return the next segment, or null at the end. */
    next() {
        const size = [0];
        check(v2('merge_next')(this.handle, size), 'merge_next');
        return size[0] > 0 ? this._result(size[0]) : null;
    }

    *[Symbol.iterator]() {
        for (let segment = this.next(); segment !== null; segment = this.next()) yield segment;
    }
}

/**
 * Open a split session. config must contain a split section with segment_id.
 *
 * Unlike startSplit, any number of sessions can be open at once (for example in worker threads).
 * Close it when done.
 */
function openSplit(edi, mode = ParseMode.JSON, config = null) {
    const fn = v2('split_open');
    const [inputBuffer, inputLength] = utf8(edi);
    const [configBuffer, configLength] = utf8(config);
    const handle = [0];
    check(fn(inputBuffer, inputLength, mode, configBuffer, configLength, handle), 'split_open');
    return new SplitSession(handle[0]);
}

/** Open a merge session from a full interchange JSON document. */
function openMerge(json) {
    const fn = v2('merge_open');
    const [buffer, length] = utf8(json);
    const handle = [0];
    check(fn(buffer, length, handle), 'merge_open');
    return new MergeSession(handle[0]);
}

/** Open a merge session that builds by the models, as buildWithModels does. */
function openMergeWithModels(json, model = null) {
    const fn = v2('merge_open_with_models');
    const [buffer, length] = utf8(json);
    const [modelBuffer, modelLength] = utf8(model);
    const handle = [0];
    check(fn(buffer, length, modelBuffer, modelLength, handle), 'merge_open_with_models');
    return new MergeSession(handle[0]);
}

// ---------------------------------------------------------------------------
// Convenience iterators
// ---------------------------------------------------------------------------

/** Yield { payload, offset, isLast } for every split step that produces data. */
function* iterSplit(edi, mode = ParseMode.JSON, config = null) {
    startSplit(edi, mode, config);
    for (;;) {
        const { size, offset, isLast } = split();
        if (size > 0) yield { payload: getResult(size), offset, isLast };
        if (isLast) break;
    }
}

/** Yield each X12 segment produced by a merge stream as a Buffer. */
function* iterMerge(json) {
    startMerge(json);
    for (;;) {
        const size = merge();
        if (size === 0) break;
        yield getResult(size);
    }
}

module.exports = {
    SUCCESS,
    INSUFFICIENT_CAPACITY,
    ParseMode,
    LogLevel,
    ErrorCode,
    EdiFabricError,
    libraryFilename,
    loadLibrary,
    decodeString,
    freeError,
    getError,
    check,
    initLogger,
    shutdownLogger,
    clearCache,
    ensureToken,
    getAppVersion,
    getToken,
    validateToken,
    setToken,
    getTokenExpiration,
    setSerial,
    setMap,
    parse,
    startSplit,
    split,
    build,
    startMerge,
    merge,
    getResult,
    iterSplit,
    iterMerge,
    buildWithModels,
    addModel,
    removeModel,
    clearModels,
    countModels,
    parseStream,
    SplitSession,
    MergeSession,
    openSplit,
    openMerge,
    openMergeWithModels,
};
