export const PERSONAL_TOKEN_PREFIX = "qm_pat_";

export function personalTokenOf(authorization: string | undefined): string | null {
  const scheme = `Bearer ${PERSONAL_TOKEN_PREFIX}`;
  return authorization?.startsWith(scheme) ? authorization.slice(scheme.length) : null;
}
