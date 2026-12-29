---
title: Pull request previews
description: Give every pull or merge request its own preview URL, a comment that updates on each push, and optional branch databases.
---

With pull request previews on, every pull request (GitHub, Gitea, Forgejo) or merge request (GitLab) against your project's repository gets its own preview. Yoal builds the pull request's head commit, deploys it next to production without touching it, comments the preview URL on the pull request, and removes everything when the pull request is closed or merged.

Previews need a [git source](/deploying/git-builds) on the project, and the repository's events must arrive through [Yoal's GitHub App](/deploying/github) or a [GitLab, Gitea or Forgejo connection](/deploying/git-providers). A hand-made project webhook only delivers pushes.

## Turn previews on

Open **Projects → my-site → Pull requests** and choose **Edit**:

| Setting | What it does |
| --- | --- |
| Preview pull requests | Off by default. When on, opening, pushing to or reopening a pull request builds a preview. |
| Build pull requests from forks | Off by default. A fork's code is untrusted: it is built without the project's variables or secrets and never gets a branch database. |
| Build bot pull requests | Off by default. Pull requests from Dependabot, Renovate and other bot accounts are skipped. |
| Watch paths | Optional path patterns, one per line, in the same syntax as pipeline `paths` (`site/**`, `!site/**/*.md`). A pull request that changes none of them skips the build and keeps its current preview. |
| Branch databases | Process and container apps only. Gives each preview a copy of the project's databases. |
| Branch databases at once | The most branch databases this project may hold across its open previews. Default 3. |
| Idle stop | Process apps only. Seconds without a request before a preview stops; the next request starts it again. Default 900; 0 keeps previews running. |

Or over the API:

```sh
curl -X PATCH https://control.example.com/api/v1/projects/my-site/previews/settings \
  -H "authorization: Bearer $YOAL_TOKEN" -H 'content-type: application/json' \
  -d '{ "enabled": true, "watchPaths": ["site/**"] }'
```

## What a preview is

- **Static sites** deploy into an environment named `pr-<n>`, served at `my-site--pr-<n>.<your content domain>`. It uses the project's preview access, so it is not public unless your previews are.
- **Process and container apps** deploy into a separate preview app named `my-site-pr-<n>`, so the running app is never replaced. It runs your app's configuration with one copy, the project's plain variables (not for forks), and none of its secrets. It is listed under the project's **Pull requests** tab, not in the project list.
- **Functions and compose stacks** are not previewed yet. The pull request gets a comment saying so.

A process-app preview stops when idle and starts on the next request. Container previews run until the pull request closes, because idle stop is only for process apps. Static previews cost nothing while idle.

## On the pull request

Yoal reports three things, and updates them on every push:

- **One comment** with the state, the preview URL, the commit and any branch databases. It is edited in place, never repeated.
- **A commit status** `yoal-preview/my-site`: pending, then success or failure. A fork or bot pull request that is not previewed gets no failing status.
- **A deployment** `my-site-pr-<n>` on GitHub and GitLab, with the preview URL. Older ones are marked inactive.

On GitHub the comment needs the App's *Pull requests: write* permission. Installations made before previews existed show it as a missing permission in **Settings → GitHub & Git**; accept the new permission on GitHub to get comments. Statuses and deployments work either way.

## Branch databases

When **Branch databases** is on, the first build of a trusted pull request also copies every database attached to the project into a new database named `<database>-pr-<n>`, and attaches it to the preview app with the same variable names (for example `DATABASE_URL`). The copy comes from the database's [point-in-time recovery](/data/backups-and-pitr) window when it has one, otherwise from its latest completed backup.

The preview is refused, with the reason in the comment, when:

- the project already holds its limit of branch databases (close a pull request or raise the limit),
- the organisation's database quota is full, or
- a database has no backup or PITR window yet (take a backup first).

Branch databases are deleted when the pull request closes.

## Closing and removing

Closing or merging the pull request removes the preview: its deployments, environment or preview app, routes and branch databases. The pull request stays in the list as closed.

To remove a preview by hand, use the bin icon on the **Pull requests** tab, or `DELETE /api/v1/projects/my-site/previews/<n>`. The next push to the pull request builds it again.

A project with open previews cannot move to another organisation. Remove its previews first.
