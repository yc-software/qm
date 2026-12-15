const unquote = (quoted: string | undefined): string | undefined => quoted?.replaceAll(`'\\''`, "'");

export const probedCommand = (command: string): string => {
  const probed = unquote(/\(eval '([^]*?)'\)\n__qm_rc=/.exec(command)?.[1]) ?? command;
  return unquote(/\nprintf '%s' '([^]*?)' > "\$P\/cmd"/.exec(probed)?.[1]) ?? probed;
};
