// `plaud auth push <host>`: copy this machine's token to another machine over ssh.
// Plaud web tokens can only be minted by a browser login, so a headless host
// (a VM running a scheduled agent) gets its token from a machine that has one.
// The token travels on ssh's stdin into the remote `plaud auth set --stdin`,
// never on a command line, in ssh's environment, or on screen.
import { spawn } from "node:child_process";

// An ssh config alias, host name, IP, or user@host. No leading "-", so it can't be read as an ssh option.
const HOST_RE = /^[A-Za-z0-9_.@:[\]%-]+$/;
// A command name or path on the remote, optionally under the remote home (~/...).
// The remote shell runs it, so only path characters are allowed: no spaces, quotes or shell syntax.
const REMOTE_BIN_RE = /^(~\/)?[A-Za-z0-9_./+-]+$/;

const DEFAULT_SSH_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 2_000;

export class PushInputError extends Error {}

export function validatePushTarget(host: string, remoteBin: string): void {
  if (!host || host.startsWith("-") || !HOST_RE.test(host)) {
    throw new PushInputError(`Invalid host "${host}". Use an ssh host alias, host name, or user@host.`);
  }
  if (!remoteBin || remoteBin.startsWith("-") || !REMOTE_BIN_RE.test(remoteBin)) {
    throw new PushInputError(
      `Invalid --remote-bin "${remoteBin}". Use a command name or path such as plaud or ~/.nvm/versions/node/v24/bin/plaud.`,
    );
  }
}

// Build the remote shell command. When --remote-bin is a path, its folder goes first on PATH:
// the CLI starts with `#!/usr/bin/env node`, and a non-interactive ssh shell on an nvm host has no
// `node` on PATH, but nvm keeps `node` in the same folder as `plaud`. `~/` becomes "$HOME"/ so it
// expands the same way in every POSIX shell, including inside the PATH assignment.
export function remoteCommand(remoteBin: string, args: string): string {
  if (!remoteBin.includes("/")) return `${remoteBin} ${args}`;
  const bin = remoteBin.startsWith("~/") ? `"$HOME"/${remoteBin.slice(2)}` : remoteBin;
  const slash = bin.lastIndexOf("/");
  const dir = slash > 0 ? bin.slice(0, slash) : "/";
  return `PATH=${dir}:"$PATH" ${bin} ${args}`;
}

export type SshResult = { code: number; stdout: string; stderr: string; timedOut: boolean; spawnError: boolean };

export function sshBinary(): string {
  return process.env.PLAUD_SSH_BIN || "ssh";
}

function sshTimeoutMs(): number {
  const fromEnv = Number(process.env.PLAUD_SSH_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_SSH_TIMEOUT_MS;
}

export async function runSsh({ host, command, input }: { host: string; command: string; input?: string }): Promise<SshResult> {
  // -T: never allocate a remote terminal, even if ~/.ssh/config asks for one (a TTY would echo the token).
  const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", host, command];
  // Don't hand a local token env var to ssh, a ProxyCommand, or a SendEnv rule.
  const env = { ...process.env };
  delete env.PLAUD_AUTH_TOKEN;

  return await new Promise<SshResult>((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (code: number, spawnError = false) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8").trim(),
        stderr: Buffer.concat(stderr).toString("utf8").trim(),
        timedOut,
        spawnError,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sshBinary(), args, { stdio: ["pipe", "pipe", "pipe"], env });
    } catch (err: any) {
      stderr.push(Buffer.from(err?.message || String(err)));
      finish(-1, true);
      return;
    }
    child.on("error", (err) => {
      stderr.push(Buffer.from(err?.message || String(err)));
      finish(-1, true);
    });
    child.stdout?.on("data", (d) => stdout.push(d));
    child.stderr?.on("data", (d) => stderr.push(d));
    child.stdin?.on("error", () => {
      // ssh exited before reading stdin; the exit code and stderr say why.
    });
    child.stdin?.end(input ?? "");
    child.on("close", (c) => finish(c ?? 1));

    // On timeout: TERM, then KILL, then stop waiting. A wrapper or ProxyCommand child can keep the
    // pipes open after ssh itself dies, so `close` may never come.
    timers.push(
      setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        timers.push(setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS));
        timers.push(
          setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.stdin?.destroy();
            finish(124);
          }, KILL_GRACE_MS + 1_000),
        );
      }, sshTimeoutMs()),
    );
  });
}

export function parseJsonOutput(stdout: string): any | null {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // An older remote CLI or a shell banner may print before the JSON object.
    const start = text.indexOf("{");
    if (start < 0) return null;
    try {
      return JSON.parse(text.slice(start));
    } catch {
      return null;
    }
  }
}

function lastLine(text: string): string {
  return String(text || "").split("\n").map((l) => l.trim()).filter(Boolean).pop() || "";
}

// Turn a failed ssh call into one sentence a person can act on. stderr is cut to its last line
// so a long remote stack trace doesn't land in the JSON.
export function describeSshFailure(result: SshResult, remoteBin: string): string {
  if (result.spawnError) return `could not start ssh (${sshBinary()}): ${lastLine(result.stderr)}`;
  if (result.timedOut) return "ssh timed out";
  if (result.code === 255) return `ssh failed: ${lastLine(result.stderr) || "could not connect"}`;
  if (/env: .?node.?: No such file/i.test(result.stderr)) {
    return `the remote has no "node" next to "${remoteBin}" or on its PATH. Pass the plaud inside your nvm folder with --remote-bin, for example ~/.nvm/versions/node/v24.21.0/bin/plaud.`;
  }
  if (result.code === 127 || /command not found|No such file/i.test(result.stderr)) {
    return `"${remoteBin}" was not found on the remote. Pass its full path with --remote-bin (non-interactive ssh shells often skip nvm).`;
  }
  const last = lastLine(result.stderr);
  return `remote command exited ${result.code}${last ? `: ${last}` : ""}`;
}
