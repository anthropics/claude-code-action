// GraphQL queries for GitHub data
//
// Comments and reviews come oldest first, so `last` keeps the newest ones when there
// are more than fit in one page.

export const PR_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        title
        body
        bodyHTML
        author {
          __typename
          login
        }
        baseRefName
        headRefName
        headRefOid
        isCrossRepository
        headRepository {
          owner {
            login
          }
          name
        }
        createdAt
        updatedAt
        lastEditedAt
        additions
        deletions
        state
        labels(first: 100) {
          nodes {
            name
          }
        }
        commits(first: 100) {
          totalCount
          nodes {
            commit {
              oid
              message
              author {
                name
                email
              }
            }
          }
        }
        files(first: 100) {
          nodes {
            path
            additions
            deletions
            changeType
          }
        }
        comments(last: 100) {
          nodes {
            id
            databaseId
            body
            bodyHTML
            author {
              __typename
              login
            }
            createdAt
            updatedAt
            lastEditedAt
            isMinimized
          }
        }
        reviews(last: 100) {
          nodes {
            id
            databaseId
            author {
              __typename
              login
            }
            body
            bodyHTML
            state
            submittedAt
            updatedAt
            lastEditedAt
            comments(first: 100) {
              nodes {
                id
                databaseId
                body
                bodyHTML
                path
                line
                diffHunk
                author {
                  __typename
                  login
                }
                createdAt
                updatedAt
                lastEditedAt
                isMinimized
              }
            }
          }
        }
      }
    }
  }
`;

export const ISSUE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        title
        body
        bodyHTML
        author {
          __typename
          login
        }
        createdAt
        updatedAt
        lastEditedAt
        state
        labels(first: 100) {
          nodes {
            name
          }
        }
        comments(last: 100) {
          nodes {
            id
            databaseId
            body
            bodyHTML
            author {
              __typename
              login
            }
            createdAt
            updatedAt
            lastEditedAt
            isMinimized
          }
        }
      }
    }
  }
`;

export const USER_QUERY = `
  query($login: String!) {
    user(login: $login) {
      name
    }
  }
`;
