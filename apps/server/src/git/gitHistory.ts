import { execFile } from "node:child_process";
import * as Effect from "effect/Effect";
import {
  GitCommandError,
  type VcsCommitFileDiffInput,
  type VcsCommitFileDiffResult,
  type VcsCommitFilesInput,
  type VcsCommitFilesResult,
  type VcsHistoryActionInput,
  type VcsHistoryActionResult,
  type VcsHistoryCommit,
  type VcsHistoryCommitRef,
  type VcsListHistoryInput,
  type VcsListHistoryResult,
} from "@t3tools/contracts";

function runGit(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseDecorations(raw: string): {
  refs: VcsHistoryCommitRef[];
  headRefName: string | null;
} {
  const refs: VcsHistoryCommitRef[] = [];
  let headRefName: string | null = null;
  if (!raw.trim()) return { refs, headRefName };

  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith("HEAD -> ")) {
      const name = token.slice("HEAD -> ".length).trim();
      if (name) {
        headRefName = name;
        refs.push({ id: `refs/heads/${name}`, name, isRemote: false, isHead: true });
      }
      continue;
    }
    if (token === "HEAD" || token.includes(" -> ")) continue;
    if (token.startsWith("tag: ")) {
      const name = token.slice("tag: ".length).trim();
      if (name) refs.push({ id: `refs/tags/${name}`, name, isRemote: false, isHead: false });
      continue;
    }
    if (token.startsWith("origin/") || token.includes("/")) {
      const isRemote = token.startsWith("origin/") || token.startsWith("upstream/");
      refs.push({
        id: isRemote ? `refs/remotes/${token}` : `refs/heads/${token}`,
        name: token,
        isRemote,
        isHead: false,
      });
      continue;
    }
    refs.push({ id: `refs/heads/${token}`, name: token, isRemote: false, isHead: false });
  }
  return { refs, headRefName };
}

function parseNumstat(raw: string): {
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: Array<{ path: string; status: string }>;
} {
  let insertions = 0;
  let deletions = 0;
  const files: Array<{ path: string; status: string }> = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = rawLine.split("\t");
    if (parts.length >= 3) {
      const ins = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
      const del = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
      const filePath = parts.slice(2).join("\t").trim();
      insertions += ins;
      deletions += del;
      if (filePath) {
        const status = ins > 0 && del === 0 ? "A" : del > 0 && ins === 0 ? "D" : "M";
        files.push({ path: filePath, status });
      }
    }
  }

  return {
    filesChanged: files.length,
    insertions,
    deletions,
    files,
  };
}

export function listVcsHistory(
  input: VcsListHistoryInput,
): Effect.Effect<VcsListHistoryResult, GitCommandError> {
  return Effect.tryPromise({
    try: async (): Promise<VcsListHistoryResult> => {
      const limit = input.limit ?? 60;
      const skip = input.skip ?? 0;
      const refArgs =
        input.refs && input.refs.length > 0
          ? [...input.refs]
          : input.allRefs
            ? ["--branches", "--remotes", "--tags"]
            : [];

      const args = [
        "log",
        "--topo-order",
        ...refArgs,
        `--skip=${skip}`,
        "-n",
        String(limit + 1),
        "--pretty=format:%x1e%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ar%x1f%s%x1f%b",
      ];

      let stdout: string;
      try {
        stdout = await runGit(input.cwd, args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("not a git repository") || msg.includes("does not have any commits")) {
          return {
            isRepo: false,
            headRevision: null,
            headRefName: null,
            upstreamRefName: null,
            aheadCount: 0,
            behindCount: 0,
            hasMore: false,
            commits: [],
          };
        }
        throw err;
      }

      const [headRevision, headBranch, upstreamRefName] = await Promise.all([
        runGit(input.cwd, ["rev-parse", "HEAD"])
          .then((s) => s.trim() || null)
          .catch(() => null),
        runGit(input.cwd, ["symbolic-ref", "--short", "HEAD"])
          .then((s) => s.trim() || null)
          .catch(() => null),
        runGit(input.cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
          .then((s) => s.trim() || null)
          .catch(() => null),
      ]);

      let aheadCount = 0;
      let behindCount = 0;
      if (upstreamRefName) {
        const countsRaw = await runGit(input.cwd, [
          "rev-list",
          "--left-right",
          "--count",
          `HEAD...${upstreamRefName}`,
        ]).catch(() => "");
        const [a, b] = countsRaw.trim().split(/\s+/);
        aheadCount = Number(a) || 0;
        behindCount = Number(b) || 0;
      }

      let headRefName: string | null = headBranch;
      const commits: VcsHistoryCommit[] = [];

      for (const record of stdout.split("\x1e")) {
        if (!record.trim()) continue;
        const fields = record.split("\x1f");
        if (fields.length < 8) continue;

        const id = fields[0]?.trim() ?? "";
        const displayId = fields[1]?.trim() ?? "";
        const parentsRaw = fields[2]?.trim() ?? "";
        const refsRaw = fields[3]?.trim() ?? "";
        const author = fields[4]?.trim() ?? "";
        const relativeDate = fields[5]?.trim() ?? "";
        const subject = fields[6]?.trim() ?? "";
        const body = fields[7]?.trim() ?? "";
        const statRaw = fields[8]?.trim() ?? "";

        if (!id || !displayId) continue;

        const { refs, headRefName: parsedHead } = parseDecorations(refsRaw);
        if (parsedHead) headRefName = parsedHead;

        commits.push({
          id,
          displayId,
          parentIds: parentsRaw ? parentsRaw.split(/\s+/).filter(Boolean) : [],
          subject,
          body,
          author,
          relativeDate,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          references: refs,
        });
      }

      const hasMore = commits.length > limit;
      if (hasMore) commits.length = limit;

      return {
        isRepo: true,
        headRevision,
        headRefName,
        upstreamRefName,
        aheadCount,
        behindCount,
        hasMore,
        commits,
      };
    },
    catch: (cause) =>
      new GitCommandError({
        operation: "listVcsHistory",
        command: "git log",
        cwd: input.cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export function getVcsCommitFiles(
  input: VcsCommitFilesInput,
): Effect.Effect<VcsCommitFilesResult, GitCommandError> {
  return Effect.tryPromise({
    try: async (): Promise<VcsCommitFilesResult> => {
      const stdout = await runGit(input.cwd, ["show", "--format=", "--numstat", input.commitId]);
      return parseNumstat(stdout);
    },
    catch: (cause) =>
      new GitCommandError({
        operation: "getVcsCommitFiles",
        command: "git show --numstat",
        cwd: input.cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export function getVcsCommitFileDiff(
  input: VcsCommitFileDiffInput,
): Effect.Effect<VcsCommitFileDiffResult, GitCommandError> {
  return Effect.tryPromise({
    try: async (): Promise<VcsCommitFileDiffResult> => {
      const diff = await runGit(input.cwd, [
        "show",
        "--format=",
        "--patch",
        input.commitId,
        "--",
        input.filePath,
      ]);
      return { diff };
    },
    catch: (cause) =>
      new GitCommandError({
        operation: "getVcsCommitFileDiff",
        command: "git show",
        cwd: input.cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export function runVcsHistoryAction(
  input: VcsHistoryActionInput,
): Effect.Effect<VcsHistoryActionResult, GitCommandError> {
  return Effect.tryPromise({
    try: async (): Promise<VcsHistoryActionResult> => {
      switch (input.action) {
        case "fetch": {
          await runGit(input.cwd, ["fetch", "--all", "--prune"]);
          return { message: "Fetched all remotes" };
        }
        case "checkout": {
          if (!input.target) throw new Error("Missing target revision");
          await runGit(input.cwd, ["checkout", input.target]);
          return { message: `Checked out ${input.target}` };
        }
        case "cherry-pick": {
          if (!input.target) throw new Error("Missing target commit");
          await runGit(input.cwd, ["cherry-pick", input.target]);
          return { message: `Cherry-picked ${input.target}` };
        }
        case "revert": {
          if (!input.target) throw new Error("Missing target commit");
          await runGit(input.cwd, ["revert", "--no-edit", input.target]);
          return { message: `Reverted ${input.target}` };
        }
        case "create-branch": {
          if (!input.branchName || !input.target) {
            throw new Error("Missing branch name or target commit");
          }
          await runGit(input.cwd, ["checkout", "-b", input.branchName, input.target]);
          return { message: `Created branch ${input.branchName}` };
        }
      }
    },
    catch: (cause) =>
      new GitCommandError({
        operation: `runVcsHistoryAction:${input.action}`,
        command: `git ${input.action}`,
        cwd: input.cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}
