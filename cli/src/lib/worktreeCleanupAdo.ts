import type { AdoClient, PullRequest } from "./ado.js";
import { ADO_PARALLEL, pool } from "./pool.js";

export interface BranchPr {
  id: number;
  status: string;
  /** the last commit of the source branch the pull request saw */
  sourceCommit?: string;
  /** id of who created the pull request */
  createdBy?: string;
}

type ListedPr = PullRequest & { creationDate?: string; createdBy?: { id?: string } };

/** The newest pull request per branch (any status), one request per branch; a failed read leaves the branch out. */
export async function findPullRequestsFull(client: AdoClient, branches: string[]): Promise<Map<string, BranchPr>> {
  const out = new Map<string, BranchPr>();
  // at most ADO_PARALLEL at a time: a folder with many worktrees does not burst one request per branch at once
  await pool([...new Set(branches)], ADO_PARALLEL, async (b) => {
    try {
      const prs = await client.list<ListedPr>(`${client.repoPath()}/pullrequests`, { "searchCriteria.sourceRefName": `refs/heads/${b}`, "searchCriteria.status": "all", $top: 10 });
      let newest = [...prs].sort((x, y) => String(y.creationDate ?? "").localeCompare(String(x.creationDate ?? "")) || y.pullRequestId - x.pullRequestId)[0];
      if (!newest) return;
      // a finished PR listed without its source commit: the PR itself has it (the deletes are decided on that commit)
      if (!newest.lastMergeSourceCommit && newest.status !== "active") newest = await client.get<ListedPr>(`${client.repoPath()}/pullrequests/${newest.pullRequestId}`).catch(() => newest);
      out.set(b, { id: newest.pullRequestId, status: newest.status, sourceCommit: newest.lastMergeSourceCommit?.commitId, createdBy: newest.createdBy?.id });
    } catch {
      /* no answer for this branch: the row just has no PR */
    }
  });
  return out;
}

/** Id and status only (worktree cleanup). */
export async function findPullRequests(client: AdoClient, branches: string[]): Promise<Map<string, { id: number; status: string }>> {
  return new Map([...(await findPullRequestsFull(client, branches))].map(([b, p]) => [b, { id: p.id, status: p.status }]));
}
