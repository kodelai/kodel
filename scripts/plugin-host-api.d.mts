export const HOST_FILE: string;
export const BEGIN: string;
export const END: string;
/** The block of the plugin api's helpers the host script should carry, marks included. */
export function expectedBlock(): string;
/** The block the host script carries now, marks included. */
export function currentBlock(hostText?: string): string;
