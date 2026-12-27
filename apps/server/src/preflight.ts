/**
 * Imported first by main.ts, before anything from node_modules is evaluated.
 *
 * The server runs its TypeScript sources directly (Node type stripping, no build step).
 * Node refuses to strip types below node_modules, so workspace packages must resolve
 * through their symlinks to the real `packages/*` directories, and pnpm's layout needs
 * symlinks resolved as well. `--preserve-symlinks` breaks both with a cryptic module error.
 */
const flags = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ');
if (flags.includes('--preserve-symlinks') || process.env.NODE_PRESERVE_SYMLINKS === '1') {
  process.stderr.write(
    '\n[jarqa-studio] Node is running with --preserve-symlinks (flag, NODE_OPTIONS or ' +
      'NODE_PRESERVE_SYMLINKS). JARQA Studio cannot start that way; remove it and retry.\n\n',
  );
  process.exit(1);
}
