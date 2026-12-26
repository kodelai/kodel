/** The pairing code a `#pair=<code>` link carries, if the hash is one. */
export function pairCodeOf(hash: string): string | undefined {
  return /^#pair=([A-Za-z0-9_-]+)$/.exec(hash)?.[1];
}

/**
 * The link that pairs one more device: the node's web address with the code in its hash, as `kodel web pair` prints
 * it. A browser opens it; the desktop app takes it pasted whole. No link when the address is not a web one (the
 * desktop app's own page on this machine's node): then the code alone is shown.
 */
export function pairLinkOf(address: string | undefined, code: string): string | undefined {
  if (address === undefined || !/^https?:\/\/[^/#?\s]+/.test(address)) return undefined;
  return `${new URL(address).origin}/#pair=${code}`;
}
