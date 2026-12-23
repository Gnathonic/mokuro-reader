#!/usr/bin/env node
// Moves a branch's own CLAUDE.md edits into the split layout.
//
// The subsystem sections of CLAUDE.md were moved, verbatim, into
// docs/agents/*.md, and CLAUDE.md kept the cross-cutting rules plus an index
// of those files. A branch cut before the move still edits the sections in
// CLAUDE.md, so merging develop conflicts there. On such a branch:
//
//   git merge origin/develop           # CLAUDE.md conflicts
//   git checkout --theirs CLAUDE.md    # take the split layout
//   node scripts/port-claude-md-diff.mjs
//   git add CLAUDE.md docs/agents && git commit
//
// It reads the branch's CLAUDE.md edits (`git diff <base> <branch> -- CLAUDE.md`)
// and applies each hunk to the ONE file whose text holds the hunk's context:
// the sections moved unchanged, so the context still matches. A hunk no file
// takes (the lines changed on develop too, or it spans two sections) and a
// hunk two files would take are printed, for a port by hand.
//
// Options:
//   --check          report where each hunk would go, change nothing
//   --base <rev>     the commit the branch's edits are measured from
//                    (default: the merge base of the merge in progress)
//   --branch <rev>   the commit carrying the edits (default: HEAD)
//
// Exit code 1 when a hunk was left for a hand port.

import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const check = args.includes('--check');
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

function git(gitArgs, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (allowFailure) return null;
    throw error;
  }
}

const root = git(['rev-parse', '--show-toplevel']).trim();
process.chdir(root);

const branch = option('--branch') ?? 'HEAD';
let base = option('--base');
if (!base) {
  const mergeHead = git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
    allowFailure: true
  });
  if (!mergeHead) {
    console.error(
      'No merge in progress. Run this while the merge of develop is still open, or name the\n' +
        "commit the branch's CLAUDE.md edits start from: --base <rev> [--branch <rev>]."
    );
    process.exit(2);
  }
  base = git(['merge-base', 'HEAD', mergeHead.trim()]).trim();
}

const diff = git(['diff', '--no-color', '-U3', base, branch, '--', 'CLAUDE.md']);
const lines = diff.split('\n');
const hunks = [];
for (const line of lines) {
  if (line.startsWith('@@')) hunks.push([line]);
  else if (hunks.length > 0 && line !== '') hunks[hunks.length - 1].push(line);
  else if (hunks.length > 0 && line === '') hunks[hunks.length - 1].push(line);
}
// `split('\n')` leaves one empty string after the diff's final newline.
if (hunks.length > 0 && hunks[hunks.length - 1].at(-1) === '') hunks[hunks.length - 1].pop();

if (hunks.length === 0) {
  console.log(`No CLAUDE.md edits between ${base.slice(0, 10)} and ${branch}.`);
  process.exit(0);
}

const targets = [
  'CLAUDE.md',
  ...readdirSync('docs/agents')
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => `docs/agents/${name}`)
];

const scratch = mkdtempSync(join(tmpdir(), 'port-claude-md-'));
const patchFile = join(scratch, 'hunk.patch');

function applies(target, hunk, { write }) {
  writeFileSync(patchFile, `--- a/${target}\n+++ b/${target}\n${hunk.join('\n')}\n`);
  const applyArgs = ['apply', '--recount', ...(write ? [] : ['--check']), patchFile];
  return git(applyArgs, { allowFailure: true }) !== null;
}

let leftOver = 0;
for (const [index, hunk] of hunks.entries()) {
  const label = `hunk ${index + 1}/${hunks.length} (${hunk[0].replace(/^(@@[^@]*@@).*$/, '$1')})`;
  const takers = targets.filter((target) => applies(target, hunk, { write: false }));
  if (takers.length === 1) {
    if (!check) applies(takers[0], hunk, { write: true });
    console.log(`${check ? 'would apply' : 'applied'}  ${label} -> ${takers[0]}`);
    continue;
  }
  leftOver++;
  console.log(
    takers.length === 0
      ? `BY HAND  ${label}: no file holds its context`
      : `BY HAND  ${label}: ${takers.join(' and ')} both hold its context`
  );
  console.log(hunk.map((line) => `    ${line}`).join('\n'));
}

rmSync(scratch, { recursive: true, force: true });
if (leftOver > 0) {
  console.log(`\n${leftOver} hunk(s) left for a hand port.`);
  process.exit(1);
}
