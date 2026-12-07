// Conventional commit parsing, release type analysis and release notes rendering.
//
// No dependencies. The behavior matches what semantic-release produced with this
// repository's previous configuration: conventional-commits-parser 6 with the angular
// preset and GitHub reference settings, @semantic-release/commit-analyzer, and
// conventional-changelog-writer 8 with the commit template of the old
// .github/release-commit.template.mjs. The parity is checked against the history of
// this repository, so quirks of these packages are kept on purpose (see comments).

export const RELEASE_TYPES = ["major", "minor", "patch"];

export const DEFAULT_RELEASE_RULES = [
  { breaking: true, release: "major" },
  { revert: true, release: "patch" },
  { type: "feat", release: "minor" },
  { type: "fix", release: "patch" },
  { type: "perf", release: "patch" },
];

const REFERENCE_ACTIONS = [
  "close",
  "closes",
  "closed",
  "fix",
  "fixes",
  "fixed",
  "resolve",
  "resolves",
  "resolved",
];
const ISSUE_PREFIXES = ["#", "gh-"];
const NOTE_KEYWORDS = ["BREAKING CHANGE"];

const HEADER_PATTERN = /^(\w*)(?:\((.*)\))?: (.*)$/;
// `type!:` or `type(scope)!:` marks a breaking change (Conventional Commits 1.0). The
// subject becomes the breaking change note, unless the message has a
// `BREAKING CHANGE:` footer. Same as `breakingHeaderPattern` of the parser.
const BREAKING_HEADER_PATTERN = /^(\w*)(?:\((.*)\))?!: (.*)$/;
const REVERT_PATTERN =
  /^(?:Revert|revert:)\s"?([\s\S]+?)"?\s*This reverts commit (\w{7,40})\b/i;
// Lines like `-foo-` (including markdown rules like `---`) start a "field". The line
// and every line after it are dropped from body and footer, as with the original
// parser. GitHub squash messages use `---------` before `Co-authored-by` trailers.
const FIELD_PATTERN = /^-(.*?)-$/;

const NOTES_REGEX = new RegExp(
  `^[\\s|*]*(${NOTE_KEYWORDS.join("|")})[:\\s]+(.*)`,
  "i"
);
const REFERENCE_PARTS_REGEX = new RegExp(
  `(?:.*?)??\\s*([\\w-\\.\\/]*?)??(${ISSUE_PREFIXES.join("|")})([\\w-]*\\d+)`,
  "gi"
);
const ACTION_REFERENCES_REGEX = new RegExp(
  `(${REFERENCE_ACTIONS.join("|")})(?:\\s+(.*?))(?=(?:${REFERENCE_ACTIONS.join("|")})|$)`,
  "gi"
);
const URL_REGEX = /\b(?:https?):\/\/(?:www\.)?([-a-zA-Z0-9@:%_+.~#?&//=])+\b/;

function trimNewLines(input) {
  const match = input.match(/[^\r\n]/);
  if (typeof match?.index !== "number") return "";
  let last = input.length - 1;
  while (input[last] === "\r" || input[last] === "\n") last--;
  return input.substring(match.index, last + 1);
}

function appendLine(src, line) {
  return src ? `${src}\n${line || ""}` : line || "";
}

function parseReference(input, action) {
  if (URL_REGEX.test(input)) return null;
  const matches = REFERENCE_PARTS_REGEX.exec(input);
  if (!matches) return null;
  let [raw, repository = null, prefix, issue] = matches;
  let owner = null;
  if (repository) {
    const slash = repository.indexOf("/");
    if (slash !== -1) {
      owner = repository.slice(0, slash);
      repository = repository.slice(slash + 1);
    }
  }
  return { raw, action, owner, repository: repository || null, prefix, issue };
}

/**
 * Finds issue references in a line. Without a closing keyword in the line, every
 * `#123` in it is a reference, unless the line contains a URL.
 */
function parseReferences(input) {
  const regex = input.match(ACTION_REFERENCES_REGEX)
    ? ACTION_REFERENCES_REGEX
    : /()(.+)/gi;
  const references = [];
  for (;;) {
    const matches = regex.exec(input);
    if (!matches) break;
    const action = matches[1] || null;
    const sentence = matches[2] || "";
    for (;;) {
      const reference = parseReference(sentence, action);
      if (!reference) break;
      references.push(reference);
    }
  }
  return references;
}

/**
 * Parses a commit message into header, type, scope, subject, body, footer, notes
 * (breaking changes), references and revert information.
 */
export function parseCommit(message) {
  const lines = trimNewLines(message)
    .split(/\r?\n/)
    .filter((line) => !/^\s*gpg:/.test(line));
  let index = 0;
  const available = () => index < lines.length;
  const current = () => lines[index];

  const commit = {
    header: null,
    type: null,
    scope: null,
    subject: null,
    body: null,
    footer: null,
    notes: [],
    references: [],
    mentions: [],
    revert: null,
  };

  const header = lines[index++];
  if (header) {
    commit.header = header;
    const matches =
      header.match(BREAKING_HEADER_PATTERN) ?? header.match(HEADER_PATTERN);
    if (matches) {
      commit.type = matches[1] || null;
      commit.scope = matches[2] || null;
      commit.subject = matches[3] || null;
    }
    commit.references = parseReferences(header);
  }

  const parseMeta = () => {
    if (!available()) return false;
    let field = null;
    let parsed = false;
    while (available()) {
      const matches = current().match(FIELD_PATTERN);
      if (matches) {
        field = matches[1] || null;
        index++;
        continue;
      }
      if (field) {
        parsed = true;
        index++;
      } else {
        break;
      }
    }
    return parsed;
  };

  const parseNotes = () => {
    if (!available()) return false;
    const matches = current().match(NOTES_REGEX);
    if (!matches) return false;
    const note = { title: matches[1], text: matches[2] };
    commit.notes.push(note);
    commit.footer = appendLine(commit.footer, current());
    index++;
    while (available()) {
      if (parseMeta()) return true;
      if (parseNotes()) return true;
      const references = parseReferences(current());
      if (references.length) {
        commit.references.push(...references);
      } else {
        note.text = appendLine(note.text, current());
      }
      commit.footer = appendLine(commit.footer, current());
      index++;
      if (references.length) break;
    }
    return true;
  };

  const parseBodyAndFooter = (isBody) => {
    if (!available()) return isBody;
    const references = parseReferences(current());
    const isStillBody = !references.length && isBody;
    if (isStillBody) {
      commit.body = appendLine(commit.body, current());
    } else {
      commit.references.push(...references);
      commit.footer = appendLine(commit.footer, current());
    }
    index++;
    return isStillBody;
  };

  let isBody = true;
  while (available()) {
    parseMeta();
    if (parseNotes()) isBody = false;
    if (!parseBodyAndFooter(isBody)) isBody = false;
  }

  if (!commit.notes.length && commit.header) {
    const breaking = commit.header.match(BREAKING_HEADER_PATTERN);
    if (breaking)
      commit.notes.push({ title: "BREAKING CHANGE", text: breaking[3] });
  }

  for (const match of message.matchAll(/@([\w-]+)/g))
    commit.mentions.push(match[1]);

  const revert = message.match(REVERT_PATTERN);
  if (revert)
    commit.revert = { header: revert[1] || null, hash: revert[2] || null };

  if (commit.body) commit.body = trimNewLines(commit.body);
  if (commit.footer) commit.footer = trimNewLines(commit.footer);
  commit.notes.forEach((note) => (note.text = trimNewLines(note.text)));
  return commit;
}

function matchesRevert(commit, revert) {
  for (const key in revert) {
    let a = commit[key];
    let b = revert[key];
    if (typeof a === "string") a = a.trim();
    if (typeof b === "string") b = b.trim();
    if (a !== b) return false;
  }
  return true;
}

/**
 * Removes commits that are reverted within the list together with their reverts.
 * Expects the commits newest first, as listed by `git log`.
 */
export function filterRevertedCommits(commits) {
  const result = [];
  const hold = new Set();
  let holdReverts = 0;
  for (const commit of commits) {
    const revertCommit = hold.size
      ? [...hold].find((c) => c.revert && matchesRevert(commit, c.revert))
      : undefined;
    if (revertCommit) {
      hold.delete(revertCommit);
      holdReverts--;
      continue;
    }
    if (commit.revert) {
      hold.add(commit);
      holdReverts++;
      continue;
    }
    if (holdReverts > 0) {
      hold.add(commit);
    } else {
      result.push(...hold, commit);
      hold.clear();
    }
  }
  result.push(...hold);
  return result;
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

function ruleMatches(rule, commit) {
  const { breaking, revert, release, ...fields } = rule;
  if (breaking && !(commit.notes && commit.notes.length > 0)) return false;
  if (revert && !commit.revert) return false;
  return Object.entries(fields).every(([key, value]) => {
    const actual = commit[key];
    if (typeof value === "string" && typeof actual === "string") {
      return globToRegExp(value).test(actual);
    }
    return actual === value;
  });
}

function isHigher(current, candidate) {
  return (
    !current ||
    RELEASE_TYPES.indexOf(candidate) < RELEASE_TYPES.indexOf(current)
  );
}

function analyzeWithRules(rules, commit) {
  let releaseType;
  for (const rule of rules) {
    if (!ruleMatches(rule, commit)) continue;
    if (isHigher(releaseType, rule.release)) {
      releaseType = rule.release;
      if (releaseType === RELEASE_TYPES[0]) break;
    }
  }
  return releaseType;
}

/**
 * Determines the release type ("major", "minor", "patch") for parsed commits, or
 * null if no release is needed. Custom rules are checked first. If none matches a
 * commit, the default rules are used. A rule with `release: false` prevents a
 * release for matching commits.
 */
export function analyzeCommits(commits, releaseRules = []) {
  let releaseType = null;
  for (const commit of filterRevertedCommits(commits)) {
    let commitType = releaseRules.length
      ? analyzeWithRules(releaseRules, commit)
      : undefined;
    if (commitType === undefined)
      commitType = analyzeWithRules(DEFAULT_RELEASE_RULES, commit);
    if (commitType && isHigher(releaseType, commitType))
      releaseType = commitType;
    if (releaseType === RELEASE_TYPES[0]) break;
  }
  return releaseType;
}

const TYPE_TITLES = {
  docs: "Documentation",
  style: "Styles",
  refactor: "Code Refactoring",
  test: "Tests",
  build: "Build System",
  ci: "Continuous Integration",
};

function transformCommit(commit, context) {
  let type;
  if (commit.type === "feat") type = "Features";
  else if (commit.type === "fix") type = "Bug Fixes";
  else if (commit.type === "perf") type = "Performance Improvements";
  else if (commit.type === "revert" || commit.revert) type = "Reverts";
  else if (!commit.notes.length) return null;
  else type = TYPE_TITLES[commit.type] ?? commit.type;

  const issues = [];
  let subject = commit.subject;
  if (typeof subject === "string") {
    const issueUrl = `${context.host}/${context.owner}/${context.repository}/issues/`;
    subject = subject.replace(/#([0-9]+)/g, (_, issue) => {
      issues.push(issue);
      return `[#${issue}](${issueUrl}${issue})`;
    });
    subject = subject.replace(
      /\B@([a-z0-9](?:-?[a-z0-9/]){0,38})/g,
      (_, username) =>
        username.includes("/")
          ? `@${username}`
          : `[@${username}](${context.host}/${username})`
    );
  }

  return {
    ...commit,
    type,
    scope: commit.scope === "*" ? "" : commit.scope,
    shortHash: commit.hash.substring(0, 7),
    subject,
    references: commit.references.filter(
      (reference) => !issues.includes(reference.issue)
    ),
    notes: commit.notes.map((note) => ({ ...note, title: "BREAKING CHANGES" })),
  };
}

function compareBy(keys) {
  return (a, b) => {
    const strA = keys.map((key) => a[key] || "").join("");
    const strB = keys.map((key) => b[key] || "").join("");
    return strA.localeCompare(strB);
  };
}

function renderReference(reference, context) {
  const label = `${reference.owner ? `${reference.owner}/` : ""}${reference.repository ?? ""}#${reference.issue}`;
  const repo = reference.repository
    ? `${reference.owner ? `${reference.owner}/` : ""}${reference.repository}`
    : `${context.owner}/${context.repository}`;
  return `[${label}](${context.host}/${repo}/issues/${reference.issue})`;
}

function renderCommit(commit, context) {
  const repoUrl = `${context.host}/${context.owner}/${context.repository}`;
  let line = "*";
  if (commit.scope) line += ` **${commit.scope}:**`;
  line += ` ${commit.subject ? commit.subject : commit.header}`;
  line += ` ([${commit.shortHash}](${repoUrl}/commit/${commit.hash}))`;
  if (commit.references.length) {
    line += ", closes";
    for (const reference of commit.references)
      line += ` ${renderReference(reference, context)}`;
  }
  return commit.body ? `${line}  \n\n  ${commit.body}\n\n  \n\n` : `${line}\n`;
}

/**
 * Renders release notes in markdown.
 *
 * @param {object[]} commits Parsed commits (`parseCommit` plus `hash`), newest first.
 * @param {object} context `{ version, previousTag, currentTag, host, owner, repository, date }`
 */
export function renderNotes(commits, context) {
  const repoUrl = `${context.host}/${context.owner}/${context.repository}`;
  const transformed = filterRevertedCommits(commits)
    .map((commit) => transformCommit(commit, context))
    .filter(Boolean);

  const isPatch = Number(context.version.split(".")[2]) !== 0;
  let out = isPatch ? "##" : "#";
  out +=
    context.previousTag && context.currentTag
      ? ` [${context.version}](${repoUrl}/compare/${context.previousTag}...${context.currentTag})`
      : ` ${context.version}`;
  out += ` (${context.date})\n\n\n`;

  const groups = new Map();
  for (const commit of transformed) {
    const key = commit.type || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(commit);
  }
  const sortedGroups = [...groups.entries()]
    .map(([title, list]) => ({
      title,
      commits: list.sort(compareBy(["scope", "subject"])),
    }))
    .sort(compareBy(["title"]));

  out += sortedGroups
    .map(
      (group) =>
        (group.title ? `### ${group.title}\n\n\n` : "\n") +
        group.commits.map((commit) => renderCommit(commit, context)).join("") +
        "\n"
    )
    .join("");

  const noteGroups = [];
  for (const commit of transformed) {
    for (const note of commit.notes) {
      let group = noteGroups.find((g) => g.title === note.title);
      if (!group) noteGroups.push((group = { title: note.title, notes: [] }));
      group.notes.push({ ...note, commit });
    }
  }
  noteGroups.sort(compareBy(["title"]));
  // All notes are titled "BREAKING CHANGES", so there is at most one note group.
  if (noteGroups.length) {
    out += noteGroups
      .map(
        (group) =>
          `### ${group.title}\n\n` +
          group.notes
            .map(
              (note) =>
                `* ${note.commit.scope ? `**${note.commit.scope}:** ` : ""}${note.text}\n`
            )
            .join("")
      )
      .join("\n");
    out += "\n\n";
  }
  return `${out}\n`;
}
