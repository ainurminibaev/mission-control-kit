/** Тред из пути worktree BB: `…/worktrees/<thr_id>-<n>/<repo>`. */
export function threadFromWorkspace(workspace: string): string | null {
  return /\/worktrees\/(thr_[a-z0-9]+)-\d+(?:\/|$)/u.exec(workspace.replaceAll('\\', '/'))?.[1] ?? null;
}
