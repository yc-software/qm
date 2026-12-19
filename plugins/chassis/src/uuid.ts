const HEX = "0123456789abcdef";

export function isUuid(id: string): boolean {
  return (
    id.length === 36 &&
    [...id.toLowerCase()].every((ch, i) => ([8, 13, 18, 23].includes(i) ? ch === "-" : HEX.includes(ch)))
  );
}
