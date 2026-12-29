import { spawn } from "node:child_process";
import * as process from "node:process";
import * as vscode from "vscode";

const MAX_CAPTURE_CHARS = 64_000;

export interface TerminalRecord {
  command: string;
  cwd?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  output: string;
  source: "terminal" | "process";
}

interface LiveRecord extends TerminalRecord {
  done: Promise<TerminalRecord>;
  resolveDone: (record: TerminalRecord) => void;
}

function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

function appendCapped(record: TerminalRecord, piece: string): void {
  record.output += stripAnsi(piece);
  if (record.output.length > MAX_CAPTURE_CHARS) {
    record.output = `${record.output.slice(0, MAX_CAPTURE_CHARS)}\n… (terminal output truncated)`;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Captures commands run in shell-integrated VS Code terminals and offers a
 * runner for the agent's confirmed commands. Falls back to a child process
 * when shell integration is unavailable.
 */
export class TerminalHistoryService implements vscode.Disposable {
  private lastRecord: TerminalRecord | undefined;
  private readonly live = new Map<vscode.TerminalShellExecution, LiveRecord>();
  private readonly disposables: vscode.Disposable[] = [];
  private agentTerminal: vscode.Terminal | undefined;

  constructor(private readonly log: (message: string) => void) {
    this.disposables.push(
      vscode.window.onDidStartTerminalShellExecution((event) => {
        if (this.live.has(event.execution)) return;
        const cwd = event.execution.cwd?.fsPath;
        const capture = vscode.workspace
          .getConfiguration("geminiWeb")
          .get<boolean>("terminal.captureOutput", true);
        if (capture) this.track(event.execution);
        this.log(
          `terminal command started: ${event.execution.commandLine.value.slice(0, 160)}${cwd ? ` (cwd ${cwd})` : ""}`,
        );
      }),
      vscode.window.onDidEndTerminalShellExecution((event) => {
        const record = this.live.get(event.execution);
        if (!record) return;
        this.finish(record, event.exitCode);
        this.live.delete(event.execution);
      }),
    );
  }

  get last(): TerminalRecord | undefined {
    return this.lastRecord;
  }

  private track(execution: vscode.TerminalShellExecution): LiveRecord {
    const existing = this.live.get(execution);
    if (existing) return existing;
    let resolveDone!: (record: TerminalRecord) => void;
    const done = new Promise<TerminalRecord>((resolve) => {
      resolveDone = resolve;
    });
    const record: LiveRecord = {
      command: execution.commandLine.value,
      cwd: execution.cwd?.fsPath,
      startedAt: Date.now(),
      output: "",
      source: "terminal",
      done,
      resolveDone,
    };
    this.live.set(execution, record);
    this.lastRecord = record;
    void (async () => {
      try {
        for await (const chunk of execution.read()) appendCapped(record, chunk);
      } catch {
        // Stream closes when the shell integration stops reporting.
      }
    })();
    return record;
  }

  private finish(record: LiveRecord, exitCode: number | undefined): void {
    record.finishedAt = Date.now();
    record.exitCode = exitCode;
    record.resolveDone(record);
  }

  private async waitForShellIntegration(terminal: vscode.Terminal, timeoutMs: number): Promise<boolean> {
    if (terminal.shellIntegration) return true;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        listener.dispose();
        clearTimeout(timer);
        resolve(value);
      };
      const listener = vscode.window.onDidChangeTerminalShellIntegration((event) => {
        if (event.terminal === terminal) finish(true);
      });
      const timer = setTimeout(() => finish(Boolean(terminal.shellIntegration)), timeoutMs);
    });
  }

  private async runProcess(
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    token?: vscode.CancellationToken,
  ): Promise<TerminalRecord> {
    return new Promise((resolve) => {
      const record: TerminalRecord = {
        command,
        cwd,
        startedAt: Date.now(),
        output: "",
        source: "process",
      };
      this.lastRecord = record;
      let finished = false;
      const child = spawn(command, {
        cwd,
        shell: true,
        env: process.env,
        windowsHide: true,
      });
      const finish = (exitCode?: number): void => {
        if (finished) return;
        finished = true;
        record.finishedAt = Date.now();
        record.exitCode = exitCode;
        clearTimeout(timer);
        cancellation.dispose();
        resolve(record);
      };
      const timer = setTimeout(() => {
        appendCapped(record, `\n[Command timed out after ${Math.round(timeoutMs / 1000)}s]`);
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 1_500);
      }, timeoutMs);
      const cancellation = token?.onCancellationRequested(() => {
        appendCapped(record, "\n[Command cancelled]");
        child.kill("SIGTERM");
      }) ?? { dispose: () => undefined };
      child.stdout?.on("data", (chunk: Buffer) => appendCapped(record, chunk.toString("utf8")));
      child.stderr?.on("data", (chunk: Buffer) => appendCapped(record, chunk.toString("utf8")));
      child.on("error", (error) => {
        appendCapped(record, `\n[Failed to start command: ${error.message}]`);
        finish(1);
      });
      child.on("close", (code) => finish(typeof code === "number" ? code : 1));
    });
  }

  async run(
    command: string,
    cwd?: string,
    options: { timeoutMs?: number; token?: vscode.CancellationToken } = {},
  ): Promise<TerminalRecord> {
    const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 60_000, 300_000));
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const runCwd = cwd ?? workspaceFolder;
    // Reuse an existing shell-integrated terminal when possible.
    let terminal =
      this.agentTerminal && this.agentTerminal.exitStatus === undefined
        ? this.agentTerminal
        : undefined;
    if (!terminal) {
      terminal = vscode.window.createTerminal({
        name: "Gemini Web",
        cwd: runCwd,
        isTransient: true,
      });
      this.agentTerminal = terminal;
    }
    terminal.show(true);
    const hasShellIntegration = await this.waitForShellIntegration(terminal, 3_500);
    if (hasShellIntegration && terminal.shellIntegration) {
      const started = Date.now();
      const execution = terminal.shellIntegration.executeCommand(command);
      const record = this.track(execution);
      record.cwd = runCwd;
      record.startedAt = started;
      const outcome = await new Promise<{ record: TerminalRecord; timedOut: boolean } | undefined>((resolve) => {
        let settled = false;
        const done = (timedOut: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cancel.dispose();
          resolve({ record, timedOut });
        };
        const timer = setTimeout(() => done(true), timeoutMs);
        const cancel = options.token?.onCancellationRequested(() => done(true)) ?? {
          dispose: () => undefined,
        };
        void record.done.then(() => done(false));
      });
      if (outcome && !outcome.timedOut) {
        this.live.delete(execution);
        return record;
      }
      appendCapped(record, `\n[Command did not finish within ${Math.round(timeoutMs / 1000)}s; the terminal keeps running it.]`);
      this.live.delete(execution);
      return record;
    }
    this.log("Shell integration unavailable; running command in a child process without a visible terminal.");
    const record = await this.runProcess(command, runCwd, timeoutMs, options.token);
    this.log(`process command finished: exit=${record.exitCode ?? "?"} (${Date.now() - record.startedAt}ms)`);
    return record;
  }

  disposablesCleanup(): void {
    this.agentTerminal = undefined;
  }

  dispose(): void {
    for (const item of this.disposables) item.dispose();
  }
}
