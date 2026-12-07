// End-to-end tests of the release CLI. `prepare` runs against temporary git
// repositories. `publish` and `report-failure` run against a local fake GitHub API
// and a fake `npm` executable, so no request leaves the machine.
//
// Run with: node --test .github/release/release.cli.test.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./release.mjs", import.meta.url));
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Environment without the variables of the CI run executing the tests.
function cleanEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("GITHUB_") &&
        !key.startsWith("RUNNER_") &&
        !key.startsWith("NPM_CONFIG_")
    )
  );
  return {
    ...env,
    GITHUB_REPOSITORY: "test-owner/test-repo",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  };
}

function runCli(args, { cwd, env = {} }) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { cwd, env: cleanEnv(env), encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr })
    );
  });
}

function readOutputs(file) {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/s).slice(0, 2))
  );
}

/** Creates a git repository with a package in `dist/`. */
function createRepo() {
  const dir = tempDir("release-repo-");
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, env: cleanEnv(), encoding: "utf8" });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(dir, "dist"));
  writeFileSync(
    path.join(dir, "dist", "package.json"),
    JSON.stringify({ name: "test-package", version: "0.0.0-development" })
  );
  writeFileSync(path.join(dir, "dist", "index.js"), "export {};\n");
  writeFileSync(path.join(dir, ".gitignore"), "dist/\nout/\nCHANGELOG.md\n");
  const commit = (message) =>
    git(
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      message
    );
  git("add", ".gitignore");
  commit("chore: init");
  git("-c", "tag.gpgsign=false", "tag", "v1.0.0");
  return { dir, git, commit };
}

async function prepare(repo, args = [], env = {}) {
  const outputs = path.join(repo.dir, "outputs.txt");
  rmSync(outputs, { force: true });
  const result = await runCli(["prepare", "--out", "out", ...args], {
    cwd: repo.dir,
    env: { GITHUB_OUTPUT: outputs, ...env },
  });
  return { ...result, outputs: readOutputs(outputs) };
}

describe("prepare", () => {
  test("creates the next release of main", async () => {
    const repo = createRepo();
    repo.commit("fix: Fix a (#1)");
    repo.commit("feat(cli): Add b\n\nDetails of b.");
    repo.commit("chore(deps): Bump c");

    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.outputs, {
      released: "true",
      version: "1.1.0",
      tag: "v1.1.0",
    });

    const out = path.join(repo.dir, "out");
    const release = JSON.parse(
      readFileSync(path.join(out, "release.json"), "utf8")
    );
    assert.equal(release.version, "1.1.0");
    assert.equal(release.tag, "v1.1.0");
    assert.equal(release.previousTag, "v1.0.0");
    assert.equal(release.gitHead, repo.git("rev-parse", "HEAD").trim());
    assert.equal(release.channel, null);
    assert.deepEqual(release.npm, {
      name: "test-package",
      tarball: "test-package-1.1.0.tgz",
      distTag: "latest",
    });
    assert.equal(release.commits.length, 3);
    assert.ok(existsSync(path.join(out, "test-package-1.1.0.tgz")));

    const notes = readFileSync(path.join(out, "notes.md"), "utf8");
    assert.match(
      notes,
      /^# \[1\.1\.0\]\(https:\/\/github\.com\/test-owner\/test-repo\/compare\/v1\.0\.0\.\.\.v1\.1\.0\) \(\d{4}-\d{2}-\d{2}\)\n/
    );
    assert.match(notes, /### Bug Fixes\n\n\n\* Fix a \(\[#1\]/);
    assert.match(notes, /### Features\n\n\n\* \*\*cli:\*\* Add b/);
    assert.match(notes, /\n  Details of b\.\n/);
    assert.doesNotMatch(notes, /Bump c/);

    const changelog = readFileSync(path.join(repo.dir, "CHANGELOG.md"), "utf8");
    assert.equal(changelog, `${notes.trim()}\n`);
    const pkg = JSON.parse(
      readFileSync(path.join(repo.dir, "dist", "package.json"), "utf8")
    );
    assert.equal(pkg.version, "1.1.0");
    assert.equal(
      readFileSync(path.join(repo.dir, "dist", "CHANGELOG.md"), "utf8"),
      changelog
    );

    const packed = execFileSync(
      "tar",
      [
        "-xzOf",
        path.join(out, "test-package-1.1.0.tgz"),
        "package/package.json",
      ],
      { encoding: "utf8" }
    );
    assert.equal(JSON.parse(packed).version, "1.1.0");
  });

  test("prepends the notes to an existing changelog", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo.dir, "CHANGELOG.md"), "# Older release\n");
    repo.commit("fix: Fix a");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    const changelog = readFileSync(path.join(repo.dir, "CHANGELOG.md"), "utf8");
    assert.match(changelog, /^## \[1\.0\.1\]/);
    assert.match(changelog, /\n\n# Older release\n$/);
  });

  test("a breaking change creates a major release", async () => {
    const repo = createRepo();
    repo.commit("feat!: Drop the old API");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.version, "2.0.0");
    const notes = readFileSync(path.join(repo.dir, "out", "notes.md"), "utf8");
    assert.match(notes, /### BREAKING CHANGES\n\n\* Drop the old API\n/);
  });

  test("dry run does not change files", async () => {
    const repo = createRepo();
    repo.commit("feat: Add a");
    const result = await prepare(repo, ["--branch", "main", "--dry-run"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Next release: 1\.1\.0 \(minor\)/);
    assert.match(result.stdout, /\* Add a/);
    assert.ok(!existsSync(path.join(repo.dir, "out")));
    assert.ok(!existsSync(path.join(repo.dir, "CHANGELOG.md")));
    assert.equal(
      JSON.parse(
        readFileSync(path.join(repo.dir, "dist", "package.json"), "utf8")
      ).version,
      "0.0.0-development"
    );
  });

  test("uses the checked out branch", async () => {
    const repo = createRepo();
    repo.commit("fix: Fix a");
    const result = await prepare(repo);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.version, "1.0.1");
  });

  test("does not release without relevant commits", async () => {
    const repo = createRepo();
    repo.commit("chore: Update dependencies");
    repo.commit("ci: Change workflow");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.outputs, { released: "false" });
    assert.ok(!existsSync(path.join(repo.dir, "out")));
  });

  test("does not release other branches", async () => {
    const repo = createRepo();
    repo.commit("feat: Add a");
    const result = await prepare(repo, ["--branch", "develop"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.outputs, { released: "false" });
    assert.match(result.stdout, /not a release branch/);
  });

  test("creates the first release", async () => {
    const repo = createRepo();
    repo.git("tag", "-d", "v1.0.0");
    repo.commit("fix: Fix a");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.version, "1.0.0");
    const notes = readFileSync(path.join(repo.dir, "out", "notes.md"), "utf8");
    assert.match(notes, /^# 1\.0\.0 \(\d{4}-\d{2}-\d{2}\)\n/);
  });

  test("releases maintenance branches in their range", async () => {
    const repo = createRepo();
    repo.commit("feat: Add a");
    repo.git("-c", "tag.gpgsign=false", "tag", "v1.1.0");
    repo.git("checkout", "-q", "-b", "release/v1.0.x", "v1.0.0");
    repo.commit("fix: Fix b");

    const result = await prepare(repo, ["--branch", "release/v1.0.x"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.version, "1.0.1");
    const release = JSON.parse(
      readFileSync(path.join(repo.dir, "out", "release.json"), "utf8")
    );
    assert.equal(release.channel, "v1-lts");
    assert.equal(release.npm.distTag, "v1-lts");
    assert.equal(release.previousTag, "v1.0.0");

    repo.commit("feat: Add c");
    const failed = await prepare(repo, ["--branch", "release/v1.0.x"]);
    assert.equal(failed.code, 1);
    assert.match(
      failed.stderr,
      /1\.1\.0 is out of the range of maintenance branch/
    );
  });

  test("fails if the tag of the next version exists elsewhere", async () => {
    const repo = createRepo();
    repo.git("checkout", "-q", "-b", "other");
    repo.commit("fix: Elsewhere");
    repo.git("-c", "tag.gpgsign=false", "tag", "v1.0.1");
    repo.git("checkout", "-q", "main");
    repo.commit("fix: Fix a");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Tag v1\.0\.1 already exists/);
  });
});

/** Fake GitHub REST API. Records requests and answers from `state`. */
function createGitHub() {
  const state = {
    requests: [],
    release: null,
    pulls: {},
    issues: {},
    comments: {},
    failureIssues: [],
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, "http://localhost");
    const body =
      req.headers["content-type"] === "application/json"
        ? JSON.parse(raw.toString("utf8"))
        : raw;
    state.requests.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      headers: req.headers,
      body,
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };
    const repo = "/repos/test-owner/test-repo";
    const p = url.pathname;
    let match;
    if (req.method === "GET" && p.startsWith(`${repo}/releases/tags/`)) {
      return state.release
        ? send(200, state.release)
        : send(404, { message: "Not Found" });
    }
    if (req.method === "POST" && p === `${repo}/releases`) {
      state.release = {
        id: 1,
        html_url: `https://github.com/test-owner/test-repo/releases/tag/${body.tag_name}`,
        upload_url: `${base}/uploads${repo}/releases/1/assets{?name,label}`,
        assets: [],
      };
      return send(201, state.release);
    }
    if (req.method === "POST" && p === `/uploads${repo}/releases/1/assets`) {
      state.release.assets.push({ name: url.searchParams.get("name") });
      return send(201, {});
    }
    if (
      (match = /^\/repos\/test-owner\/test-repo\/commits\/(\w+)\/pulls$/.exec(
        p
      ))
    ) {
      return send(200, state.pulls[match[1]] ?? []);
    }
    if (
      (match = /^\/repos\/test-owner\/test-repo\/issues\/(\d+)\/comments$/.exec(
        p
      ))
    ) {
      if (req.method === "GET")
        return send(200, state.comments[match[1]] ?? []);
      return send(201, { id: 1 });
    }
    if (/^\/repos\/test-owner\/test-repo\/issues\/\d+\/labels$/.test(p)) {
      return send(200, []);
    }
    if ((match = /^\/repos\/test-owner\/test-repo\/issues\/(\d+)$/.exec(p))) {
      if (req.method === "PATCH") return send(200, {});
      const issue = state.issues[match[1]];
      return issue ? send(200, issue) : send(404, { message: "Not Found" });
    }
    if (p === `${repo}/issues`) {
      if (req.method === "GET") return send(200, state.failureIssues);
      return send(201, { number: 100 });
    }
    send(500, { message: `unexpected ${req.method} ${p}` });
  });
  return {
    state,
    listen: () =>
      new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
    url: () => `http://127.0.0.1:${server.address().port}`,
    find: (method, pathname) =>
      state.requests.filter((r) => r.method === method && r.path === pathname),
  };
}

/** Fake npm that logs its arguments. `npm view` reports a published version if FAKE_NPM_PUBLISHED is set. */
function createFakeNpm() {
  const dir = tempDir("release-npm-");
  const log = path.join(dir, "calls.jsonl");
  const script = path.join(dir, "npm");
  writeFileSync(
    script,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") console.log("11.6.0");
else if (args[0] === "view") {
  if (process.env.FAKE_NPM_PUBLISHED) console.log(process.env.FAKE_NPM_PUBLISHED);
  else process.exit(1);
}
`
  );
  chmodSync(script, 0o755);
  return {
    dir,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse)
        : [],
    reset: () => rmSync(log, { force: true }),
  };
}

describe("publish", () => {
  let github;
  let npm;
  let repo;
  let out;
  let release;

  before(async () => {
    github = createGitHub();
    await github.listen();
    npm = createFakeNpm();

    repo = createRepo();
    repo.commit("feat: Add a (#10)\n\nCloses #11");
    repo.commit("fix: Fix b\n\nFixes #12");
    const result = await prepare(repo, ["--branch", "main"]);
    assert.equal(result.code, 0, result.stderr);
    out = path.join(repo.dir, "out");
    release = JSON.parse(readFileSync(path.join(out, "release.json"), "utf8"));
  });

  after(() => github.close());

  const publishEnv = (extra = {}) => ({
    GITHUB_API_URL: github.url(),
    GITHUB_TOKEN: "test-token",
    PATH: `${npm.dir}${path.delimiter}${process.env.PATH}`,
    ...extra,
  });

  function resetGitHub() {
    Object.assign(github.state, {
      requests: [],
      release: null,
      pulls: {},
      issues: {},
      comments: {},
      failureIssues: [],
    });
    npm.reset();
  }

  test("publishes to npm, creates the GitHub release and comments", async () => {
    resetGitHub();
    const [featSha, fixSha] = [
      release.commits[1].hash,
      release.commits[0].hash,
    ];
    github.state.pulls[featSha] = [
      {
        number: 10,
        merged_at: "2026-12-07T00:00:00Z",
        merge_commit_sha: featSha,
        body: "Closes #11",
      },
      // a PR that contains the commit, but was merged elsewhere
      {
        number: 13,
        merged_at: "2026-12-07T00:00:00Z",
        merge_commit_sha: "0".repeat(40),
      },
    ];
    github.state.issues = {
      11: { number: 11 },
      // #12 does not exist
    };
    github.state.failureIssues = [
      { number: 99, body: "<!-- release-failure -->\nfailed" },
      {
        number: 98,
        body: "an issue with the label, not created by the release",
      },
    ];

    const result = await runCli(["publish", "--out", out], {
      cwd: repo.dir,
      env: publishEnv(),
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.ok(fixSha);

    const npmCalls = npm.calls();
    assert.deepEqual(npmCalls[0], ["view", "test-package@1.1.0", "version"]);
    assert.deepEqual(npmCalls[1], ["--version"]);
    assert.deepEqual(npmCalls[2], [
      "publish",
      path.join(out, "test-package-1.1.0.tgz"),
      "--tag",
      "latest",
    ]);

    const [create] = github.find(
      "POST",
      "/repos/test-owner/test-repo/releases"
    );
    assert.equal(create.headers.authorization, "Bearer test-token");
    assert.deepEqual(create.body, {
      tag_name: "v1.1.0",
      target_commitish: release.gitHead,
      name: "v1.1.0",
      body: readFileSync(path.join(out, "notes.md"), "utf8"),
      prerelease: false,
      make_latest: "true",
    });

    const [upload] = github.find(
      "POST",
      "/uploads/repos/test-owner/test-repo/releases/1/assets"
    );
    assert.equal(
      upload.search,
      "?name=test-package-1.1.0.tgz&label=Package%20(.tgz)"
    );
    assert.equal(upload.headers["content-type"], "application/gzip");
    assert.deepEqual(
      upload.body,
      readFileSync(path.join(out, "test-package-1.1.0.tgz"))
    );

    const [prComment] = github.find(
      "POST",
      "/repos/test-owner/test-repo/issues/10/comments"
    );
    assert.match(
      prComment.body.body,
      /^:tada: This PR is included in version 1\.1\.0 :tada:/
    );
    assert.match(
      prComment.body.body,
      /\[npm package \(@latest dist-tag\)\]\(https:\/\/www\.npmjs\.com\/package\/test-package\/v\/1\.1\.0\)/
    );
    assert.match(
      prComment.body.body,
      /\[GitHub release\]\(https:\/\/github\.com\/test-owner\/test-repo\/releases\/tag\/v1\.1\.0\)/
    );
    const [issueComment] = github.find(
      "POST",
      "/repos/test-owner/test-repo/issues/11/comments"
    );
    assert.match(
      issueComment.body.body,
      /^:tada: This issue has been resolved in version 1\.1\.0/
    );
    assert.deepEqual(
      github.find("POST", "/repos/test-owner/test-repo/issues/11/labels")[0]
        .body,
      { labels: ["released"] }
    );
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/issues/13/comments")
        .length,
      0
    );
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/issues/12/comments")
        .length,
      0
    );

    assert.deepEqual(
      github.find("PATCH", "/repos/test-owner/test-repo/issues/99")[0].body,
      { state: "closed" }
    );
    assert.equal(
      github.find("PATCH", "/repos/test-owner/test-repo/issues/98").length,
      0
    );
  });

  test("a re-run skips completed steps", async () => {
    resetGitHub();
    const featSha = release.commits[1].hash;
    github.state.pulls[featSha] = [
      {
        number: 10,
        merged_at: "2026-12-07T00:00:00Z",
        merge_commit_sha: featSha,
        body: "",
      },
    ];
    github.state.release = {
      id: 1,
      html_url: "https://github.com/test-owner/test-repo/releases/tag/v1.1.0",
      upload_url: `${github.url()}/uploads/repos/test-owner/test-repo/releases/1/assets{?name,label}`,
      assets: [{ name: "test-package-1.1.0.tgz" }],
    };
    github.state.comments[10] = [
      { body: ":tada: This PR is included in version 1.1.0 :tada:" },
    ];

    const result = await runCli(["publish", "--out", out], {
      cwd: repo.dir,
      env: publishEnv({ FAKE_NPM_PUBLISHED: "1.1.0" }),
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.deepEqual(npm.calls(), [["view", "test-package@1.1.0", "version"]]);
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/releases").length,
      0
    );
    assert.equal(
      github.find(
        "POST",
        "/uploads/repos/test-owner/test-repo/releases/1/assets"
      ).length,
      0
    );
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/issues/10/comments")
        .length,
      0
    );
    assert.match(result.stdout, /already published/);
  });

  test("maintenance releases use their dist-tag and are not latest", async () => {
    resetGitHub();
    const lts = tempDir("release-out-");
    cpSync(out, lts, { recursive: true });
    const data = JSON.parse(
      readFileSync(path.join(lts, "release.json"), "utf8")
    );
    data.channel = "v1-lts";
    data.npm.distTag = "v1-lts";
    const featSha = data.commits[1].hash;
    writeFileSync(path.join(lts, "release.json"), JSON.stringify(data));
    github.state.pulls[featSha] = [
      {
        number: 10,
        merged_at: "2026-12-07T00:00:00Z",
        merge_commit_sha: featSha,
        body: "",
      },
    ];

    const result = await runCli(["publish", "--out", lts], {
      cwd: repo.dir,
      env: publishEnv(),
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.deepEqual(npm.calls()[2].slice(2), ["--tag", "v1-lts"]);
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/releases")[0].body
        .make_latest,
      "false"
    );
    assert.deepEqual(
      github.find("POST", "/repos/test-owner/test-repo/issues/10/labels")[0]
        .body,
      { labels: ["released on @v1-lts"] }
    );
    assert.match(
      github.find("POST", "/repos/test-owner/test-repo/issues/10/comments")[0]
        .body.body,
      /npm package \(@v1-lts dist-tag\)/
    );
  });

  test("dry run does not publish or write to GitHub", async () => {
    resetGitHub();
    const result = await runCli(["publish", "--out", out, "--dry-run"], {
      cwd: repo.dir,
      env: publishEnv(),
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.deepEqual(npm.calls().at(-1).slice(-1), ["--dry-run"]);
    assert.ok(!npm.calls().some((args) => args[0] === "--version"));
    assert.deepEqual(
      github.state.requests.filter((r) => r.method !== "GET"),
      []
    );
  });

  test("fails with an npm version without trusted publishing", async () => {
    resetGitHub();
    const oldNpm = tempDir("release-npm-old-");
    writeFileSync(
      path.join(oldNpm, "npm"),
      `#!${process.execPath}\nconst a = process.argv[2];\nif (a === "--version") console.log("10.8.2"); else process.exit(1);\n`
    );
    chmodSync(path.join(oldNpm, "npm"), 0o755);
    const result = await runCli(["publish", "--out", out], {
      cwd: repo.dir,
      env: publishEnv({
        PATH: `${oldNpm}${path.delimiter}${process.env.PATH}`,
      }),
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /npm 11\.5\.1 or newer is required/);
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/releases").length,
      0
    );
  });

  test("requires a GitHub token", async () => {
    const result = await runCli(["publish", "--out", out], {
      cwd: repo.dir,
      env: { ...publishEnv(), GITHUB_TOKEN: "" },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_TOKEN is required/);
  });
});

describe("report-failure", () => {
  let github;
  before(async () => {
    github = createGitHub();
    await github.listen();
  });
  after(() => github.close());

  const env = () => ({
    GITHUB_API_URL: github.url(),
    GITHUB_TOKEN: "test-token",
    GITHUB_REF_NAME: "main",
    GITHUB_RUN_ID: "42",
  });

  test("opens a failure issue", async () => {
    const result = await runCli(["report-failure"], {
      cwd: tmpdir(),
      env: env(),
    });
    assert.equal(result.code, 0, result.stderr);
    const [create] = github.find("POST", "/repos/test-owner/test-repo/issues");
    assert.equal(create.body.title, "The automated release is failing 🚨");
    assert.deepEqual(create.body.labels, ["release-failure"]);
    assert.match(create.body.body, /^<!-- release-failure -->\n/);
    assert.match(
      create.body.body,
      /https:\/\/github\.com\/test-owner\/test-repo\/actions\/runs\/42/
    );
  });

  test("comments on an open failure issue", async () => {
    github.state.requests = [];
    github.state.failureIssues = [
      { number: 7, body: "<!-- release-failure -->\nolder" },
    ];
    const result = await runCli(["report-failure"], {
      cwd: tmpdir(),
      env: env(),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      github.find("POST", "/repos/test-owner/test-repo/issues").length,
      0
    );
    assert.match(
      github.find("POST", "/repos/test-owner/test-repo/issues/7/comments")[0]
        .body.body,
      /The automated release from the `main` branch failed/
    );
  });
});
