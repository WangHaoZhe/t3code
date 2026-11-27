import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ProjectId,
  type VcsHistoryActionKind,
  type VcsHistoryCommit,
  type VcsHistoryCommitFile,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import {
  ArrowDownToLineIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudDownloadIcon,
  CloudIcon,
  CopyIcon,
  CornerLeftUpIcon,
  ExternalLinkIcon,
  FileIcon,
  FilterIcon,
  FolderGit2Icon,
  FolderIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitGraphIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { create } from "zustand";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { toastManager } from "../ui/toast";
import {
  buildHistoryGraphViewModels,
  computeHistoryRowGeometry,
  type HistoryItemViewModel,
} from "./scmHistoryGraph";

const PINNED_REPOS_STORAGE_KEY = "t3code:git-graph-pinned-repos:v1";
const THREAD_REPO_STORAGE_KEY = "t3code:git-graph-repo-by-thread:v1";

function loadPinnedRepoPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_REPOS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function savePinnedRepoPaths(paths: string[]) {
  try {
    window.localStorage.setItem(PINNED_REPOS_STORAGE_KEY, JSON.stringify(paths.slice(0, 20)));
  } catch {
    // ignore storage errors
  }
}

function loadThreadRepoMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(THREAD_REPO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveThreadRepo(threadKey: string, cwd: string | null) {
  try {
    const map = loadThreadRepoMap();
    if (cwd === null) {
      delete map[threadKey];
    } else {
      map[threadKey] = cwd;
    }
    window.localStorage.setItem(THREAD_REPO_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export interface SelectedCommitFileDiff {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly commitId: string;
  readonly displayId: string;
  readonly filePath: string;
}

export const useGitGraphRepoStore = create<{
  repoByThreadKey: Record<string, string>;
  commitFileDiffByThreadKey: Record<string, SelectedCommitFileDiff | null>;
  latestCommitFileDiff: SelectedCommitFileDiff | null;
  setThreadRepo: (threadKey: string, cwd: string | null) => void;
  setCommitFileDiff: (threadKey: string, diff: SelectedCommitFileDiff | null) => void;
}>((set) => ({
  repoByThreadKey: loadThreadRepoMap(),
  commitFileDiffByThreadKey: {},
  latestCommitFileDiff: null,
  setThreadRepo: (threadKey, cwd) => {
    saveThreadRepo(threadKey, cwd);
    set((state) => {
      const next = { ...state.repoByThreadKey };
      if (cwd === null) delete next[threadKey];
      else next[threadKey] = cwd;
      return { repoByThreadKey: next };
    });
  },
  setCommitFileDiff: (threadKey, diff) => {
    set((state) => ({
      commitFileDiffByThreadKey: { ...state.commitFileDiffByThreadKey, [threadKey]: diff },
      latestCommitFileDiff: diff,
    }));
  },
}));

function parentDirOf(p: string): string | null {
  const trimmed = p.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx <= 0) return trimmed.startsWith("/") ? "/" : null;
  return trimmed.slice(0, idx);
}

function repoBasename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

// --- Compressed Directory Tree for Commit Files (VS Code style) ---
interface FileTreeDir {
  kind: "dir";
  name: string;
  key: string;
  children: Array<FileTreeDir | FileTreeLeaf>;
}

interface FileTreeLeaf {
  kind: "file";
  name: string;
  file: VcsHistoryCommitFile;
}

function buildCompressedFileTree(files: ReadonlyArray<VcsHistoryCommitFile>): Array<FileTreeDir | FileTreeLeaf> {
  const root: FileTreeDir = { kind: "dir", name: "", key: "", children: [] };

  for (const file of files) {
    const segments = file.path.split("/").filter(Boolean);
    let current = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      let child = current.children.find(
        (c): c is FileTreeDir => c.kind === "dir" && c.name === seg,
      );
      if (!child) {
        child = {
          kind: "dir",
          name: seg,
          key: current.key ? `${current.key}/${seg}` : seg,
          children: [],
        };
        current.children.push(child);
      }
      current = child;
    }
    current.children.push({
      kind: "file",
      name: segments[segments.length - 1] ?? file.path,
      file,
    });
  }

  function compress(node: FileTreeDir): FileTreeDir {
    const compressedChildren = node.children.map((c) => (c.kind === "dir" ? compress(c) : c));
    compressedChildren.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    if (
      node.name !== "" &&
      compressedChildren.length === 1 &&
      compressedChildren[0]!.kind === "dir"
    ) {
      const only = compressedChildren[0]!;
      return {
        kind: "dir",
        name: `${node.name}/${only.name}`,
        key: only.key,
        children: only.children,
      };
    }
    return { ...node, children: compressedChildren };
  }

  return compress(root).children;
}

function CommitFileTree({
  nodes,
  depth = 0,
  selectedFilePath,
  onSelectFile,
}: {
  nodes: ReadonlyArray<FileTreeDir | FileTreeLeaf>;
  depth?: number;
  selectedFilePath: string | null;
  onSelectFile: (file: VcsHistoryCommitFile) => void;
}) {
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  return (
    <ul className="flex flex-col gap-px">
      {nodes.map((node) => {
        if (node.kind === "dir") {
          const isCollapsed = collapsedDirs[node.key] === true;
          return (
            <li key={`dir:${node.key}`}>
              <button
                type="button"
                style={{ paddingLeft: `${depth * 10 + 4}px` }}
                onClick={() =>
                  setCollapsedDirs((prev) => ({ ...prev, [node.key]: !prev[node.key] }))
                }
                className="flex w-full cursor-pointer items-center gap-1 rounded py-0.5 pr-1 text-left text-[10.5px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                {isCollapsed ? (
                  <ChevronRightIcon className="size-3 shrink-0" />
                ) : (
                  <ChevronDownIcon className="size-3 shrink-0" />
                )}
                <FolderIcon className="size-3 shrink-0 opacity-80" />
                <span className="truncate">{node.name}</span>
              </button>
              {!isCollapsed ? (
                <CommitFileTree
                  nodes={node.children}
                  depth={depth + 1}
                  selectedFilePath={selectedFilePath}
                  onSelectFile={onSelectFile}
                />
              ) : null}
            </li>
          );
        }

        const { file } = node;
        const statusColor =
          file.status === "A"
            ? "text-emerald-400"
            : file.status === "D"
              ? "text-rose-400"
              : "text-amber-400";
        const isSelected = selectedFilePath === file.path;

        return (
          <li key={`file:${file.path}`}>
            <button
              type="button"
              title={file.path}
              style={{ paddingLeft: `${depth * 10 + 16}px` }}
              onClick={() => onSelectFile(file)}
              className={cn(
                "flex w-full cursor-pointer items-center gap-1.5 rounded py-0.5 pr-1.5 text-left text-[10.5px] hover:bg-sidebar-row-hover",
                isSelected && "bg-sidebar-row-hover",
              )}
            >
              <FileIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{node.name}</span>
              <span className={cn("shrink-0 font-mono text-[10px] font-medium", statusColor)}>
                {file.status}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function CommitFileDiffBox({
  environmentId,
  cwd,
  commitId,
  filePath,
  onClose,
  onOpenWorkspaceFile,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  commitId: string;
  filePath: string;
  onClose: () => void;
  onOpenWorkspaceFile: () => void;
}) {
  const gt = useGT();
  const diffQuery = useEnvironmentQuery(
    vcsEnvironment.commitFileDiff({
      environmentId,
      input: { cwd, commitId, filePath },
    }),
  );

  const lines = useMemo(() => {
    const raw = diffQuery.data?.diff ?? "";
    return raw ? raw.split("\n") : [];
  }, [diffQuery.data]);

  return (
    <div className="mt-1.5 rounded border border-sidebar-border/80 bg-sidebar text-[10.5px]">
      <div className="flex items-center justify-between gap-1 border-b border-sidebar-border/60 px-2 py-1">
        <span className="truncate font-mono text-[10px] text-sidebar-foreground" title={filePath}>
          {repoBasename(filePath)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={gt("Open current file in viewer")}
            onClick={onOpenWorkspaceFile}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            <ExternalLinkIcon className="size-2.5" />
          </button>
          <button
            type="button"
            title={gt("Close diff")}
            onClick={onClose}
            className="inline-flex cursor-pointer items-center justify-center rounded p-0.5 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      </div>
      <div className="max-h-56 overflow-auto p-1.5 font-mono text-[10px] leading-relaxed">
        {diffQuery.data == null ? (
          <div className="text-sidebar-muted-foreground">{gt("Loading diff…")}</div>
        ) : lines.length === 0 ? (
          <div className="text-sidebar-muted-foreground">{gt("No textual diff available")}</div>
        ) : (
          lines.map((line, i) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "bg-emerald-500/15 text-emerald-300"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "bg-rose-500/15 text-rose-300"
                  : line.startsWith("@@")
                    ? "text-sky-400"
                    : "text-sidebar-muted-foreground";
            return (
              <div key={i} className={cn("whitespace-pre px-1", cls)}>
                {line || " "}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

function CommitGraphSvg({ vm }: { vm: HistoryItemViewModel }) {
  const geometry = useMemo(() => computeHistoryRowGeometry(vm), [vm]);
  return (
    <svg
      aria-hidden
      width={geometry.width}
      height={geometry.height}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      className="shrink-0"
    >
      {geometry.paths.map((p, idx) => (
        <path
          key={idx}
          d={p.d}
          fill="none"
          stroke={p.stroke}
          strokeWidth={p.strokeWidth}
          strokeLinecap="round"
        />
      ))}
      {geometry.circles.map((c, idx) => (
        <circle
          key={idx}
          cx={c.cx}
          cy={c.cy}
          r={c.r}
          fill={c.fill}
          stroke={c.stroke}
          strokeWidth={c.strokeWidth}
        />
      ))}
    </svg>
  );
}

function DashedStatusDot({ color }: { color: string }) {
  return (
    <svg aria-hidden width={22} height={22} viewBox="0 0 22 22" className="shrink-0">
      <circle
        cx={11}
        cy={11}
        r={4.5}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeDasharray="3,2"
      />
    </svg>
  );
}

interface ProjectGitGraphProps {
  threadKey: string;
  threadRef: { readonly environmentId: EnvironmentId; readonly threadId: string } | null;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  defaultWorkspaceRoot: string;
}

function ProjectGitGraph({
  threadKey,
  threadRef,
  environmentId,
  projectId,
  defaultWorkspaceRoot,
}: ProjectGitGraphProps) {
  const gt = useGT();
  const { handleNewThread } = useHandleNewThread();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);

  const [expanded, setExpanded] = useState(true);
  const selectedCwdOverride = useGitGraphRepoStore(
    (state) => state.repoByThreadKey[threadKey] ?? null,
  );
  const setThreadRepoInStore = useGitGraphRepoStore((state) => state.setThreadRepo);

  const [pinnedRepos, setPinnedRepos] = useState<string[]>(() => loadPinnedRepoPaths());
  const [repoMenuOpen, setRepoMenuOpen] = useState(false);
  const [browsePathInput, setBrowsePathInput] = useState("");

  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "head" | "custom">("all");
  const [selectedFilterRefs, setSelectedFilterRefs] = useState<string[]>([]);

  const [limit, setLimit] = useState(60);
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [creatingBranchForCommit, setCreatingBranchForCommit] = useState<string | null>(null);
  const [newBranchInput, setNewBranchInput] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const activeCwd = selectedCwdOverride ?? defaultWorkspaceRoot;
  const activeRepoLabel = repoBasename(activeCwd);

  const effectiveBrowsePath = browsePathInput.trim() || `${activeCwd.replace(/[\\/]+$/, "")}/`;

  const browseQuery = useEnvironmentQuery(
    repoMenuOpen
      ? filesystemEnvironment.browse({
          environmentId,
          input: {
            partialPath: effectiveBrowsePath,
            cwd: defaultWorkspaceRoot,
          },
        })
      : null,
  );

  const browseEntries = browseQuery.data?.entries ?? [];
  const browseParentPath = browseQuery.data?.parentPath ?? activeCwd;
  const parentOfBrowseDir = parentDirOf(browseParentPath);

  const pinnedSet = useMemo(() => new Set(pinnedRepos), [pinnedRepos]);

  const togglePinRepo = (cwd: string) => {
    const normalized = cwd.replace(/[\\/]+$/, "") || cwd;
    const next = pinnedSet.has(normalized)
      ? pinnedRepos.filter((p) => p !== normalized)
      : [normalized, ...pinnedRepos];
    setPinnedRepos(next);
    savePinnedRepoPaths(next);
  };

  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const pullCommand = useAtomCommand(vcsEnvironment.pull, { reportFailure: false });
  const historyAction = useAtomCommand(vcsEnvironment.historyAction, { reportFailure: false });

  const historyQuery = useEnvironmentQuery(
    vcsEnvironment.listHistory({
      environmentId,
      input: {
        cwd: activeCwd,
        limit,
        allRefs: filterMode === "all",
        ...(filterMode === "custom" && selectedFilterRefs.length > 0
          ? { refs: selectedFilterRefs }
          : {}),
      },
    }),
  );

  const allRefsQuery = useEnvironmentQuery(
    vcsEnvironment.listRefs({
      environmentId,
      input: { cwd: activeCwd, refKind: "all", includeMatchingRemoteRefs: true, limit: 200 },
    }),
  );

  const selectedCommitFilesQuery = useEnvironmentQuery(
    selectedCommitId
      ? vcsEnvironment.commitFiles({
          environmentId,
          input: { cwd: activeCwd, commitId: selectedCommitId },
        })
      : null,
  );

  const historyData = historyQuery.data;
  const allRefs = allRefsQuery.data?.refs ?? [];

  const viewModels = useMemo(
    () =>
      historyData?.isRepo
        ? buildHistoryGraphViewModels(historyData.commits, historyData.headRevision)
        : [],
    [historyData],
  );

  const filteredRefs = useMemo(() => {
    const q = branchQuery.trim().toLowerCase();
    if (!q) return allRefs;
    return allRefs.filter((r) => r.name.toLowerCase().includes(q));
  }, [allRefs, branchQuery]);

  const handleSelectRepo = (cwd: string) => {
    const nextOverride = cwd === defaultWorkspaceRoot ? null : cwd;
    setThreadRepoInStore(threadKey, nextOverride);
    setSelectedCommitId(null);
    setSelectedDiffFile(null);
    setLimit(60);
    setRepoMenuOpen(false);
  };

  const handleOpenTypedPath = (event: FormEvent) => {
    event.preventDefault();
    const raw = browsePathInput.trim();
    if (!raw) return;
    const resolved =
      raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)
        ? raw.replace(/[\\/]+$/, "") || "/"
        : `${defaultWorkspaceRoot.replace(/[\\/]+$/, "")}/${raw.replace(/^[\\/]+|[\\/]+$/g, "")}`;
    handleSelectRepo(resolved);
  };

  const handleRefresh = async () => {
    setBusyKey("refresh");
    try {
      await Promise.all([
        refreshStatus({ environmentId, input: { cwd: activeCwd } }),
        Promise.resolve(historyQuery.refresh()),
      ]);
    } finally {
      setBusyKey(null);
    }
  };

  const runAction = async (
    action: VcsHistoryActionKind,
    target?: string,
    branchName?: string,
  ) => {
    if (!canWriteSourceControl) return;
    setBusyKey(`action:${action}:${target ?? ""}`);
    try {
      const result = await historyAction({
        environmentId,
        input: {
          cwd: activeCwd,
          action,
          ...(target ? { target } : {}),
          ...(branchName ? { branchName } : {}),
        },
      });
      if (AsyncResult.isSuccess(result)) {
        historyQuery.refresh();
        toastManager.add({
          type: "success",
          title: result.value.message,
        });
        if (action === "create-branch") {
          setCreatingBranchForCommit(null);
          setNewBranchInput("");
        }
      } else {
        toastManager.add({
          type: "error",
          title: gt("Git action failed"),
          description: thrownErrorMessage(squashAtomCommandFailure(result)),
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handlePull = async () => {
    if (!canWriteSourceControl) return;
    setBusyKey("pull");
    try {
      const result = await pullCommand({ environmentId, input: { cwd: activeCwd } });
      if (AsyncResult.isSuccess(result)) {
        historyQuery.refresh();
        toastManager.add({
          type: "success",
          title:
            result.value.status === "pulled"
              ? gt("Pulled latest changes")
              : gt("Already up to date"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Could not pull"),
          description: thrownErrorMessage(squashAtomCommandFailure(result)),
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleSwitchBranch = async (refName: string) => {
    if (!canWriteSourceControl) return;
    setBusyKey(`switch:${refName}`);
    try {
      const result = await switchRef({
        environmentId,
        input: { cwd: activeCwd, refName },
      });
      if (AsyncResult.isSuccess(result)) {
        setBranchMenuOpen(false);
        historyQuery.refresh();
        toastManager.add({
          type: "success",
          title: gt("Switched branch"),
          description: refName,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Could not switch branch"),
          description: thrownErrorMessage(squashAtomCommandFailure(result)),
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const toggleFilterRef = (refName: string) => {
    setFilterMode("custom");
    setSelectedFilterRefs((prev) =>
      prev.includes(refName) ? prev.filter((r) => r !== refName) : [...prev, refName],
    );
  };

  const handleCopyHash = async (commit: VcsHistoryCommit) => {
    await writeTextToClipboard(commit.displayId);
    toastManager.add({
      type: "success",
      title: gt("Copied commit hash"),
      description: commit.displayId,
    });
  };

  const handleStartThreadAtBranch = (branch: string) => {
    void handleNewThread(scopeProjectRef(environmentId, projectId), {
      branch,
      worktreePath: null,
      envMode: "worktree",
    });
  };

  const openWorkspaceFileInViewer = (filePath: string) => {
    const parts = threadKey.split(":");
    const tid = parts[1];
    if (!tid || tid === "draft" || tid === "project") return;
    const base = defaultWorkspaceRoot.replace(/[\\/]+$/, "");
    const absPath = `${activeCwd.replace(/[\\/]+$/, "")}/${filePath}`;
    const rel = absPath.startsWith(`${base}/`) ? absPath.slice(base.length + 1) : absPath;
    useRightPanelStore.getState().openFile(scopeThreadRef(environmentId, tid as never), rel);
  };

  const aheadCount = historyData?.aheadCount ?? 0;
  const behindCount = historyData?.behindCount ?? 0;

  return (
    <section
      aria-label={gt("Git Graph")}
      className="border-t border-sidebar-border/60 px-2 py-1.5 text-xs"
    >
      <div className="flex items-center justify-between gap-1 px-1 py-0.5">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex shrink-0 cursor-pointer items-center gap-1 text-left font-medium text-sidebar-muted-foreground hover:text-sidebar-foreground"
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0" />
          )}
          <GitGraphIcon className="size-3.5 shrink-0" />
          <span>{gt("Graph")}</span>
        </button>

        <button
          type="button"
          title={activeCwd}
          onClick={() => {
            setExpanded(true);
            setBranchMenuOpen(false);
            setRepoMenuOpen((prev) => {
              const next = !prev;
              if (next) setBrowsePathInput(`${activeCwd.replace(/[\\/]+$/, "")}/`);
              return next;
            });
          }}
          className={cn(
            "flex h-5 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            repoMenuOpen && "bg-sidebar-row-hover text-sidebar-foreground",
          )}
        >
          <FolderGit2Icon className="size-3 shrink-0 opacity-80" />
          <span className="truncate">{activeRepoLabel}</span>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={gt("Branches & filter")}
            onClick={() => {
              setExpanded(true);
              setRepoMenuOpen(false);
              setBranchMenuOpen((prev) => !prev);
            }}
            className={cn(
              "flex h-5 max-w-[82px] cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              branchMenuOpen && "bg-sidebar-row-hover text-sidebar-foreground",
            )}
          >
            {filterMode === "custom" ? (
              <FilterIcon className="size-3 shrink-0 text-blue-400" />
            ) : (
              <GitBranchIcon className="size-3 shrink-0" />
            )}
            <span className="truncate">
              {filterMode === "custom"
                ? `${selectedFilterRefs.length}`
                : (historyData?.headRefName ?? gt("Branches"))}
            </span>
          </button>
          {canWriteSourceControl ? (
            <>
              <button
                type="button"
                title={gt("Fetch all remotes")}
                disabled={busyKey === "action:fetch:"}
                onClick={() => void runAction("fetch")}
                className="flex size-5 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:opacity-50"
              >
                <CloudDownloadIcon className="size-3" />
              </button>
              <button
                type="button"
                title={gt("Pull")}
                disabled={busyKey === "pull"}
                onClick={() => void handlePull()}
                className="flex size-5 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:opacity-50"
              >
                <ArrowDownToLineIcon className="size-3" />
              </button>
            </>
          ) : null}
          <button
            type="button"
            title={gt("Refresh graph")}
            disabled={busyKey === "refresh"}
            onClick={() => void handleRefresh()}
            className="flex size-5 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:opacity-50"
          >
            <RefreshCwIcon className={cn("size-3", busyKey === "refresh" && "animate-spin")} />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-1 flex flex-col gap-1">
          {repoMenuOpen ? (
            <div className="rounded-md border border-sidebar-border/80 bg-sidebar-accent/30 p-1.5">
              <form onSubmit={handleOpenTypedPath} className="mb-1.5 flex items-center gap-1">
                <input
                  type="text"
                  value={browsePathInput}
                  onChange={(e) => setBrowsePathInput(e.target.value)}
                  placeholder={gt("Type path to browse folders…")}
                  className="h-6 min-w-0 flex-1 rounded border border-sidebar-border/70 bg-sidebar px-1.5 font-mono text-[10.5px] text-sidebar-foreground outline-none focus:border-sidebar-ring"
                />
                <button
                  type="submit"
                  disabled={browsePathInput.trim().length === 0}
                  className="h-6 shrink-0 cursor-pointer rounded bg-sidebar-primary px-2 text-[10.5px] font-medium text-sidebar-primary-foreground disabled:opacity-50"
                >
                  {gt("Open")}
                </button>
              </form>

              {pinnedRepos.length > 0 ? (
                <div className="mb-1.5 border-b border-sidebar-border/50 pb-1">
                  <div className="px-1.5 pb-0.5 text-[10px] font-medium text-sidebar-muted-foreground">
                    {gt("Pinned")}
                  </div>
                  <ul className="flex max-h-24 flex-col gap-px overflow-y-auto">
                    {pinnedRepos.map((cwd) => {
                      const isActive = cwd === activeCwd;
                      return (
                        <li
                          key={`pin:${cwd}`}
                          className="group flex items-center gap-1 rounded px-1 hover:bg-sidebar-row-hover"
                        >
                          <button
                            type="button"
                            title={cwd}
                            onClick={() => handleSelectRepo(cwd)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left text-[11px]"
                          >
                            {isActive ? (
                              <CheckIcon className="size-3 shrink-0 text-emerald-500" />
                            ) : (
                              <FolderGit2Icon className="size-3 shrink-0 text-sidebar-muted-foreground" />
                            )}
                            <span className="truncate font-medium text-sidebar-foreground">
                              {repoBasename(cwd)}
                            </span>
                          </button>
                          <button
                            type="button"
                            title={gt("Unpin folder")}
                            onClick={() => togglePinRepo(cwd)}
                            className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-amber-400 hover:bg-sidebar-accent"
                          >
                            <StarIcon className="size-3 fill-current" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              <div className="mb-0.5 flex items-center justify-between gap-1 px-1.5 text-[10px] text-sidebar-muted-foreground">
                <span className="truncate font-mono" title={browseParentPath}>
                  {browseParentPath}
                </span>
                {parentOfBrowseDir && parentOfBrowseDir !== browseParentPath ? (
                  <button
                    type="button"
                    title={gt("Parent folder")}
                    onClick={() =>
                      setBrowsePathInput(
                        parentOfBrowseDir === "/" ? "/" : `${parentOfBrowseDir}/`,
                      )
                    }
                    className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <CornerLeftUpIcon className="size-2.5" />
                    <span>..</span>
                  </button>
                ) : null}
              </div>

              <ul className="flex max-h-40 flex-col gap-px overflow-y-auto">
                {browseEntries.map((entry) => {
                  const isActive = entry.fullPath === activeCwd;
                  const isPinned = pinnedSet.has(entry.fullPath);
                  return (
                    <li
                      key={entry.fullPath}
                      className="group flex items-center gap-0.5 rounded px-1 hover:bg-sidebar-row-hover"
                    >
                      <button
                        type="button"
                        title={entry.fullPath}
                        onClick={() => handleSelectRepo(entry.fullPath)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left text-[11px] text-sidebar-foreground"
                      >
                        {isActive ? (
                          <CheckIcon className="size-3 shrink-0 text-emerald-500" />
                        ) : (
                          <FolderIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
                        )}
                        <span className="truncate">{entry.name}</span>
                      </button>
                      <button
                        type="button"
                        title={isPinned ? gt("Unpin folder") : gt("Pin to favorites")}
                        onClick={() => togglePinRepo(entry.fullPath)}
                        className={cn(
                          "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-sidebar-accent",
                          isPinned
                            ? "text-amber-400"
                            : "text-sidebar-muted-foreground opacity-0 group-hover:opacity-100",
                        )}
                      >
                        <StarIcon className={cn("size-3", isPinned && "fill-current")} />
                      </button>
                      <button
                        type="button"
                        title={gt("Browse inside folder")}
                        onClick={() => setBrowsePathInput(`${entry.fullPath}/`)}
                        className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
                      >
                        <ChevronRightIcon className="size-3" />
                      </button>
                    </li>
                  );
                })}
                {browseEntries.length === 0 ? (
                  <li className="px-2 py-1.5 text-[10.5px] text-sidebar-muted-foreground">
                    {gt("No matching folders")}
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}

          {branchMenuOpen ? (
            <div className="rounded-md border border-sidebar-border/80 bg-sidebar-accent/30 p-1.5">
              <div className="mb-1.5 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setFilterMode("all");
                    setSelectedFilterRefs([]);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-1.5 py-0.5 text-[10px]",
                    filterMode === "all"
                      ? "bg-sidebar-primary text-sidebar-primary-foreground"
                      : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover",
                  )}
                >
                  {gt("All")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilterMode("head");
                    setSelectedFilterRefs([]);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-1.5 py-0.5 text-[10px]",
                    filterMode === "head"
                      ? "bg-sidebar-primary text-sidebar-primary-foreground"
                      : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover",
                  )}
                >
                  {gt("HEAD")}
                </button>
                <span className="ml-auto text-[10px] text-sidebar-muted-foreground">
                  {gt("Check to filter")}
                </span>
              </div>

              <div className="mb-1 flex items-center gap-1.5 rounded border border-sidebar-border/70 bg-sidebar px-1.5 py-0.5">
                <SearchIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
                <input
                  type="text"
                  value={branchQuery}
                  onChange={(e) => setBranchQuery(e.target.value)}
                  placeholder={gt("Filter local & remote branches…")}
                  className="h-5 min-w-0 flex-1 bg-transparent text-[11px] text-sidebar-foreground outline-none"
                />
              </div>
              <ul className="flex max-h-36 flex-col gap-px overflow-y-auto">
                {filteredRefs.map((ref) => {
                  const isChecked = selectedFilterRefs.includes(ref.name);
                  return (
                    <li
                      key={`${ref.isRemote ? "remote:" : "local:"}${ref.name}`}
                      className="flex items-center gap-1 rounded px-1 hover:bg-sidebar-row-hover"
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleFilterRef(ref.name)}
                        className="size-3 shrink-0 cursor-pointer accent-blue-500"
                        title={gt("Include branch in graph")}
                      />
                      <button
                        type="button"
                        disabled={busyKey === `switch:${ref.name}` || !canWriteSourceControl}
                        onClick={() => void handleSwitchBranch(ref.name)}
                        title={gt("Switch to branch")}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left text-[11px] text-sidebar-muted-foreground hover:text-sidebar-foreground disabled:opacity-50"
                      >
                        {ref.current ? (
                          <CheckIcon className="size-3 shrink-0 text-emerald-500" />
                        ) : ref.isRemote ? (
                          <CloudIcon className="size-3 shrink-0 opacity-75" />
                        ) : (
                          <GitBranchIcon className="size-3 shrink-0 opacity-75" />
                        )}
                        <span className="truncate">{ref.name}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {historyData != null && !historyData.isRepo ? (
            <div className="px-2 py-2 text-[11px] text-sidebar-muted-foreground">
              {gt("Not a Git repository. Click the repo name above to select a sub-repository.")}
            </div>
          ) : (
            <div className="flex flex-col">
              {aheadCount > 0 ? (
                <div className="flex h-[22px] items-center gap-1 px-1 text-[11px] text-sidebar-muted-foreground">
                  <DashedStatusDot color="#3b82f6" />
                  <span className="truncate">
                    {gt("Outgoing Changes")} ({aheadCount})
                  </span>
                  {historyData?.headRefName ? (
                    <span className="truncate text-[10px] opacity-75">
                      {historyData.headRefName}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {behindCount > 0 ? (
                <div className="flex h-[22px] items-center gap-1 px-1 text-[11px] text-sidebar-muted-foreground">
                  <DashedStatusDot color="#b066d9" />
                  <span className="truncate">
                    {gt("Incoming Changes")} ({behindCount})
                  </span>
                  {historyData?.upstreamRefName ? (
                    <span className="truncate text-[10px] opacity-75">
                      {historyData.upstreamRefName}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <ul className="flex max-h-72 flex-col overflow-y-auto">
                {viewModels.map((vm) => {
                  const { commit } = vm;
                  const isSelected = selectedCommitId === commit.id;
                  const commitFilesData = isSelected ? selectedCommitFilesQuery.data : null;
                  const resolvedFiles = commitFilesData?.files ?? commit.files ?? [];
                  const resolvedFilesChanged = commitFilesData?.filesChanged ?? commit.filesChanged;
                  const resolvedInsertions = commitFilesData?.insertions ?? commit.insertions;
                  const resolvedDeletions = commitFilesData?.deletions ?? commit.deletions;
                  const fileTreeNodes =
                    isSelected && resolvedFiles.length > 0
                      ? buildCompressedFileTree(resolvedFiles)
                      : null;
                  const hoverTooltip = [
                    `${commit.author} · ${commit.relativeDate} (${commit.displayId})`,
                    commit.subject,
                    commit.body ? `\n${commit.body}` : "",
                  ]
                    .filter(Boolean)
                    .join("\n");

                  return (
                    <li key={commit.id} className="list-none">
                      <button
                        type="button"
                        title={hoverTooltip}
                        onClick={() => {
                          setSelectedCommitId((prev) => (prev === commit.id ? null : commit.id));
                          setSelectedDiffFile(null);
                          setCreatingBranchForCommit(null);
                        }}
                        className={cn(
                          "flex h-[22px] w-full cursor-pointer items-center gap-1 rounded px-1 text-left hover:bg-sidebar-row-hover",
                          isSelected && "bg-sidebar-row-hover",
                        )}
                      >
                        <CommitGraphSvg vm={vm} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate text-[11.5px]",
                            vm.kind === "HEAD"
                              ? "font-medium text-sidebar-foreground"
                              : "text-sidebar-foreground/85",
                          )}
                        >
                          {commit.subject}
                        </span>
                        {commit.references.slice(0, 2).map((ref) => (
                          <span
                            key={ref.id}
                            className={cn(
                              "inline-flex max-w-[92px] shrink-0 items-center gap-1 truncate rounded px-1.5 py-px text-[10px] font-medium",
                              ref.isRemote
                                ? "bg-purple-500/20 text-purple-300"
                                : "bg-blue-500/20 text-blue-300",
                            )}
                          >
                            {ref.isRemote ? (
                              <CloudIcon className="size-2.5 shrink-0" />
                            ) : (
                              <GitBranchIcon className="size-2.5 shrink-0" />
                            )}
                            <span className="truncate">{ref.name}</span>
                          </span>
                        ))}
                      </button>

                      {isSelected ? (
                        <div className="mx-1 my-1 rounded-md border border-sidebar-border/70 bg-sidebar-accent/35 p-2 text-[11px]">
                          <div className="mb-1 flex items-center justify-between gap-2 text-sidebar-muted-foreground">
                            <span className="truncate font-medium text-sidebar-foreground">
                              {commit.author}
                            </span>
                            <span className="shrink-0">{commit.relativeDate}</span>
                          </div>
                          <p className="mb-1 font-medium leading-snug text-sidebar-foreground">
                            {commit.subject}
                          </p>
                          {commit.body ? (
                            <p className="mb-1.5 whitespace-pre-wrap text-[10.5px] leading-snug text-sidebar-muted-foreground">
                              {commit.body}
                            </p>
                          ) : null}
                          <div className="mb-1.5 text-[10.5px] text-sidebar-muted-foreground">
                            {commitFilesData == null ? (
                              <span>{gt("Loading changed files…")}</span>
                            ) : (
                              <>
                                {resolvedFilesChanged} files ·{" "}
                                <span className="text-emerald-400">+{resolvedInsertions}</span>{" "}
                                <span className="text-rose-400">-{resolvedDeletions}</span>
                              </>
                            )}
                          </div>

                          {fileTreeNodes ? (
                            <div className="mb-2 max-h-44 overflow-y-auto border-y border-sidebar-border/50 py-1">
                              <CommitFileTree
                                nodes={fileTreeNodes}
                                selectedFilePath={selectedDiffFile}
                                onSelectFile={(file) => {
                                  setSelectedDiffFile(file.path);
                                  useGitGraphRepoStore.getState().setCommitFileDiff(threadKey, {
                                    environmentId,
                                    cwd: activeCwd,
                                    commitId: commit.id,
                                    displayId: commit.displayId,
                                    filePath: file.path,
                                  });
                                  if (threadRef) {
                                    useRightPanelStore
                                      .getState()
                                      .open(
                                        scopeThreadRef(
                                          threadRef.environmentId,
                                          threadRef.threadId as never,
                                        ),
                                        "diff",
                                      );
                                  }
                                }}
                              />
                            </div>
                          ) : null}

                          {creatingBranchForCommit === commit.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (newBranchInput.trim()) {
                                  void runAction("create-branch", commit.id, newBranchInput.trim());
                                }
                              }}
                              className="my-1.5 flex items-center gap-1"
                            >
                              <input
                                type="text"
                                value={newBranchInput}
                                onChange={(e) => setNewBranchInput(e.target.value)}
                                placeholder={gt("New branch name…")}
                                className="h-6 min-w-0 flex-1 rounded border border-sidebar-border/70 bg-sidebar px-1.5 text-[10.5px] text-sidebar-foreground outline-none"
                              />
                              <button
                                type="submit"
                                className="h-6 cursor-pointer rounded bg-sidebar-primary px-2 text-[10px] font-medium text-sidebar-primary-foreground"
                              >
                                {gt("Create")}
                              </button>
                            </form>
                          ) : null}

                          <div className="mt-2 flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleCopyHash(commit)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded border border-sidebar-border/80 bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-sidebar-foreground hover:bg-sidebar-row-hover"
                            >
                              <GitCommitHorizontalIcon className="size-3" />
                              <span>{commit.displayId}</span>
                              <CopyIcon className="size-2.5 opacity-70" />
                            </button>
                            {canWriteSourceControl ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void runAction("checkout", commit.id)}
                                  className="cursor-pointer rounded border border-sidebar-border/70 px-1.5 py-0.5 text-[10px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                >
                                  {gt("Checkout")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void runAction("cherry-pick", commit.id)}
                                  className="cursor-pointer rounded border border-sidebar-border/70 px-1.5 py-0.5 text-[10px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                >
                                  {gt("Cherry-pick")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void runAction("revert", commit.id)}
                                  className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-sidebar-border/70 px-1.5 py-0.5 text-[10px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                >
                                  <RotateCcwIcon className="size-2.5" />
                                  <span>{gt("Revert")}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCreatingBranchForCommit((prev) =>
                                      prev === commit.id ? null : commit.id,
                                    )
                                  }
                                  className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-sidebar-border/70 px-1.5 py-0.5 text-[10px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                >
                                  <PlusIcon className="size-2.5" />
                                  <span>{gt("Branch")}</span>
                                </button>
                              </>
                            ) : null}
                            {historyData?.headRefName ? (
                              <button
                                type="button"
                                onClick={() => handleStartThreadAtBranch(historyData.headRefName!)}
                                className="ml-auto cursor-pointer rounded bg-sidebar-primary px-1.5 py-0.5 text-[10px] font-medium text-sidebar-primary-foreground hover:opacity-90"
                              >
                                {gt("New thread")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>

              {historyData?.hasMore ? (
                <button
                  type="button"
                  onClick={() => setLimit((prev) => Math.min(prev + 60, 200))}
                  className="mt-1 w-full cursor-pointer rounded py-1 text-center text-[10.5px] text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                >
                  {gt("Load more commits")}
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function SidebarGitGraphSection({
  threadRef,
}: {
  threadRef?: { readonly environmentId: EnvironmentId; readonly threadId: string };
} = {}) {
  const projects = useProjects();
  const { activeThread, activeDraftThread, defaultProjectRef } = useHandleNewThread();

  const liveProjects = useMemo(
    () => projects.filter((p) => p.archivedAt == null),
    [projects],
  );

  const activeProject = useMemo(() => {
    if (liveProjects.length === 0) return null;

    if (activeThread) {
      const match = liveProjects.find(
        (p) => p.environmentId === activeThread.environmentId && p.id === activeThread.projectId,
      );
      if (match) return match;
    }
    if (activeDraftThread) {
      const match = liveProjects.find(
        (p) =>
          p.environmentId === activeDraftThread.environmentId &&
          p.id === activeDraftThread.projectId,
      );
      if (match) return match;
    }
    if (defaultProjectRef) {
      const match = liveProjects.find(
        (p) =>
          p.environmentId === defaultProjectRef.environmentId &&
          p.id === defaultProjectRef.projectId,
      );
      if (match) return match;
    }
    return liveProjects[0] ?? null;
  }, [liveProjects, activeThread, activeDraftThread, defaultProjectRef]);

  if (!activeProject) return null;

  const resolvedThreadRef =
    threadRef ??
    (activeThread
      ? { environmentId: activeThread.environmentId, threadId: activeThread.id }
      : null);

  const threadKey = resolvedThreadRef
    ? `${resolvedThreadRef.environmentId}:${resolvedThreadRef.threadId}`
    : activeDraftThread
      ? `${activeDraftThread.environmentId}:draft:${activeDraftThread.projectId}`
      : `${activeProject.environmentId}:project:${activeProject.id}`;

  return (
    <ProjectGitGraph
      key={threadKey}
      threadKey={threadKey}
      threadRef={resolvedThreadRef}
      environmentId={activeProject.environmentId}
      projectId={activeProject.id}
      defaultWorkspaceRoot={activeProject.workspaceRoot}
    />
  );
}
