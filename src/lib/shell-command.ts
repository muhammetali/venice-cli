/**
 * `!command` in the session: runs a shell command in the session folder,
 * shows its output as it comes, and keeps it so the model can read it with
 * the next message.
 *
 * sudo: when the command needs a password, the operating system asks for it
 * instead of the terminal. A private folder put first on PATH holds a `sudo`
 * that adds -A, and SUDO_ASKPASS points to a helper that opens a password
 * dialog (osascript on macOS; zenity, kdialog or an ssh-askpass on Linux).
 * PAM still runs first, so Touch ID (pam_tid) or a fingerprint reader
 * (pam_fprintd) is used when it is set up for sudo. The password goes from
 * the dialog straight to sudo and never passes through this process. Without
 * a helper, sudo asks in the terminal, which is handed to the command while
 * it runs.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ToolDefinition } from '../types/index.js';

/** Characters of output the model gets: the start and the end, the middle left out. */
export const SHELL_OUTPUT_LIMIT = 30_000;
/** Characters of output kept in memory while a command runs (start and end). */
const CAPTURE_HALF = 256 * 1024;

/** The command in a line that starts with "!", or undefined for any other line. */
export function parseShellLine(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith('!') ? trimmed.slice(1).trim() : undefined;
}

/** `text` within `limit` characters: a third from the start, the rest from the end. */
export function clipOutput(text: string, limit = SHELL_OUTPUT_LIMIT): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 3);
  const tail = limit - head;
  return `${text.slice(0, head)}\n[... ${text.length - head - tail} characters left out ...]\n${text.slice(-tail)}`;
}

/** Keeps the start and the end of a long output without holding all of it. */
export class OutputCapture {
  private head = '';
  private tail = '';
  private dropped = 0;

  append(text: string): void {
    if (this.head.length < CAPTURE_HALF) {
      const room = CAPTURE_HALF - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    if (text === '') return;
    const joined = this.tail + text;
    if (joined.length > CAPTURE_HALF) {
      this.dropped += joined.length - CAPTURE_HALF;
      this.tail = joined.slice(-CAPTURE_HALF);
    } else {
      this.tail = joined;
    }
  }

  get text(): string {
    return this.dropped > 0 ? `${this.head}\n[... ${this.dropped} characters left out ...]\n${this.tail}` : this.head + this.tail;
  }
}

export interface ShellResult {
  /** Exit code; null when a signal ended the command. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** stdout and stderr in the order they came, without colours. */
  output: string;
  durationMs: number;
}

export interface ShellOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Each piece of output as it comes, colours included. */
  onOutput?: (chunk: string) => void;
  /**
   * true: the command gets the terminal's keyboard and stays in the
   * session's process group (Ctrl+C reaches it from the terminal). Used only
   * when sudo has to ask in the terminal. false (default): no keyboard, its
   * own process group, so the session can send it to the background and
   * stop it together with everything it started.
   */
  interactive?: boolean;
}

/** A running command. */
export interface ShellHandle {
  readonly pid: number | undefined;
  /** Settles when the command has exited and its output is closed. */
  readonly done: Promise<ShellResult>;
  /** Settles when the shell has exited, even if something it started still holds the output. */
  readonly exited: Promise<void>;
  /** The output so far, without colours. */
  output(): string;
  /** Signals the command and everything it started (its process group). */
  stop(signal?: NodeJS.Signals): void;
}

/** Starts `command` with the user's shell. `done` never rejects: a shell that cannot start gives exit code 127. */
export function startShellCommand(command: string, options: ShellOptions): ShellHandle {
  const started = Date.now();
  const capture = new OutputCapture();
  const shell = process.platform === 'win32' ? undefined : process.env.SHELL || '/bin/sh';
  const interactive = options.interactive === true;
  const spawnOptions = {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: [interactive ? 'inherit' : 'ignore', 'pipe', 'pipe'] as ('inherit' | 'ignore' | 'pipe')[],
    detached: !interactive && process.platform !== 'win32',
  };
  const child = shell ? spawn(shell, ['-c', command], spawnOptions) : spawn(command, { ...spawnOptions, shell: true });
  const onData = (chunk: string) => {
    capture.append(chunk);
    options.onOutput?.(chunk);
  };
  child.stdout?.setEncoding('utf8').on('data', onData);
  child.stderr?.setEncoding('utf8').on('data', onData);
  let failed: Error | undefined;
  child.on('error', (error) => {
    failed = error;
  });
  const exited = new Promise<void>((resolve) => {
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });
  const done = new Promise<ShellResult>((resolve) => {
    child.on('close', (code, signal) => {
      if (failed) onData(`${failed.message}\n`);
      resolve({
        code: failed && code === null && signal === null ? 127 : code,
        signal,
        output: stripVTControlCharacters(capture.text),
        durationMs: Date.now() - started,
      });
    });
  });
  return {
    pid: child.pid,
    done,
    exited,
    output: () => stripVTControlCharacters(capture.text),
    stop: (signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.pid === undefined) return;
      try {
        if (spawnOptions.detached) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    },
  };
}

/** Runs `command` to the end. */
export function runShellCommand(command: string, options: ShellOptions): Promise<ShellResult> {
  return startShellCommand(command, options).done;
}

/** One line for the end of a command: "exit 0 · 1.2s". */
export function describeResult(result: ShellResult): string {
  const seconds = result.durationMs < 1000 ? `${result.durationMs}ms` : `${(result.durationMs / 1000).toFixed(1)}s`;
  return `${result.signal ? `stopped by ${result.signal}` : `exit ${result.code}`} · ${seconds}`;
}

/** What the model reads with the next message. */
export function shellNote(command: string, result: ShellResult): string {
  const output = result.output.trimEnd();
  return [
    'The user ran a shell command in the folder (you did not run it):',
    `$ ${command}`,
    result.signal ? `Stopped by ${result.signal}.` : `Exit code: ${result.code}`,
    output ? `Output:\n${clipOutput(output)}` : 'No output.',
  ].join('\n');
}

/** Whether a command line calls sudo (for the Touch ID tip). */
export function usesSudo(command: string): boolean {
  return /(^|[\s;&|(`])sudo(\s|$)/.test(command);
}

/** Whether Touch ID is set up for sudo on macOS (pam_tid in sudo_local or sudo). */
export function touchIdForSudo(read: (file: string) => string | undefined = readOptional): boolean {
  return ['/etc/pam.d/sudo_local', '/etc/pam.d/sudo'].some((file) => /^\s*auth\s+\S+\s+pam_tid\.so/m.test(read(file) ?? ''));
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

export const TOUCH_ID_TIP =
  'Touch ID for sudo is off, so a password dialog opens instead. To use Touch ID, run once: ' +
  'sudo cp /etc/pam.d/sudo_local.template /etc/pam.d/sudo_local, then remove the # before "auth sufficient pam_tid.so" in that file.';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The `sudo` put first on PATH: adds -A unless the command chose -S, -A or -n itself. */
export function sudoShimScript(realSudo: string): string {
  const real = shellQuote(realSudo);
  return [
    '#!/bin/sh',
    '# venice-mali: sudo asks for the password with a dialog (sudo -A, SUDO_ASKPASS).',
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    -S|--stdin|-A|--askpass|-n|--non-interactive) exec ${real} "$@" ;;`,
    '    --) break ;;',
    '    -*) ;;',
    '    *) break ;;',
    '  esac',
    'done',
    `exec ${real} -A "$@"`,
    '',
  ].join('\n');
}

/**
 * The askpass helper for this system, or undefined when there is no way to
 * show a dialog (no desktop session or no dialog program); sudo then asks in
 * the terminal.
 */
export function askpassScript(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  find: (program: string) => string | undefined
): string | undefined {
  const header = '#!/bin/sh\n# venice-mali: shows a password dialog for sudo; sudo reads the answer from stdout.\n';
  if (platform === 'darwin') {
    const osascript = find('osascript');
    if (!osascript) return undefined;
    const dialog = 'text returned of (display dialog "A command run from venice-mali needs your password for sudo." ' +
      'default answer "" with hidden answer with title "venice-mali" with icon caution)';
    return `${header}exec ${shellQuote(osascript)} -e ${shellQuote(dialog)}\n`;
  }
  if (platform !== 'linux' || !(env.DISPLAY || env.WAYLAND_DISPLAY)) return undefined;
  const zenity = find('zenity');
  if (zenity) return `${header}exec ${shellQuote(zenity)} --password --title="venice-mali: sudo"\n`;
  const kdialog = find('kdialog');
  if (kdialog) return `${header}exec ${shellQuote(kdialog)} --title "venice-mali" --password "\${1:-sudo password}"\n`;
  for (const name of ['ksshaskpass', 'ssh-askpass', 'lxqt-openssh-askpass', 'x11-ssh-askpass']) {
    const program = find(name);
    if (program) return `${header}exec ${shellQuote(program)} "\${1:-sudo password}"\n`;
  }
  return undefined;
}

/** The first executable called `program` on PATH, skipping folders in `skip`. */
export function findOnPath(program: string, envPath = process.env.PATH ?? '', skip: readonly string[] = []): string | undefined {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir || skip.includes(dir)) continue;
    const candidate = path.join(dir, program);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** The private folder with the sudo shim and the askpass helper, for one session. */
export class SudoDialog {
  private constructor(readonly dir: string, readonly askpass: string) {}

  /** Sets it up when this system can show a dialog and has sudo; otherwise undefined. */
  static create(options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    find?: (program: string) => string | undefined;
    tmpdir?: string;
  } = {}): SudoDialog | undefined {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const find = options.find ?? ((program: string) => findOnPath(program, env.PATH));
    const realSudo = find('sudo');
    const helper = askpassScript(platform, env, find);
    if (!realSudo || !helper) return undefined;
    const dir = fs.mkdtempSync(path.join(options.tmpdir ?? os.tmpdir(), 'venice-sudo-'));
    fs.chmodSync(dir, 0o700);
    const askpass = path.join(dir, 'askpass');
    fs.writeFileSync(askpass, helper, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'sudo'), sudoShimScript(realSudo), { mode: 0o700 });
    return new SudoDialog(dir, askpass);
  }

  /** `env` with the shim first on PATH and SUDO_ASKPASS set. */
  env(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...env, PATH: `${this.dir}${path.delimiter}${env.PATH ?? ''}`, SUDO_ASKPASS: this.askpass };
  }

  dispose(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Seconds a command the model runs may take before it goes to the background. */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
export const MAX_COMMAND_TIMEOUT_SECONDS = 600;

export const RUN_COMMAND_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'run_command',
    description:
      'Run a shell command in the working folder (git, builds, tests, package managers, scripts) and get its output and exit code. ' +
      'The user approves each command unless a rule allows it. The command has no keyboard input, so use non-interactive flags. ' +
      `A command still running after timeout_seconds (default ${DEFAULT_COMMAND_TIMEOUT_SECONDS}) keeps running in the background; ` +
      'set background to true for servers, emulators and other commands that do not end, and do not pipe those into tail or head. ' +
      'A command that leaves a process running goes to the background by itself. You get the result of a background command in a later message.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command line, run with the user\'s shell in the folder' },
        timeout_seconds: { type: 'integer', description: `Seconds to wait before it goes to the background. Default ${DEFAULT_COMMAND_TIMEOUT_SECONDS}, at most ${MAX_COMMAND_TIMEOUT_SECONDS}` },
        background: { type: 'boolean', description: 'Start it in the background and return at once. Default false' },
      },
      required: ['command'],
    },
  },
};

export interface CommandRequest {
  command: string;
  timeoutSeconds: number;
  background: boolean;
}

/** The arguments of a run_command call, or an error text for the model. */
export function parseCommandRequest(rawArguments: string): CommandRequest | string {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArguments.trim() === '' ? {} : JSON.parse(rawArguments);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    args = parsed as Record<string, unknown>;
  } catch {
    return 'ERROR: the arguments are not a valid JSON object';
  }
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (command === '') return 'ERROR: command is missing';
  const timeout = typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
    ? Math.min(MAX_COMMAND_TIMEOUT_SECONDS, Math.max(1, Math.round(args.timeout_seconds)))
    : DEFAULT_COMMAND_TIMEOUT_SECONDS;
  return { command, timeoutSeconds: timeout, background: args.background === true };
}

/** The tool result of a command that ended. */
export function commandResult(result: ShellResult): string {
  const output = result.output.trimEnd();
  return [
    result.signal ? `Stopped by ${result.signal}${result.signal === 'SIGINT' ? ' (the user pressed Ctrl+C)' : ''}.` : `Exit code: ${result.code}`,
    output ? `Output:\n${clipOutput(output)}` : 'No output.',
  ].join('\n');
}
