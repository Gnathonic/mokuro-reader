/* tslint:disable */
/* eslint-disable */

/**
 * bunko's PP-OCR page reader with JavaScript-run models.
 */
export class PageReader {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `detector` and `recognizer` are the model functions described in `runtime.rs`;
     * `dictionary` is the recognizer's dictionary file (one symbol per line).
     */
    constructor(detector: Function, recognizer: Function, dictionary: string);
    /**
     * Reads one page from interleaved BGR bytes. Resolves to JSON text
     * `{"page": <mokuro page dict>, "raw": <ppocr-lines/1 record with ruby>}`.
     */
    read_page(bgr: Uint8Array | number[], width: number, height: number): Promise<any>;
    /**
     * Number of CTC classes the recognizer must output (dictionary + blank + space).
     */
    readonly classes: number;
}

/**
 * Lays out one `ppocr-lines/1` record as bunko's runner does (`layout_page_dict`,
 * `json.dump` separators). `round` applies the reader's rounding first, as for
 * lines fresh from a reader. Returns the page dict as JSON text (no `img_path`), or
 * `error: …`.
 */
export function layout_page_json(raw_json: string, round: boolean): string;

/**
 * The mokuro format version bunko stamps on pages.
 */
export function mokuro_format_version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_pagereader_free: (a: number, b: number) => void;
    readonly layout_page_json: (a: number, b: number, c: number) => [number, number];
    readonly mokuro_format_version: () => [number, number];
    readonly pagereader_classes: (a: number) => number;
    readonly pagereader_new: (a: any, b: any, c: number, d: number) => number;
    readonly pagereader_read_page: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly wasm_bindgen_bc1d4209e7f99a0a___convert__closures_____invoke___js_sys_a708670ddc42ec75___Function_fn_wasm_bindgen_bc1d4209e7f99a0a___JsValue_____wasm_bindgen_bc1d4209e7f99a0a___sys__Undefined___js_sys_a708670ddc42ec75___Function_fn_wasm_bindgen_bc1d4209e7f99a0a___JsValue_____wasm_bindgen_bc1d4209e7f99a0a___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_bc1d4209e7f99a0a___convert__closures_____invoke___wasm_bindgen_bc1d4209e7f99a0a___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_bc1d4209e7f99a0a___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
