/**
 * Turns the pinned recognizer into one that answers with what the page reader
 * needs: per timestep the best class, its probability and the blank's, packed
 * into ONE `[n, T, 3]` tensor, instead of `[n, T, 19055]` probabilities.
 *
 * Why one tensor: every tensor read back from WebGPU waits for its own round
 * trip (about 2 ms in Chrome), and a page makes about 30 recognizer calls.
 * Class numbers stay below 2^24, so a float32 holds them exactly.
 *
 * How: a serialized ONNX model is a protobuf message, and protobuf defines two
 * concatenated messages as one merged message. So the model file, still the
 * pinned bytes checked against their sha256, gets these few nodes appended to
 * its graph. Nothing in the model itself changes.
 */

/** The recognizer's own output (`PPOCR_FILES`' pinned recognizer). */
export const RECOGNIZER_PROBS = 'fetch_name_0';
export const CTC_STEPS = 'ctc.steps';

type Bytes = number[];

const utf8 = new TextEncoder();
function varint(n: number): Bytes {
  const out: Bytes = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) + 128);
  out.push(n);
  return out;
}
const int = (field: number, value: number): Bytes => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, value: Bytes): Bytes => [
  ...varint(field * 8 + 2),
  ...varint(value.length),
  ...value
];
const text = (field: number, value: string): Bytes => bytes(field, [...utf8.encode(value)]);

// onnx.proto3 field numbers and enum values.
const FLOAT = 1;
const INT64 = 7;
const ATTR_INT = 2;
const ATTR_INTS = 7;
const intAttr = (name: string, value: number): Bytes =>
  bytes(5, [...text(1, name), ...int(3, value), ...int(20, ATTR_INT)]);
const intsAttr = (name: string, value: number): Bytes =>
  bytes(5, [...text(1, name), ...bytes(8, varint(value)), ...int(20, ATTR_INTS)]);
const node = (op: string, inputs: string[], output: string, attrs: Bytes = []): Bytes =>
  bytes(1, [...inputs.flatMap((i) => text(1, i)), ...text(2, output), ...text(4, op), ...attrs]);
/** A one-element int64 tensor. */
const constant = (name: string, value: number): Bytes =>
  bytes(5, [
    ...bytes(1, varint(1)),
    ...int(2, INT64),
    ...text(8, name),
    ...bytes(9, [value, 0, 0, 0, 0, 0, 0, 0])
  ]);

function fragment(): Bytes {
  const P = RECOGNIZER_PROBS;
  const dims = [text(2, 'n'), text(2, 'T'), int(1, 3)].flatMap((d) => bytes(1, d));
  const floatTensor = bytes(1, [...int(1, FLOAT), ...bytes(2, dims)]);
  const graph = [
    // The first of equal maxima wins, as in bunko's `ctc::reduce_rows`.
    node('ArgMax', [P], 'ctc.cls', [
      ...intAttr('axis', 2),
      ...intAttr('keepdims', 1),
      ...intAttr('select_last_index', 0)
    ]),
    node('Cast', ['ctc.cls'], 'ctc.clsf', intAttr('to', FLOAT)),
    node('ReduceMax', [P], 'ctc.conf', [...intsAttr('axes', 2), ...intAttr('keepdims', 1)]),
    node('Slice', [P, 'ctc.zero', 'ctc.one', 'ctc.axis'], 'ctc.blank'),
    node('Concat', ['ctc.clsf', 'ctc.conf', 'ctc.blank'], CTC_STEPS, intAttr('axis', 2)),
    constant('ctc.zero', 0),
    constant('ctc.one', 1),
    constant('ctc.axis', 2),
    bytes(12, [...text(1, CTC_STEPS), ...bytes(2, floatTensor)])
  ].flat();
  return bytes(7, graph);
}

/**
 * The recognizer file with the CTC reduction appended; fetch `CTC_STEPS` only.
 * Takes the buffer over where the browser can (`recognizer` is then empty), so
 * two copies of a 21 MB file are not alive at once.
 */
export function withCtcSteps(recognizer: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const extra = fragment();
  const size = recognizer.byteLength;
  const { buffer } = recognizer as { buffer: ArrayBuffer & { transfer?(n: number): ArrayBuffer } };
  let out: Uint8Array<ArrayBuffer>;
  if (typeof buffer.transfer === 'function' && buffer.byteLength === size) {
    out = new Uint8Array(buffer.transfer(size + extra.length));
  } else {
    out = new Uint8Array(size + extra.length);
    out.set(recognizer);
  }
  out.set(extra, size);
  return out;
}

/** `[n, T, 3]` steps as the page reader's three arrays. */
export function unpackCtcSteps(steps: Float32Array): {
  cls: Int32Array;
  conf: Float32Array;
  blank: Float32Array;
} {
  const count = steps.length / 3;
  const cls = new Int32Array(count);
  const conf = new Float32Array(count);
  const blank = new Float32Array(count);
  for (let i = 0, j = 0; i < count; i++, j += 3) {
    cls[i] = steps[j];
    conf[i] = steps[j + 1];
    blank[i] = steps[j + 2];
  }
  return { cls, conf, blank };
}
