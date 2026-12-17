/** `https://huggingface.co/<repoId>/resolve/<revision>/<fileName>` — the stable HF Hub direct-download URL shape. Pure string building, no network; callers pass their pinned revision constant. */
export function buildHfResolveUrl(repoId: string, fileName: string, revision: string): string {
  return `https://huggingface.co/${repoId}/resolve/${revision}/${fileName}`;
}
