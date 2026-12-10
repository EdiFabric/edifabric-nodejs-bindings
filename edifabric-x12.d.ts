/// <reference types="node" />

/** Text, or UTF-8 bytes, passed to the native library. */
export type BytesLike = string | Buffer | ArrayBufferView | ArrayBuffer;

export const SUCCESS: 0;
export const INSUFFICIENT_CAPACITY: 1;

export const ParseMode: Readonly<{
    JSON: 1;
    JSON_VALIDATE: 2;
    JSON_VALIDATE_ACK: 3;
}>;
export type ParseMode = (typeof ParseMode)[keyof typeof ParseMode];

export const LogLevel: Readonly<{
    TRACE: 0;
    DEBUG: 1;
    INFORMATION: 2;
    WARNING: 3;
    ERROR: 4;
    ALL: 5;
}>;
export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

export const ErrorCode: Readonly<{
    SUCCESS: 0;
    INSUFFICIENT_CAPACITY: 1;
    UNKNOWN: 501;
    NO_CONNECTION: 502;
    MODEL_MAP_INVALID: 503;
    INCORRECT_INPUT: 611;
    LOGGER_INITIALIZATION: 612;
    MAP_DESERIALIZATION: 613;
    INCORRECT_CAPACITY: 614;
    MAP_NOT_SET: 615;
    INCORRECT_MODE: 616;
    NO_JSON: 617;
    VALIDATION_UNAVAILABLE: 618;
    VALIDATION_SERIALIZATION: 619;
    INCORRECT_TOKEN: 620;
    CONFIG_DESERIALIZATION: 621;
    SPLIT_SEGMENT_ID_MISSING: 622;
    SPLIT_NOT_STARTED: 623;
    NO_RESULT: 624;
    RESULT_SIZE_MISMATCH: 625;
    MERGE_NOT_STARTED: 626;
    INCORRECT_OUTPUT_POINTER: 627;
    INCORRECT_SERIAL: 628;
    LICENSE_NOT_INSTALLED: 629;
    APP_VERSION_EXCEEDED: 630;
    TOKEN_EXPIRED: 631;
    TOKEN_MISSING: 632;
    MAX_LICENSES_EXCEEDED: 633;
    LICENSE_SNAPSHOT_MISSING: 634;
    LICENSE_NOT_SET: 635;
    RATE_EXCEEDED: 636;
    INVALID_JSON: 637;
    INCORRECT_LICENSE: 638;
    LICENSE_QUOTA_EXCEEDED: 639;
    LICENSE_SERVER_UNREACHABLE: 640;
    MODEL_INCORRECT: 641;
    MODEL_NOT_FOUND: 642;
    SESSION_NOT_FOUND: 643;
    OUTPUT_ABORTED: 644;
}>;

/** Thrown when a native call returns a non-zero status code. */
export class EdiFabricError extends Error {
    constructor(code: number, nativeMessage: string, api?: string);
    readonly code: number;
    readonly nativeMessage: string;
    readonly api: string;
}

/** Unwrapped C functions, keyed by their ABI names. Pointers are BigInt. */
export interface RawFunctions {
    [name: string]: ((...args: any[]) => any) | null;
    get_error(errorCode: number): bigint | null;
    free_error: ((pointer: bigint) => void) | null;
}

export interface NativeLibrary {
    /** Absolute path of the loaded library file. */
    path: string;
    /** The koffi library handle. */
    lib: unknown;
    raw: RawFunctions;
}

export interface ParseResult {
    output: string;
    /** String index in output where the validation/acknowledgment report starts; 0 for mode 1. */
    offset: number;
}

export interface SplitStep {
    size: number;
    offset: number;
    isLast: boolean;
}

export interface SplitPayload {
    payload: Buffer;
    offset: number;
    isLast: boolean;
}

export function libraryFilename(): string;
export function loadLibrary(libraryPath?: string): NativeLibrary;

export function decodeString(pointer: bigint): string;
export function freeError(pointer: bigint | null): void;
export function getError(errorCode: number): string;
export function check(rc: number, api?: string): void;

export function initLogger(logPath: BytesLike, minLevel?: LogLevel): void;
export function shutdownLogger(): void;
export function clearCache(): void;

export function ensureToken(serial: BytesLike, seconds: number): void;
export function getAppVersion(): number;
export function getToken(serial: BytesLike, capacity?: number): string;
export function validateToken(token: BytesLike): void;
export function setToken(token: BytesLike): void;
/** Token expiry as .NET UTC ticks; 0n when no token is set. */
export function getTokenExpiration(): bigint;
export function setSerial(serial: BytesLike): void;

export function setMap(mapJson: BytesLike): void;

export function parse(edi: BytesLike, mode?: ParseMode, config?: BytesLike | null, capacity?: number | null): ParseResult;
export function startSplit(edi: BytesLike, mode?: ParseMode, config?: BytesLike | null): void;
export function split(): SplitStep;
export function build(json: BytesLike, postfix?: string | null, capacity?: number | null): string;
export function startMerge(json: BytesLike): void;
export function merge(): number;
export function getResult(size: number): Buffer;

export function iterSplit(edi: BytesLike, mode?: ParseMode, config?: BytesLike | null): Generator<SplitPayload, void, void>;
export function iterMerge(json: BytesLike): Generator<Buffer, void, void>;

/* Native 2.0.0 */

/** Add a model (Native JSON) by value under key, or under each of its messages' keys when key is omitted. */
export function addModel(model: BytesLike, key?: BytesLike | null): void;
/** Remove the model added under key; throws 642 (MODEL_NOT_FOUND) when there's none. */
export function removeModel(key: BytesLike): void;
/** Remove every model added with addModel; the map stays. */
export function clearModels(): void;
/** The number of keys models were added under. */
export function countModels(): number;

/** Build X12 EDI by the model of each transaction; required for JSON parsed with typed numbers. */
export function buildWithModels(json: BytesLike, postfix?: string | null, model?: BytesLike | null, capacity?: number | null): string;

/** Where parseStream writes: a function given each block, a file descriptor, or anything with a synchronous write(buffer). */
export type ParseSink = ((block: Buffer) => unknown) | number | { write(block: Buffer): unknown };

export interface ParseStreamResult {
    /** Total bytes written. */
    length: number;
    /** Byte offset where the validation/acknowledgment report starts; 0 for mode 1. */
    offset: number;
}

/** Parse a whole interchange, giving the output to output as it's made, in blocks. */
export function parseStream(edi: BytesLike, output: ParseSink, mode?: ParseMode, config?: BytesLike | null): ParseStreamResult;

/** A split or merge of its own. Close it when done. */
declare abstract class Session {
    /** The native session handle. */
    readonly handle: number | bigint;
    /** Release the session. Closing it again does nothing. */
    /** Also available as [Symbol.dispose] on Node versions that define it, for `using`. */
    close(): void;
}

export class SplitSession extends Session implements Iterable<SplitPayload> {
    /** Advance one step; payload is empty on steps without data. */
    next(): SplitPayload;
    [Symbol.iterator](): Iterator<SplitPayload>;
}

export class MergeSession extends Session implements Iterable<Buffer> {
    /** The next segment, or null at the end. */
    next(): Buffer | null;
    [Symbol.iterator](): Iterator<Buffer>;
}

/** Open a split session; any number can be open at once. */
export function openSplit(edi: BytesLike, mode?: ParseMode, config?: BytesLike | null): SplitSession;
/** Open a merge session from a full interchange JSON document. */
export function openMerge(json: BytesLike): MergeSession;
/** Open a merge session that builds by the models, as buildWithModels does. */
export function openMergeWithModels(json: BytesLike, model?: BytesLike | null): MergeSession;
