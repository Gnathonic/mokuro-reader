import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CTC_STEPS, unpackCtcSteps, withCtcSteps } from './ctc-fragment';

describe('the CTC reduction appended to the recognizer', () => {
  it('keeps the pinned model bytes and appends a fragment', () => {
    const model = new Uint8Array([1, 2, 3, 4]);
    const out = withCtcSteps(model);
    expect([...out.subarray(0, 4)]).toEqual([1, 2, 3, 4]);
    expect(new TextDecoder('latin1').decode(out)).toContain(CTC_STEPS);
  });

  it('gives the same bytes for a view into a larger buffer', () => {
    const view = new Uint8Array([9, 1, 2, 3, 4, 9]).subarray(1, 5);
    expect(withCtcSteps(view)).toEqual(withCtcSteps(new Uint8Array([1, 2, 3, 4])));
    expect(view.byteLength).toBe(4);
  });

  it('is the fragment that was checked with the onnx tools', () => {
    // Parsed equal to a graph built with onnx.helper, accepted by
    // onnx.checker behind the real recognizer, and answering bit for bit what
    // the separate cls/conf/blank graph answered. A change here needs that again.
    const fragment = withCtcSteps(new Uint8Array(0));
    expect(createHash('sha256').update(fragment).digest('hex')).toBe(
      'ad2b995b2336354205eda229848ed3b79a7efd877a1a55ea6aee08d8acfa13b1'
    );
  });

  it('unpacks class numbers exactly', () => {
    const steps = new Float32Array([19054, 0.5, 0.25, 0, 0.9, 0.9]);
    expect(unpackCtcSteps(steps)).toEqual({
      cls: new Int32Array([19054, 0]),
      conf: new Float32Array([0.5, 0.9]),
      blank: new Float32Array([0.25, 0.9])
    });
  });
});
