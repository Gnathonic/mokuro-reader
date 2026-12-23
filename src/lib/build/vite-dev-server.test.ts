import { describe, expect, it } from 'vitest';
import { isViteDevServer } from './vite-dev-server';

const BIN = '/repo/node_modules/.bin/vite';
const argv = (...args: string[]) => ['/usr/bin/node', ...args];

describe('isViteDevServer', () => {
  it.each([
    ['npm run dev', argv(BIN, 'dev', '--port', '5173')],
    ['the script by its path', argv('node_modules/vite/bin/vite.js', 'dev')],
    ['a Windows path', argv('C:\\repo\\node_modules\\vite\\bin\\vite.js')],
    ['bare vite', argv(BIN)],
    ['bare vite with options', argv(BIN, '--host', '--port', '5180')],
    ['the serve alias', argv(BIN, 'serve')]
  ])('%s', (_, args) => {
    expect(isViteDevServer(args)).toBe(true);
  });

  it.each([
    ['a build', argv(BIN, 'build')],
    ['a build after its options', argv(BIN, '--mode', 'test', 'build')],
    ['preview', argv(BIN, 'preview', '--port', '4173')],
    // SvelteKit loads this configuration again in processes of its own after a build.
    ['a script SvelteKit forks', argv('/repo/node_modules/@sveltejs/kit/src/utils/fork.js')],
    ['a worker thread with no script', argv()],
    ['vitest', argv('/repo/node_modules/.bin/vitest')],
    ['svelte-check', argv('/repo/node_modules/.bin/svelte-check', '--tsconfig', './tsconfig.json')]
  ])('not %s', (_, args) => {
    expect(isViteDevServer(args)).toBe(false);
  });
});
