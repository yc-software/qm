export interface SkillDraft {
  name: string;
  description: string;
  body: string;
  scopeId: string;
}

export function reviewMatches(review: SkillDraft | null, draft: SkillDraft): boolean {
  return (
    review?.name === draft.name &&
    review.description === draft.description &&
    review.body === draft.body &&
    review.scopeId === draft.scopeId
  );
}

export function isSharedSkillScope(scopeId?: string): boolean {
  return Boolean(scopeId && !scopeId.startsWith("personal:"));
}

export function shouldBlockRepeatedPublishClick(reviewed: boolean, clickCount: number): boolean {
  return reviewed && clickCount > 1;
}
