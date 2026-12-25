// Runs the shell script of .github/workflows/pr-target-close.yml against a
// stand-in `gh` that keeps pull requests and comments in files: the workflow
// itself only ever runs from the default branch, so nothing else would notice a
// mistake before it is live.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = 'owner/reader';
const workflow = readFileSync('.github/workflows/pr-target-close.yml', 'utf8');
const script = workflow
  .slice(workflow.indexOf('        run: |\n') + '        run: |\n'.length)
  .split('\n')
  .map((line) => line.slice(10))
  .join('\n');

const hasTools = ['bash', 'jq'].every((tool) => spawnSync(tool, ['--version']).status === 0);

type Pull = ReturnType<typeof pull>;
type State = {
  pulls: Pull[];
  /** What a pull request turns into between the listing and the second look. */
  later?: Record<number, Partial<Pull>>;
  comments: Record<number, { user: { login: string }; body: string }[]>;
  /** `METHOD path` prefixes that answer with an API error. */
  fail?: string[];
  calls: string[];
};

function pull(
  number: number,
  head: { repo: string | null; ref: string; owner?: string },
  over: { base?: string; login?: string } = {}
) {
  return {
    number,
    state: 'open',
    base: { ref: over.base ?? 'main' },
    head: {
      ref: head.ref,
      user: { login: head.owner ?? head.repo?.split('/')[0] ?? 'gone' },
      repo: head.repo === null ? null : { full_name: head.repo }
    },
    user: { login: over.login ?? 'someone' }
  };
}

// One pull request or comment per page, so a script that reads only the first
// page of a list fails here.
const GH = `#!${process.execPath}
const fs = require('fs');
const file = process.env.GH_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
if (args.shift() !== 'api') process.exit(9);
let method = 'GET', path, input = false, paginate = false; const fields = {};
while (args.length) {
  const a = args.shift();
  if (a === '--paginate') paginate = true;
  else if (a === '-X') method = args.shift();
  else if (a === '-f') { const f = args.shift(); fields[f.split('=')[0]] = f.slice(f.indexOf('=') + 1); }
  else if (a === '--input') { args.shift(); input = true; method = 'POST'; }
  else path = a;
}
s.calls.push(method + ' ' + path);
const save = () => fs.writeFileSync(file, JSON.stringify(s));
if (s.fail?.some((f) => (method + ' ' + path).startsWith(f))) { save(); process.exit(1); }
const pages = (list) => (paginate ? list : list.slice(0, 1)).map((x) => JSON.stringify([x])).join('') || '[]';
let m;
if ((m = /^repos\\/owner\\/reader\\/pulls\\?state=open&base=main&per_page=100$/.exec(path)))
  process.stdout.write(pages(s.pulls.filter((p) => p.state === 'open' && p.base.ref === 'main')));
else if ((m = /^repos\\/owner\\/reader\\/pulls\\/(\\d+)$/.exec(path))) {
  const p = s.pulls.find((p) => p.number === +m[1]);
  if (method === 'PATCH') Object.assign(p, fields);
  else Object.assign(p, s.later?.[p.number]);
  process.stdout.write(JSON.stringify(p));
} else if ((m = /^repos\\/owner\\/reader\\/issues\\/(\\d+)\\/comments/.exec(path))) {
  const list = (s.comments[m[1]] ??= []);
  if (method === 'POST') {
    list.push({ user: { login: 'github-actions[bot]' }, body: JSON.parse(fs.readFileSync(0, 'utf8')).body });
  } else process.stdout.write(pages(list));
} else process.exit(8);
save();
`;

describe.skipIf(!hasTools && !process.env.CI)('pr-target-close.yml', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr-target-close-'));
    writeFileSync(join(dir, 'gh'), GH);
    chmodSync(join(dir, 'gh'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(state: Omit<State, 'calls' | 'comments'> & Partial<State>) {
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify({ comments: {}, ...state, calls: [] }));
    const result = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        GH_STATE: file,
        REPO
      }
    });
    const after = JSON.parse(readFileSync(file, 'utf8')) as State;
    const closed = after.pulls.filter((p) => p.state === 'closed').map((p) => p.number);
    return { ...result, after, closed };
  }

  it('closes everything to main that is not from this repository’s develop', () => {
    const { closed, status, after } = run({
      pulls: [
        pull(1, { repo: REPO, ref: 'feature/one' }),
        pull(2, { repo: REPO, ref: 'develop' }),
        pull(3, { repo: 'fan/reader', ref: 'develop' }),
        pull(4, { repo: 'fan/reader', ref: 'fix' }),
        pull(5, { repo: null, ref: 'fix' }),
        pull(6, { repo: REPO, ref: 'hotfix/now' }),
        pull(7, { repo: REPO, ref: 'dependabot/npm/x' }, { login: 'dependabot[bot]' }),
        pull(8, { repo: 'fan/reader', ref: 'dependabot/npm/x' }, { login: 'dependabot' }),
        pull(9, { repo: 'fan/reader', ref: 'fix' }, { base: 'develop' })
      ]
    });
    expect(status).toBe(0);
    expect(closed).toEqual([1, 3, 4, 5, 6, 8]);
    expect(
      Object.keys(after.comments).filter((n) => after.comments[Number(n)].length === 1)
    ).toEqual(['1', '3', '4', '5', '6', '8']);
  });

  it('explains it, with a link that opens the same branch against develop', () => {
    const { after } = run({
      pulls: [
        pull(4, { repo: 'fan/reader', ref: 'fix/日本 (1)](x)' }),
        pull(5, { repo: null, ref: 'x' })
      ]
    });
    expect(after.comments[4][0].body).toContain('Pull requests go to the `develop` branch.');
    expect(after.comments[4][0].body).toContain(
      '[open it against develop](https://github.com/owner/reader/compare/develop...fan:fix/%E6%97%A5%E6%9C%AC%20%281%29%5D%28x%29?expand=1).'
    );
    // The fork is gone: nothing to link to.
    expect(after.comments[5][0].body).toContain('The fork it came from is gone.');
    expect(after.comments[5][0].body).not.toMatch(/https:|still on your branch/);
  });

  it('comments once, also when the pull request was reopened', () => {
    const first = run({ pulls: [pull(4, { repo: 'fan/reader', ref: 'fix' })] });
    const comments = {
      4: [{ user: { login: 'someone' }, body: 'why?' }, ...first.after.comments[4]]
    };
    const again = run({ pulls: [pull(4, { repo: 'fan/reader', ref: 'fix' })], comments });
    expect(again.closed).toEqual([4]);
    expect(again.after.comments[4]).toHaveLength(2);
  });

  it('a contributor’s copy of the marker does not silence the comment', () => {
    const comments = { 4: [{ user: { login: 'fan' }, body: '<!-- pr-target-close -->' }] };
    const { after } = run({ pulls: [pull(4, { repo: 'fan/reader', ref: 'fix' })], comments });
    expect(after.comments[4]).toHaveLength(2);
  });

  it('leaves one alone that was re-targeted after the list was made', () => {
    const { closed, after } = run({
      pulls: [pull(4, { repo: 'fan/reader', ref: 'fix' })],
      later: { 4: { base: { ref: 'develop' } } }
    });
    expect(closed).toEqual([]);
    expect(after.comments).toEqual({});
  });

  it('says nothing on one that was closed after the list was made', () => {
    const { after } = run({
      pulls: [pull(4, { repo: 'fan/reader', ref: 'fix' })],
      later: { 4: { state: 'closed' } }
    });
    expect(after.comments).toEqual({});
  });

  it.each([
    ['the second look', 'GET repos/owner/reader/pulls/4', 0],
    ['reading the comments', 'GET repos/owner/reader/issues/4/comments', 0],
    ['the comment', 'POST repos/owner/reader/issues/4/comments', 0],
    ['closing', 'PATCH repos/owner/reader/pulls/4', 1]
  ])('when %s fails: reports it, stays open, and goes on with the others', (_, call, comments) => {
    const { closed, status, stdout, after } = run({
      pulls: [
        pull(4, { repo: 'fan/reader', ref: 'fix' }),
        pull(6, { repo: 'fan/reader', ref: 'fix2' })
      ],
      fail: [call]
    });
    expect(closed).toEqual([6]);
    expect(status).toBe(1);
    expect(stdout).toContain('::error::Could not close #4');
    expect(stdout).not.toContain('#4: closed');
    expect(after.comments[4] ?? []).toHaveLength(comments);
  });

  it('a list that cannot be read fails the run', () => {
    const { status } = run({ pulls: [], fail: ['GET repos/owner/reader/pulls?'] });
    expect(status).not.toBe(0);
  });

  it('does nothing when no pull request to main is open', () => {
    const { status, after } = run({ pulls: [] });
    expect(status).toBe(0);
    expect(after.calls).toHaveLength(1);
  });
});
