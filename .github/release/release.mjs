#!/usr/bin/env node
// Release script without dependencies. Replaces semantic-release. See README.md.
//
//   node .github/release/release.mjs prepare [--dry-run] [--branch <name>] [--out <dir>]
//   node .github/release/release.mjs publish [--dry-run] [--out <dir>]
//   node .github/release/release.mjs report-failure
//
// `prepare` needs only read access to the git history. `publish` needs GITHUB_TOKEN
// and npm trusted publishing (OIDC), and does not install or run project code.

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeCommits, parseCommit, renderNotes } from "./conventional.mjs";

const CONFIG_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "config.json"
);
const RELEASE_FILE = "release.json";
const FAILURE_MARKER = "<!-- release-failure -->";
const MIN_NPM_VERSION = [11, 5, 1];

// ---------------------------------------------------------------------------
// helpers

function log(message) {
  console.log(`[release] ${message}`);
}

function run(command, args, options = {}) {
  const output = execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 100 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
  return (output ?? "").trim();
}

const git = (...args) => run("git", args);

function setOutputs(outputs) {
  for (const [key, value] of Object.entries(outputs))
    log(`output ${key}=${value}`);
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join("")
  );
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { dryRun: false, out: "release-out" };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--branch") options.branch = rest[++i];
    else if (arg === "--out") options.out = rest[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, options };
}

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function bumpVersion(last, releaseType) {
  if (!last) return [1, 0, 0];
  const [major, minor, patch] = last;
  if (releaseType === "major") return [major + 1, 0, 0];
  if (releaseType === "minor") return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

/**
 * Returns `{ name, channel, range }` for a release branch, or null. `channel` is the
 * npm dist-tag (null means `latest`). `range` is `{ major, minor }` for maintenance
 * branches (`minor` null for `release/vN.x`).
 */
export function resolveBranch(config, branchName) {
  for (const branch of config.branches) {
    if (branch.name && branch.name === branchName) {
      return { name: branchName, channel: branch.channel ?? null, range: null };
    }
    if (branch.pattern) {
      const match = new RegExp(branch.pattern).exec(branchName);
      if (!match) continue;
      const channel = branch.channel
        ? branch.channel.replace(/\$(\d)/g, (_, i) => match[Number(i)] ?? "")
        : null;
      const range = branch.maintenance
        ? {
            major: Number(match[1]),
            minor: match[2] != null ? Number(match[2]) : null,
          }
        : null;
      return { name: branchName, channel, range };
    }
  }
  return null;
}

export function inRange(version, range) {
  if (!range) return true;
  return (
    version[0] === range.major &&
    (range.minor == null || version[1] === range.minor)
  );
}

function formatVersion(version) {
  return version.join(".");
}

function repoInfo() {
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  let full = process.env.GITHUB_REPOSITORY;
  if (!full) {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const url =
      typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const match = /github\.com[/:]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url || "");
    if (!match)
      throw new Error(
        "Cannot determine the GitHub repository. Set GITHUB_REPOSITORY."
      );
    full = match[1];
  }
  const [owner, repository] = full.split("/");
  return {
    host: server,
    owner,
    repository,
    apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
  };
}

function readConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
}

// ---------------------------------------------------------------------------
// prepare: determine version and notes, write them into the package and pack it

function readCommits(range) {
  const raw = git("log", "--format=%H%x1f%B%x1e", ...(range ? [range] : []));
  return raw
    .split("\x1e")
    .map((entry) => entry.replace(/^\n/, ""))
    .filter((entry) => entry.trim())
    .map((entry) => {
      const [hash, message] = entry.split("\x1f");
      return { hash, message };
    })
    .filter(({ message }) => message.trim());
}

export function computeRelease({ config, branch, tags, commits, repo, date }) {
  const prefix = config.tagPrefix ?? "v";
  const versions = tags
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => ({ tag, version: parseVersion(tag.slice(prefix.length)) }))
    .filter(({ version }) => version && inRange(version, branch.range))
    .sort((a, b) => compareVersions(b.version, a.version));
  const last = versions[0] ?? null;

  const parsed = commits.map((commit) => ({
    ...commit,
    ...parseCommit(commit.message),
  }));
  const releaseType = analyzeCommits(parsed, config.releaseRules ?? []);
  if (!releaseType) return { last, releaseType: null };

  const next = bumpVersion(last?.version, releaseType);
  if (!inRange(next, branch.range)) {
    throw new Error(
      `The ${releaseType} release ${formatVersion(next)} is out of the range of maintenance branch ${branch.name}. ` +
        "Maintenance branches only accept changes that stay in their range."
    );
  }
  const version = formatVersion(next);
  const tag = `${prefix}${version}`;
  const notes = renderNotes(parsed, {
    version,
    previousTag: last?.tag ?? null,
    currentTag: tag,
    ...repo,
    date,
  });
  return { last, releaseType, version, tag, notes, parsed };
}

function writeChangelog(file, notes) {
  const current = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  writeFileSync(file, `${notes.trim()}\n${current ? `\n${current}\n` : ""}`);
}

function prepare(options) {
  const config = readConfig();
  const branchName =
    options.branch ||
    process.env.GITHUB_REF_NAME ||
    git("rev-parse", "--abbrev-ref", "HEAD");
  const branch = resolveBranch(config, branchName);
  if (!branch) {
    log(`Branch ${branchName} is not a release branch.`);
    setOutputs({ released: "false" });
    return;
  }

  const prefix = config.tagPrefix ?? "v";
  const tags = git("tag", "--merged", "HEAD", "--list", `${prefix}*`)
    .split("\n")
    .filter(Boolean);
  const head = git("rev-parse", "HEAD");
  // look up the last release first to limit the commit range
  const { last: lastRelease } = computeRelease({
    config,
    branch,
    tags,
    commits: [],
    repo: {},
    date: "",
  });
  const commits = readCommits(
    lastRelease ? `${lastRelease.tag}..HEAD` : undefined
  );
  log(
    `Branch ${branch.name} (dist-tag ${branch.channel ?? "latest"}), last release ${lastRelease?.tag ?? "none"}, ${commits.length} new commits.`
  );

  const repo = repoInfo();
  const date = new Date().toISOString().slice(0, 10);
  const release = computeRelease({ config, branch, tags, commits, repo, date });
  if (!release.releaseType) {
    log("No commits that trigger a release.");
    setOutputs({ released: "false" });
    return;
  }
  if (git("tag", "--list", release.tag)) {
    throw new Error(
      `Tag ${release.tag} already exists, but is not reachable from ${branch.name}.`
    );
  }

  log(
    `Next release: ${release.version} (${release.releaseType})\n\n${release.notes}`
  );
  if (options.dryRun) {
    log("Dry run: no files changed.");
    return;
  }

  const outDir = path.resolve(options.out);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "notes.md"), release.notes);

  if (config.changelogFile) writeChangelog(config.changelogFile, release.notes);

  const pkgRoot = config.npm?.pkgRoot;
  let npmRelease = null;
  if (pkgRoot) {
    for (const file of config.npm.copyFiles ?? [])
      copyFileSync(file, path.join(pkgRoot, path.basename(file)));
    const pkgFile = path.join(pkgRoot, "package.json");
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    pkg.version = release.version;
    writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
    const [packed] = JSON.parse(
      run("npm", [
        "pack",
        path.resolve(pkgRoot),
        "--json",
        "--pack-destination",
        outDir,
      ])
    );
    npmRelease = {
      name: pkg.name,
      tarball: packed.filename,
      distTag: branch.channel ?? "latest",
    };
    log(`Packed ${packed.filename} (${packed.integrity}).`);
  }

  const data = {
    version: release.version,
    tag: release.tag,
    previousTag: release.last?.tag ?? null,
    gitHead: head,
    branch: branch.name,
    channel: branch.channel,
    npm: npmRelease,
    commits: release.parsed.map(({ hash, message }) => ({ hash, message })),
  };
  writeFileSync(
    path.join(outDir, RELEASE_FILE),
    `${JSON.stringify(data, null, 2)}\n`
  );
  setOutputs({ released: "true", version: release.version, tag: release.tag });
}

// ---------------------------------------------------------------------------
// GitHub API

function githubClient(repo, { dryRun }) {
  const token = process.env.GITHUB_TOKEN;
  if (!token && !dryRun) throw new Error("GITHUB_TOKEN is required.");
  const base = `${repo.apiUrl}/repos/${repo.owner}/${repo.repository}`;

  async function request(method, url, body, headers = {}) {
    const isWrite = method !== "GET";
    if (isWrite && dryRun) {
      log(`Dry run: ${method} ${url}`);
      return { status: 0, data: null };
    }
    const response = await fetch(
      url.startsWith("http") ? url : `${base}${url}`,
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "release-script",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body && !(body instanceof Uint8Array)
            ? { "content-type": "application/json" }
            : {}),
          ...headers,
        },
        body:
          body instanceof Uint8Array
            ? body
            : body
              ? JSON.stringify(body)
              : undefined,
      }
    );
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok && response.status !== 404) {
      const error = new Error(
        `${method} ${url} failed with ${response.status}: ${data?.message ?? text}`
      );
      error.status = response.status;
      throw error;
    }
    return {
      status: response.status,
      data: response.status === 404 ? null : data,
    };
  }
  return { request };
}

// `Closes #1`, `fixes owner/repo#2, #3 and #4`, `resolves https://github.com/o/r/issues/5`
export function findClosedIssues(text, { owner, repository, host }) {
  if (!text) return [];
  const numbers = new Set();
  const ref = `(?:[\\w.-]+\\/[\\w.-]+)?(?:#|gh-)\\d+|${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/[\\w.-]+\\/[\\w.-]+\\/(?:issues|pull)\\/\\d+`;
  const regex = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b:?\\s+((?:${ref})(?:\\s*(?:,|and)\\s*(?:${ref}))*)`,
    "gi"
  );
  for (const match of text.matchAll(regex)) {
    for (const item of match[1].matchAll(new RegExp(ref, "gi"))) {
      const value = item[0];
      const urlMatch = /\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)$/.exec(
        value
      );
      const slugMatch = /^([\w.-]+)\/([\w.-]+)(?:#|gh-)(\d+)$/i.exec(value);
      const [refOwner, refRepo, number] = urlMatch
        ? urlMatch.slice(1)
        : slugMatch
          ? slugMatch.slice(1)
          : [owner, repository, value.replace(/^(?:#|gh-)/i, "")];
      if (
        refOwner.toLowerCase() === owner.toLowerCase() &&
        refRepo.toLowerCase() === repository.toLowerCase()
      ) {
        numbers.add(Number(number));
      }
    }
  }
  return [...numbers];
}

async function commentOnIssues(github, repo, data, releaseUrl) {
  const shas = new Set(data.commits.map((commit) => commit.hash));
  const prs = new Map();
  for (const sha of shas) {
    const { data: pulls } = await github.request(
      "GET",
      `/commits/${sha}/pulls`
    );
    for (const pr of pulls ?? []) {
      if (pr.merged_at && shas.has(pr.merge_commit_sha)) prs.set(pr.number, pr);
    }
  }

  const issueNumbers = new Set();
  for (const text of [
    ...[...prs.values()].map((pr) => pr.body),
    ...data.commits.map((c) => c.message),
  ]) {
    for (const number of findClosedIssues(text, repo))
      if (!prs.has(number)) issueNumbers.add(number);
  }

  const targets = [...prs.values()];
  for (const number of issueNumbers) {
    const { data: issue } = await github.request("GET", `/issues/${number}`);
    if (issue) targets.push(issue);
  }

  const distTag = data.npm?.distTag;
  const links = [
    ...(data.npm
      ? [
          `- [npm package (@${distTag} dist-tag)](https://www.npmjs.com/package/${data.npm.name}/v/${data.version})`,
        ]
      : []),
    `- [GitHub release](${releaseUrl})`,
  ].join("\n");
  const config = readConfig();
  const label = data.channel
    ? `${config.github.releasedLabel} on @${data.channel}`
    : config.github.releasedLabel;

  for (const target of targets) {
    const kind =
      target.pull_request || target.merge_commit_sha ? "PR" : "issue";
    const marker = `in version ${data.version} :tada:`;
    const body = `:tada: This ${kind === "PR" ? "PR is included" : "issue has been resolved"} ${marker}\n\nThe release is available on:\n${links}`;
    try {
      // skip targets already commented on by an earlier run of this release
      const { data: comments } = await github.request(
        "GET",
        `/issues/${target.number}/comments?per_page=100`
      );
      if (comments?.some((comment) => comment.body?.includes(marker))) {
        log(`${kind} #${target.number} already has a release comment.`);
        continue;
      }
      await github.request("POST", `/issues/${target.number}/comments`, {
        body,
      });
      if (label)
        await github.request("POST", `/issues/${target.number}/labels`, {
          labels: [label],
        });
      log(`Commented on ${kind} #${target.number}.`);
    } catch (error) {
      // a locked issue or missing permissions must not fail the release
      log(`Could not comment on ${kind} #${target.number}: ${error.message}`);
    }
  }
}

async function closeFailureIssues(github) {
  const { failureLabel } = readConfig().github;
  const { data: issues } = await github.request(
    "GET",
    `/issues?state=open&labels=${encodeURIComponent(failureLabel)}`
  );
  for (const issue of issues ?? []) {
    if (!issue.body?.includes(FAILURE_MARKER)) continue;
    await github.request("PATCH", `/issues/${issue.number}`, {
      state: "closed",
    });
    log(`Closed failure issue #${issue.number}.`);
  }
}

// ---------------------------------------------------------------------------
// publish: npm publish, GitHub release, comments. Each step can be re-run.

function checkNpmVersion() {
  const version = parseVersion(run("npm", ["--version"]));
  if (!version || compareVersions(version, MIN_NPM_VERSION) < 0) {
    throw new Error(
      `npm ${MIN_NPM_VERSION.join(".")} or newer is required for trusted publishing.`
    );
  }
}

function isPublished(name, version) {
  try {
    return (
      run("npm", ["view", `${name}@${version}`, "version"], {
        stdio: ["ignore", "pipe", "ignore"],
      }) === version
    );
  } catch {
    return false;
  }
}

async function publish(options) {
  const outDir = path.resolve(options.out);
  const data = JSON.parse(
    readFileSync(path.join(outDir, RELEASE_FILE), "utf8")
  );
  const notes = readFileSync(path.join(outDir, "notes.md"), "utf8");
  const repo = repoInfo();
  const github = githubClient(repo, options);
  const config = readConfig();

  if (data.npm) {
    const tarball = path.join(outDir, data.npm.tarball);
    if (isPublished(data.npm.name, data.version)) {
      log(
        `${data.npm.name}@${data.version} is already published. Skipping npm publish.`
      );
    } else {
      if (!options.dryRun) checkNpmVersion();
      const args = [
        "publish",
        tarball,
        "--tag",
        data.npm.distTag,
        ...(options.dryRun ? ["--dry-run"] : []),
      ];
      log(`npm ${args.join(" ")}`);
      run("npm", args, { stdio: ["ignore", "inherit", "inherit"] });
    }
  }

  let { data: release } = await github.request(
    "GET",
    `/releases/tags/${data.tag}`
  );
  if (!release) {
    ({ data: release } = await github.request("POST", "/releases", {
      tag_name: data.tag,
      target_commitish: data.gitHead,
      name: data.tag,
      body: notes,
      prerelease: false,
      make_latest: data.channel ? "false" : "true",
    }));
    log(`Created GitHub release ${data.tag}.`);
  } else {
    log(`GitHub release ${data.tag} already exists.`);
  }
  const releaseUrl =
    release?.html_url ??
    `${repo.host}/${repo.owner}/${repo.repository}/releases/tag/${data.tag}`;

  if (
    data.npm &&
    release &&
    !release.assets?.some((asset) => asset.name === data.npm.tarball)
  ) {
    const uploadUrl = release.upload_url.replace(/\{.*\}$/, "");
    const query = `?name=${encodeURIComponent(data.npm.tarball)}&label=${encodeURIComponent(config.github.assetLabel)}`;
    await github.request(
      "POST",
      `${uploadUrl}${query}`,
      new Uint8Array(readFileSync(path.join(outDir, data.npm.tarball))),
      { "content-type": "application/gzip" }
    );
    log(`Uploaded ${data.npm.tarball}.`);
  }

  await commentOnIssues(github, repo, data, releaseUrl);
  await closeFailureIssues(github);
  log(`Released ${data.version}: ${releaseUrl}`);
}

// ---------------------------------------------------------------------------
// report-failure: open or update an issue when the release workflow fails

async function reportFailure(options) {
  const repo = repoInfo();
  const github = githubClient(repo, options);
  const { failureLabel, failureTitle } = readConfig().github;
  const branch = process.env.GITHUB_REF_NAME ?? "unknown";
  const runUrl = process.env.GITHUB_RUN_ID
    ? `${repo.host}/${repo.owner}/${repo.repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "(local run)";
  const message = `The automated release from the \`${branch}\` branch failed: ${runUrl}\n\nFix the problem and re-run the failed jobs of the workflow, or push a new commit to \`${branch}\`. Re-running is safe: steps that already completed are skipped.`;

  const { data: issues } = await github.request(
    "GET",
    `/issues?state=open&labels=${encodeURIComponent(failureLabel)}`
  );
  const existing = (issues ?? []).find((issue) =>
    issue.body?.includes(FAILURE_MARKER)
  );
  if (existing) {
    await github.request("POST", `/issues/${existing.number}/comments`, {
      body: message,
    });
    log(`Commented on failure issue #${existing.number}.`);
  } else {
    await github.request("POST", "/issues", {
      title: failureTitle,
      body: `${FAILURE_MARKER}\n${message}`,
      labels: [failureLabel],
    });
    log("Opened a failure issue.");
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "prepare") return prepare(options);
  if (command === "publish") return publish(options);
  if (command === "report-failure") return reportFailure(options);
  throw new Error(
    "Usage: release.mjs <prepare|publish|report-failure> [--dry-run] [--branch <name>] [--out <dir>]"
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(`[release] ${error.message}`);
    process.exit(1);
  });
}
