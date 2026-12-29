import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

const MAX_DIFF_CHARS = 8_000;

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function runGit(
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        const code = typeof err?.code === "number" ? err.code : error ? 1 : 0;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          code,
        });
      },
    ).on("error", (error) => reject(error));
  });
}

export async function gitText(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`);
  }
  return result.stdout;
}

export async function workspacePath(): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || folder.uri.scheme !== "file") return undefined;
  return folder.uri.fsPath;
}

export async function findGitRoot(folderPath?: string): Promise<string | undefined> {
  const cwd = folderPath ?? (await workspacePath());
  if (!cwd) return undefined;
  try {
    const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (result.code !== 0) return undefined;
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface GitChangedFile {
  path: string;
  status: string;
}

export interface GitStatusInfo {
  root: string;
  branch: string;
  detached: boolean;
  merging: boolean;
  rebasing: boolean;
  cherryPicking: boolean;
  changed: GitChangedFile[];
  staged: GitChangedFile[];
  unstaged: GitChangedFile[];
  untracked: string[];
}

async function refExists(root: string, ref: string): Promise<boolean> {
  const result = await runGit(root, ["rev-parse", "-q", "--verify", ref]);
  return result.code === 0;
}

export async function getGitStatus(root: string): Promise<GitStatusInfo> {
  const branchResult = await runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = branchResult.stdout.trim();
  const statusResult = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (statusResult.code !== 0) {
    throw new Error(statusResult.stderr.trim() || "git status failed");
  }
  const tokens = statusResult.stdout.split("\0");
  const changed: GitChangedFile[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    index += 1;
    if (token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    const filePath = token.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") index += 1; // skip rename source
    changed.push({ path: filePath, status: `${x}${y}` });
  }
  const staged = changed.filter((file) => !file.status.startsWith("??") && file.status[0] !== " ");
  const unstaged = changed.filter((file) => file.status.startsWith("??") || file.status[1] !== " ");
  const untracked = changed.filter((file) => file.status === "??").map((file) => file.path);
  return {
    root,
    branch: branch || "HEAD",
    detached: !branch,
    merging: await refExists(root, "MERGE_HEAD"),
    rebasing:
      (await refExists(root, "REBASE_HEAD")) ||
      (await refExists(root, "refs/rebase-merge")) ||
      (await refExists(root, "refs/rebase-apply")),
    cherryPicking: await refExists(root, "CHERRY_PICK_HEAD"),
    changed,
    staged,
    unstaged,
    untracked,
  };
}

function clipText(text: string, maxChars = MAX_DIFF_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… (diff truncated at ${maxChars} chars)`;
}

/** Diff of tracked changes against HEAD plus synthetic diffs for untracked files. */
export async function getWorkingDiff(root: string, maxChars = MAX_DIFF_CHARS): Promise<string> {
  let diff = "";
  const head = await runGit(root, ["rev-parse", "-q", "--verify", "HEAD"]);
  if (head.code === 0) {
    const result = await runGit(root, ["diff", "--no-ext-diff", "--no-color", "--unified=2", "HEAD", "--"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    diff = result.stdout;
  } else {
    const result = await runGit(root, ["diff", "--no-ext-diff", "--no-color", "--unified=2", "--"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    diff = result.stdout;
  }
  const status = await getGitStatus(root);
  let remaining = Math.max(0, maxChars - diff.length);
  for (const rel of status.untracked) {
    if (remaining <= 0) break;
    const full = path.join(root, rel);
    try {
      const stat = await fs.promises.stat(full);
      if (!stat.isFile() || stat.size > 200_000) continue;
      const content = await fs.promises.readFile(full, "utf8");
      if (content.includes("\0")) continue;
      const lines = content.split(/\r?\n/);
      const body = lines.map((line) => `+${line}`).join("\n");
      const block = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
      if (block.length > remaining) {
        diff += `\n${block.slice(0, remaining)}\n… (truncated)`;
        remaining = 0;
      } else {
        diff += `\n${block}`;
        remaining -= block.length;
      }
    } catch {
      // ignore unreadable file
    }
  }
  return clipText(diff, maxChars);
}

export async function getStagedDiff(root: string, maxChars = MAX_DIFF_CHARS): Promise<string> {
  const result = await runGit(
    root,
    ["diff", "--cached", "--no-ext-diff", "--no-color", "--unified=2", "--"],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return clipText(result.stdout, maxChars);
}

export async function getRecentCommitSubjects(root: string, count = 30): Promise<string[]> {
  const result = await runGit(root, ["log", `-${count}`, "--pretty=format:%s"]);
  if (result.code !== 0) return [];
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export async function commitSelectedFiles(
  root: string,
  message: string,
  files?: readonly string[],
  options: { stageAll?: boolean } = {},
): Promise<{ hash: string; committed: string[] }> {
  const trimmed = message.trim();
  if (!trimmed) throw new Error("Commit message is empty.");
  const status = await getGitStatus(root);
  let selected: string[];
  if (options.stageAll) {
    const addAll = await runGit(root, ["add", "-A"]);
    if (addAll.code !== 0) {
      throw new Error(`git add failed: ${addAll.stderr.trim() || addAll.stdout.trim()}`);
    }
    const after = await getGitStatus(root);
    selected = [
      ...new Set([
        ...after.staged.map((file) => file.path),
        ...after.changed.map((file) => file.path),
      ]),
    ];
  } else if (files && files.length > 0) {
    selected = files.map((file) => {
      const resolved = path.resolve(root, file);
      const rel = path.relative(root, resolved).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Refusing to commit a path outside the repository: ${file}`);
      }
      return rel;
    });
  } else {
    selected = status.changed.map((file) => file.path);
  }
  selected = [...new Set(selected)];
  if (selected.length === 0) throw new Error("There are no changes to commit.");
  if (!options.stageAll) {
    const add = await runGit(root, ["add", "-A", "--", ...selected]);
    if (add.code !== 0) {
      throw new Error(`git add failed: ${add.stderr.trim() || add.stdout.trim()}`);
    }
  }
  const commitArgs = options.stageAll
    ? ["commit", "-m", trimmed]
    : ["commit", "-m", trimmed, "--", ...selected];
  const commit = await runGit(root, commitArgs, {
    timeoutMs: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (commit.code !== 0) {
    throw new Error(`git commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`);
  }
  const hash = (await runGit(root, ["rev-parse", "--short", "HEAD"])).stdout.trim();
  return { hash, committed: selected };
}

export async function undoCommit(root: string, expectedHash: string): Promise<void> {
  const head = (await runGit(root, ["rev-parse", "HEAD"])).stdout.trim();
  if (!head || !head.startsWith(expectedHash)) {
    throw new Error("HEAD changed since that commit; refusing to undo it.");
  }
  const parent = await runGit(root, ["rev-parse", "-q", "--verify", "HEAD~1"]);
  if (parent.code !== 0) {
    throw new Error("Cannot undo the repository's initial commit automatically.");
  }
  const reset = await runGit(root, ["reset", "--mixed", "HEAD~1"]);
  if (reset.code !== 0) throw new Error(reset.stderr.trim() || "git reset failed");
}

/** Fill VS Code's native Source Control commit box when the git extension is available. */
export async function setScmInputBox(root: string, message: string): Promise<boolean> {
  try {
    const extension = vscode.extensions.getExtension<{
      getAPI(version: 1): { repositories: Array<{ rootUri: vscode.Uri; inputBox: { value: string } }> };
    }>("vscode.git");
    if (!extension) return false;
    const api = extension.isActive ? extension.exports : await extension.activate();
    const target = api
      .getAPI(1)
      .repositories.find((repo) => repo.rootUri.fsPath === root || root.startsWith(repo.rootUri.fsPath));
    if (!target) return false;
    target.inputBox.value = message;
    return true;
  } catch {
    return false;
  }
}
