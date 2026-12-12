import { describe, expect, it } from 'vitest';
import { planVolumeEntries } from '../archive-extraction';

const plan = (names: string[], volumes: { id: string; pathPrefix: string }[]) =>
  Object.fromEntries(
    [...planVolumeEntries(names, volumes)].map(([id, pages]) => [id, Object.fromEntries(pages)])
  );

describe('planVolumeEntries', () => {
  it('gives each volume the images under its prefix, keyed by their path inside it', () => {
    expect(
      plan(
        ['A/001.jpg', 'A/extras/002.png', 'B/001.jpg', 'A.mokuro', 'B.mokuro', 'notes.txt'],
        [
          { id: 'a', pathPrefix: 'A' },
          { id: 'b', pathPrefix: 'B' }
        ]
      )
    ).toEqual({
      a: { 'A/001.jpg': '001.jpg', 'A/extras/002.png': 'extras/002.png' },
      b: { 'B/001.jpg': '001.jpg' }
    });
  });

  it('gives a root volume only the images at the root', () => {
    expect(
      plan(['001.jpg', '002.jpg', 'Other/001.jpg'], [{ id: 'root', pathPrefix: '.' }])
    ).toEqual({ root: { '001.jpg': '001.jpg', '002.jpg': '002.jpg' } });
  });

  it('prefers the volume folder over the root volume', () => {
    expect(
      plan(
        ['cover.jpg', 'A/001.jpg'],
        [
          { id: 'root', pathPrefix: '' },
          { id: 'a', pathPrefix: 'A' }
        ]
      )
    ).toEqual({ root: { 'cover.jpg': 'cover.jpg' }, a: { 'A/001.jpg': '001.jpg' } });
  });

  it('never makes a page of a system file or of the volume’s own thumbnail sidecar', () => {
    expect(
      plan(
        [
          'A/001.jpg',
          'A/A.webp',
          'A/._001.jpg',
          '__MACOSX/A/001.jpg',
          'A/Thumbs.db',
          'A/.DS_Store'
        ],
        [{ id: 'a', pathPrefix: 'A' }]
      )
    ).toEqual({ a: { 'A/001.jpg': '001.jpg' } });
  });

  it('keeps a volume with no pages in the plan, empty', () => {
    expect(plan(['A.mokuro'], [{ id: 'a', pathPrefix: 'A' }])).toEqual({ a: {} });
  });

  it('does not take a neighbour whose name merely starts the same', () => {
    expect(plan(['A/001.jpg', 'A2/001.jpg'], [{ id: 'a', pathPrefix: 'A' }])).toEqual({
      a: { 'A/001.jpg': '001.jpg' }
    });
  });
});
