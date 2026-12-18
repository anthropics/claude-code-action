// Types for GitHub GraphQL query responses

// GitHub's GraphQL `author`/`actor` fields resolve to null when the underlying
// account has been deleted (the "ghost" user). Any field typed as
// `GitHubAuthor | null` can therefore be null at runtime and must be guarded.
// `__typename` distinguishes an App/bot actor from a human. GraphQL's
// `Actor.login` returns the bare name for bots ("dependabot"), unlike REST which
// appends a suffix ("dependabot[bot]"), so the typename is the only reliable bot
// signal on this data. See `resolveActorName` in `utils/actor-filter.ts`.
export type GitHubAuthor = {
  login: string;
  name?: string;
  __typename?: string;
};

export type GitHubComment = {
  id: string;
  databaseId: string;
  body: string;
  bodyHTML?: string;
  author: GitHubAuthor | null;
  createdAt: string;
  updatedAt?: string;
  lastEditedAt?: string;
  isMinimized?: boolean;
};

export type GitHubReviewComment = GitHubComment & {
  path: string;
  line: number | null;
  // First line of the range a multi-line comment covers. line is the last
  // line of the range, and the only line of a single-line comment.
  startLine?: number | null;
  diffHunk?: string | null;
};

export type GitHubCommit = {
  oid: string;
  message: string;
  author: {
    name: string;
    email: string;
  };
};

export type GitHubFile = {
  path: string;
  additions: number;
  deletions: number;
  changeType: string;
};

export type GitHubReview = {
  id: string;
  databaseId: string;
  author: GitHubAuthor | null;
  body: string;
  bodyHTML?: string;
  state: string;
  submittedAt: string;
  updatedAt?: string;
  lastEditedAt?: string;
  comments: {
    nodes: GitHubReviewComment[];
  };
};

export type GitHubPullRequest = {
  title: string;
  body: string;
  bodyHTML?: string;
  author: GitHubAuthor | null;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  headRepository: {
    owner: {
      login: string;
    };
    name: string;
  } | null;
  createdAt: string;
  updatedAt?: string;
  lastEditedAt?: string;
  additions: number;
  deletions: number;
  state: string;
  labels: {
    nodes: Array<{
      name: string;
    }>;
  };
  commits: {
    totalCount: number;
    nodes: Array<{
      commit: GitHubCommit;
    }>;
  };
  // GitHub's GraphQL `files` field resolves to null when the PR's diff is too
  // large for GitHub to compute (very large PRs). `changedFiles` is also
  // misreported as 0 in that case, so the null must be guarded and treated as
  // "file list unavailable" rather than "no files changed".
  files: {
    nodes: GitHubFile[];
  } | null;
  comments: {
    nodes: GitHubComment[];
  };
  reviews: {
    nodes: GitHubReview[];
  };
};

export type GitHubIssue = {
  title: string;
  body: string;
  bodyHTML?: string;
  author: GitHubAuthor | null;
  createdAt: string;
  updatedAt?: string;
  lastEditedAt?: string;
  state: string;
  labels: {
    nodes: Array<{
      name: string;
    }>;
  };
  comments: {
    nodes: GitHubComment[];
  };
};

export type PullRequestQueryResponse = {
  repository: {
    pullRequest: GitHubPullRequest;
  };
};

export type IssueQueryResponse = {
  repository: {
    issue: GitHubIssue;
  };
};
