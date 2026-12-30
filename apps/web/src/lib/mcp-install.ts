/**
 * K-377: the ready command a person pastes into a terminal to add Studio's MCP server to Claude
 * Code with their personal key. Built in the browser at the moment the key is shown; nothing of
 * it is kept.
 */

/** The fixed name the server is added under; the remove command and the `/mcp` list use it. */
export const MCP_SERVER_NAME = 'jarqa-studio-mcp';

export const MCP_REMOVE_COMMAND = `claude mcp remove --scope user ${MCP_SERVER_NAME}`;

// The command is pasted into bash, zsh, PowerShell or cmd. Anything any of them could read as
// more than one plain word is refused rather than quoted: no command is shown at all.
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;
const SAFE_KEY = /^[A-Za-z0-9_-]{20,200}$/;

/**
 * K-379: the one line that installs the device bridge on a Mac. `installMac` is the full address
 * of the install script as the server gives it. The key is never part of this line: the script
 * asks for it. Null when there is no address or it is not plain enough to paste.
 */
export function bridgeInstallCommand(installMac: string | null): string | null {
  if (installMac === null || !SAFE_URL.test(installMac)) return null;
  return `/bin/zsh -c "$(curl -fsSL ${installMac})"`;
}

/**
 * Düzeltme 7: the same for Windows, pasted into Windows PowerShell. `installWindows` is the full
 * address of the Windows install script; no key in the line either.
 */
export function bridgeInstallCommandWindows(installWindows: string | null): string | null {
  if (installWindows === null || !SAFE_URL.test(installWindows)) return null;
  return `irm ${installWindows} | iex`;
}

/**
 * One line for a first key. Two lines for a renewed one: the name is already taken in the
 * person's Claude configuration and `claude mcp add` stops on it, so the old entry is removed
 * first. The lines are never joined with `;` or `&&` (cmd and older PowerShell differ).
 * `--header` stays last: it takes several values and would swallow what follows.
 * Null when there is no address, or the address or the key is not plain enough to paste.
 */
export function mcpInstallCommand(input: {
  url: string | null;
  key: string;
  renewed: boolean;
}): string | null {
  const { url, key, renewed } = input;
  if (url === null || !SAFE_URL.test(url) || !SAFE_KEY.test(key)) return null;
  const add = `claude mcp add --scope user --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: Bearer ${key}"`;
  return renewed ? `${MCP_REMOVE_COMMAND}\n${add}` : add;
}
