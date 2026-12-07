# Release script

Releases are created by `release.mjs`, a Node.js script without dependencies. It uses only Node.js built-in modules, `git` and `npm`. It replaces semantic-release and its plugins and keeps their behavior:

- The version is derived from conventional commits since the last release tag. The rules are in `config.json` (`feat` gives a minor release, `fix`, `perf`, `docs` and reverts give a patch release, breaking changes give a major release, `chore` gives no release).
- Release notes have the same format as the notes created by semantic-release. `release.test.mjs` checks the format.
- `CHANGELOG.md` with the notes of the release is added to the package.
- The package is published to npm with trusted publishing (OIDC) and provenance.
- A GitHub release with the notes and the package `.tgz` is created.
- Released PRs and the issues they close get a comment and the `released` label.
- If the release fails, an issue with the `release-failure` label is opened or updated. It is closed by the next successful release.

A breaking change is marked with `!` in the header (`feat!:`, `fix(api)!:`) or with a `BREAKING CHANGE:` footer. With `!` only, the subject is listed under "BREAKING CHANGES" in the notes. Use the footer to describe the change and the migration in more detail.

## Branches

| Branch           | npm dist-tag | Versions |
| ---------------- | ------------ | -------- |
| `main`           | `latest`     | any      |
| `next`           | `next`       | any      |
| `release/vN.x`   | `vN-lts`     | `N.x.x`  |
| `release/vN.M.x` | `vN-lts`     | `N.M.x`  |

The last release is the highest `vX.Y.Z` tag that is reachable from the branch and in its version range. Maintenance branches fail if a commit requires a release outside of their range.

## Workflow

`.github/workflows/release.yml` runs on pushes to the release branches in two jobs:

1. `build` installs dependencies, builds the package and runs `release.mjs prepare`. This sets the version in `dist/package.json`, writes `CHANGELOG.md` and packs the `.tgz`. The job has read-only permissions.
2. `publish` downloads the packed release and runs `release.mjs publish`. It does not install or run project code. It has the write permissions and the OIDC token for npm.

`publish` can be re-run. A version that is already on npm is not published again, an existing GitHub release is not created again, and PRs and issues that already have the release comment are skipped.

## Local use

```sh
npm run release:dry-run                                   # next version and notes for the current branch
node .github/release/release.mjs prepare --dry-run --branch main
npm run test:release
```
