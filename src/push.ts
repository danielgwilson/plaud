// `plaud auth push <host>`: copy this machine's token to another machine over ssh.
// Plaud web tokens can only be minted by a browser login, so a headless host
// (a VM running a scheduled agent) gets its token from a machine that has one.
// The token travels on ssh's stdin into the remote `plaud auth set --stdin`,
// never on a command line, in a file on disk outside the remote config, or on screen.
import { spawn } from "node:child_process";

// An ssh config alias, host name, IP, or user@host. No leading "-", so it can't be read as an ssh option.
const HOST_RE = /^[A-Za-z0-9_.@:[\]%-]+$/;
// A command name or path on the remote. The remote shell runs it, so only path characters
// (and a leading ~ for the remote home) are allowed: no spaces, quotes or shell syntax.
const REMOTE_BIN_RE = /^~?[A-Za-z0-9_./+-]+$/;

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

export type SshResult = { code: number; stdout: string; stderr: string };

export function sshBinary(): string {
  return process.env.PLAUD_SSH_BIN || "ssh";
}

export async function runSsh({
  host,
  command,
  input,
  timeoutMs = 60_000,
}: {
  host: string;
  command: string;
  input?: string;
  timeoutMs?: number;
}): Promise<SshResult> {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", host, command];
  const child = spawn(sshBinary(), args, { stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (d) => stdout.push(d));
  child.stderr.on("data", (d) => stderr.push(d));
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
  child.stdin.on("error", () => {
    // ssh exited before reading stdin; the exit code and stderr say why.
  });
  child.stdin.end(input ?? "");
  try {
    const code: number = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? 1));
    });
    return {
      code,
      stdout: Buffer.concat(stdout).toString("utf8").trim(),
      stderr: Buffer.concat(stderr).toString("utf8").trim(),
    };
  } finally {
    clearTimeout(timer);
  }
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

// Turn a failed ssh call into one sentence a person can act on. stderr is trimmed
// to its last line so a long remote stack trace doesn't land in the JSON.
export function describeSshFailure(result: SshResult, remoteBin: string): string {
  if (result.code === 255) {
    const last = result.stderr.split("\n").filter(Boolean).pop() || "ssh could not connect";
    return `ssh failed: ${last}`;
  }
  if (result.code === 127 || /command not found|No such file/i.test(result.stderr)) {
    return `"${remoteBin}" was not found on the remote. Pass its full path with --remote-bin (non-interactive ssh shells often skip nvm).`;
  }
  const last = result.stderr.split("\n").filter(Boolean).pop();
  return `remote command exited ${result.code}${last ? `: ${last}` : ""}`;
}
