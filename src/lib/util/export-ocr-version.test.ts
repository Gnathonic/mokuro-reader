import { describe, expect, it } from 'vitest';
import type { Page } from '#lib/types/index.js';
import { exportMokuroVersion } from './export-ocr-version';

const page = (lines: string[], version = ''): Page => ({
  version,
  img_width: 10,
  img_height: 10,
  img_path: 'p.png',
  blocks: lines.length
    ? [{ box: [0, 0, 1, 1], vertical: true, font_size: 10, lines_coords: [], lines }]
    : []
});

describe('exportMokuroVersion', () => {
  it('keeps a volume’s own version', () => {
    expect(exportMokuroVersion({ mokuro_version: '0.2.1' }, [page([])])).toBe('0.2.1');
  });

  it('exports nothing for an image-only volume without text', () => {
    expect(exportMokuroVersion({ mokuro_version: '' }, [page([]), page([])])).toBeNull();
    expect(exportMokuroVersion({ mokuro_version: '' }, null)).toBeNull();
  });

  it('names the pages’ version, else the maker’s, else bunko’s format version', () => {
    expect(exportMokuroVersion({ mokuro_version: '' }, [page([]), page(['あ'], '0.2.5')])).toBe(
      '0.2.5'
    );
    expect(
      exportMokuroVersion({ mokuro_version: '', ocr_maker: { mokuro_version: '0.2.4' } }, [
        page(['あ'])
      ])
    ).toBe('0.2.4');
    expect(exportMokuroVersion({ mokuro_version: ' ' }, [page(['あ'])])).toBe('0.2.5');
  });
});
