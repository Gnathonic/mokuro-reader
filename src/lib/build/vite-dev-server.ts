/**
 * Is this process Vite's dev server? Read off the command line (`process.argv`),
 * for `vite.config.ts`: SvelteKit takes its options before Vite tells a plugin
 * the command.
 *
 * The script has to be Vite's own, not merely lack a subcommand: SvelteKit loads
 * the same configuration again after a build, in processes of its own, and what
 * only the dev server may have must not reach a build that way. In doubt, no.
 */
export function isViteDevServer(argv: readonly string[]): boolean {
  const script = argv[1]?.split(/[\\/]/).pop();
  if (script !== 'vite' && script !== 'vite.js') return false;
  const args = argv.slice(2);
  if (args.some((arg) => ['build', 'preview', 'optimize'].includes(arg))) return false;
  const [command] = args;
  return command === undefined || command.startsWith('-') || ['dev', 'serve'].includes(command);
}
