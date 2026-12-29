export const SHELL_ARG_MAX_BYTES = 128 * 1024;

export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
