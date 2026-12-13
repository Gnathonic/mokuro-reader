/**
 * The in-browser OCR fetches exactly the files bunko's server runs: the
 * revision, paths, sizes and hashes in `models.ts` are a copy of bunko's
 * `crates/bunko-ocr/src/models.rs`, checked here against a bunko checkout
 * (skipped without one, like the other contract tests).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contractDir } from '#lib/interop/contract.js';
import { PPOCR_FILES, PPOCR_REPO, PPOCR_REVISION } from './models';

// Bunko's SOURCE, not its interop contract: a checkout named by BUNKO_REPO is
// read as it is, whatever contract files it has.
const contract = process.env.BUNKO_REPO ? null : contractDir();
const root = process.env.BUNKO_REPO ?? (contract ? resolve(contract, '..', '..') : null);
const modelsRs = root ? join(root, 'crates/bunko-ocr/src/models.rs') : null;
const source = modelsRs && existsSync(modelsRs) ? readFileSync(modelsRs, 'utf8') : null;

describe.skipIf(!source)('the in-browser OCR models are bunko’s', () => {
  it('names bunko’s repo and revision', () => {
    expect(source).toContain(`pub const PPOCR_REPO: &str = "${PPOCR_REPO}";`);
    expect(source).toContain(`pub const PPOCR_REVISION: &str = "${PPOCR_REVISION}";`);
  });

  it.each(PPOCR_FILES)('$path has bunko’s hash and size', (file) => {
    // `ppocr(ID, "<path>", "<stored>", "<role>", "<sha256>", <size>)` in bunko's manifest.
    const at = source!.indexOf(`"${file.path}"`);
    expect(at, file.path).toBeGreaterThan(-1);
    const entry = source!.slice(at, source!.indexOf(')', at));
    expect(entry).toContain(`"${file.sha256}"`);
    expect(entry.replace(/_/g, '')).toContain(String(file.size));
  });
});

const releaseRs = root ? join(root, 'crates/bunko-ocr/src/models_release.rs') : null;
const release = releaseRs && existsSync(releaseRs) ? readFileSync(releaseRs, 'utf8') : null;

describe.skipIf(!release)('mirrors serve bunko’s release names', () => {
  it.each(PPOCR_FILES)('$name', (file) => {
    expect(release).toContain(`"${file.name}"`);
  });
});

describe.skipIf(!root)('the prebuilt bunko-web package', () => {
  it('ships bunko’s ctc-steps graph', () => {
    const theirs = join(root!, 'crates/bunko-web/assets/ctc-steps.onnx');
    if (!existsSync(theirs)) return; // a bunko from before the in-browser OCR
    const ours = join(__dirname, 'bunko-web', 'ctc-steps.onnx');
    expect(readFileSync(ours).equals(readFileSync(theirs))).toBe(true);
  });
});
