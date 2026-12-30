import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  GITHUB_LATEST_RELEASE_API,
  GITHUB_RELEASES_URL,
  VSCODE_VSIX_ASSET,
  isNewerVersion,
  parseLatestRelease,
  releaseAssetUrl,
  type GitHubRelease,
} from "@gemini-vscode/core";

const LAST_CHECK_KEY = "geminiWeb.update.lastCheckAt";
const LAST_NOTIFIED_KEY = "geminiWeb.update.lastNotifiedVersion";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 15_000;
const RETRY_INTERVAL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;
const INSTALL_TIMEOUT_MS = 120_000;

export const CHECK_FOR_UPDATES_COMMAND = "geminiWeb.checkForUpdates";

interface ReleaseUpdaterDeps {
  log: (message: string) => void;
  globalState: vscode.Memento;
  extensionVersion: string;
  storageDir: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchJsonWithTimeout(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "gemini-web-vscode-updater",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) {
      throw new Error(`GitHub API returned HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatestRelease(): Promise<GitHubRelease> {
  const release = parseLatestRelease(await fetchJsonWithTimeout(GITHUB_LATEST_RELEASE_API));
  if (!release) {
    throw new Error("Latest GitHub release has no valid version tag.");
  }
  return release;
}

async function downloadVsix(url: string, targetPath: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        Accept: "application/octet-stream",
        "User-Agent": "gemini-web-vscode-updater",
      },
    });
    if (!response.ok) {
      throw new Error(`VSIX download returned HTTP ${response.status}`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
      throw new Error("Downloaded file is not a VSIX archive.");
    }
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, data);
  } finally {
    clearTimeout(timer);
  }
}

function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env,
        timeout: INSTALL_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (error) {
          reject(new Error(output || error.message));
          return;
        }
        resolve(output);
      },
    );
  });
}

async function installVsix(vsixPath: string): Promise<string> {
  const cliJs = path.join(vscode.env.appRoot, "out", "cli.js");
  const args = ["--install-extension", vsixPath, "--force"];
  if (fs.existsSync(cliJs)) {
    return runCommand(process.execPath, [cliJs, ...args], {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
    });
  }
  const commands =
    process.platform === "win32" ? ["code.cmd", "code"] : ["code", "code-insiders"];
  let lastError: unknown;
  for (const command of commands) {
    try {
      return await runCommand(command, args, process.env);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export class ReleaseUpdater implements vscode.Disposable {
  private readonly deps: ReleaseUpdaterDeps;
  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setInterval> | undefined;
  private installing = false;

  constructor(deps: ReleaseUpdaterDeps) {
    this.deps = deps;
  }

  dispose(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.initialTimer = undefined;
    this.retryTimer = undefined;
  }

  startAutoCheck(): void {
    const check = (): void => {
      const enabled = vscode.workspace
        .getConfiguration("geminiWeb")
        .get<boolean>("update.autoCheck", true);
      if (!enabled) return;
      const last = this.deps.globalState.get<number>(LAST_CHECK_KEY) ?? 0;
      if (Date.now() - last < CHECK_INTERVAL_MS) return;
      void this.checkForUpdates(false);
    };
    this.initialTimer = setTimeout(check, INITIAL_DELAY_MS);
    // Re-check hourly so long-running windows still pick up the daily check.
    this.retryTimer = setInterval(check, RETRY_INTERVAL_MS);
  }

  async checkForUpdates(manual: boolean): Promise<void> {
    if (manual) {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Gemini Web: checking GitHub Releases for updates…",
        },
        async () => {
          try {
            await this.promptIfUpdate(true);
          } catch (error) {
            const message = errorMessage(error);
            this.deps.log(`update check failed: ${message}`);
            const choice = await vscode.window.showErrorMessage(
              `Could not check GitHub Releases for Gemini Web updates: ${message}`,
              "Open Releases",
            );
            if (choice === "Open Releases") {
              await vscode.env.openExternal(vscode.Uri.parse(GITHUB_RELEASES_URL));
            }
          }
        },
      );
      return;
    }
    try {
      await this.promptIfUpdate(false);
    } catch (error) {
      // Auto checks stay quiet so offline/proxy failures never interrupt the user.
      this.deps.log(`update check failed: ${errorMessage(error)}`);
    }
  }

  private async promptIfUpdate(manual: boolean): Promise<void> {
    const current = this.deps.extensionVersion;
    const release = await fetchLatestRelease();
    await this.deps.globalState.update(LAST_CHECK_KEY, Date.now());
    this.deps.log(`update check: current=v${current} latest=${release.tag}`);
    if (!isNewerVersion(release.version, current)) {
      if (manual) {
        void vscode.window.showInformationMessage(
          `Gemini Web is up to date (v${current}).`,
        );
      }
      return;
    }
    if (!manual) {
      const notified = this.deps.globalState.get<string>(LAST_NOTIFIED_KEY);
      if (notified === release.tag) return;
      await this.deps.globalState.update(LAST_NOTIFIED_KEY, release.tag);
    }
    const choice = await vscode.window.showInformationMessage(
      `Gemini Web ${release.tag} is available on GitHub Releases (current v${current}).`,
      "Install Update",
      "Open Release",
    );
    if (choice === "Open Release") {
      await vscode.env.openExternal(
        vscode.Uri.parse(release.htmlUrl || GITHUB_RELEASES_URL),
      );
      return;
    }
    if (choice === "Install Update") {
      await this.installUpdate(release);
    }
  }

  private async installUpdate(release: GitHubRelease): Promise<void> {
    if (this.installing) return;
    this.installing = true;
    const url = releaseAssetUrl(release, VSCODE_VSIX_ASSET);
    if (!url) {
      this.installing = false;
      void vscode.window.showErrorMessage(
        `GitHub release ${release.tag} has no ${VSCODE_VSIX_ASSET} asset.`,
      );
      return;
    }
    const target = path.join(
      this.deps.storageDir,
      "updates",
      `gemini-web-vscode-${release.version}.vsix`,
    );
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Gemini Web ${release.tag}`,
        },
        async (progress) => {
          progress.report({ message: "Downloading VSIX from GitHub Releases…" });
          await downloadVsix(url, target);
          this.deps.log(`update downloaded: ${target}`);
          progress.report({ message: "Installing extension…" });
          const output = await installVsix(target);
          const summary = output.split(/\r?\n/).filter(Boolean).pop() ?? "ok";
          this.deps.log(`update installed: ${release.tag} (${summary})`);
        },
      );
    } catch (error) {
      const message = errorMessage(error);
      this.deps.log(`update install failed: ${message}`);
      const choice = await vscode.window.showErrorMessage(
        `Could not install Gemini Web ${release.tag}: ${message}`,
        "Open Release",
      );
      if (choice === "Open Release") {
        await vscode.env.openExternal(
          vscode.Uri.parse(release.htmlUrl || GITHUB_RELEASES_URL),
        );
      }
      return;
    } finally {
      this.installing = false;
    }
    const action = await vscode.window.showInformationMessage(
      `Gemini Web ${release.tag} was installed. Reload VS Code to activate it.`,
      "Reload Window",
      "Later",
    );
    if (action === "Reload Window") {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
  }
}

export function registerReleaseUpdater(
  context: vscode.ExtensionContext,
  log: (message: string) => void,
): vscode.Disposable[] {
  const version = String(context.extension.packageJSON.version ?? "0.0.0");
  const updater = new ReleaseUpdater({
    log,
    globalState: context.globalState,
    extensionVersion: version,
    storageDir: context.globalStorageUri.fsPath,
  });
  updater.startAutoCheck();
  return [
    updater,
    vscode.commands.registerCommand(CHECK_FOR_UPDATES_COMMAND, () =>
      updater.checkForUpdates(true),
    ),
  ];
}
