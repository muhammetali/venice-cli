/**
 * Shell commands of the session that run in the background: one sent there
 * with Ctrl+B, or one that left a process running (`emulator &`). They keep
 * running while you type; /jobs lists them and shows their output, /kill
 * stops them, and they are stopped when the session ends.
 */

import { execFile } from 'node:child_process';
import { clipOutput, type ShellHandle, type ShellResult } from './shell-command.js';

/** Why a job runs in the background. */
export type BackgroundReason = 'asked' | 'ctrl-b' | 'timeout' | 'left-running';

export interface ShellJob {
  id: number;
  command: string;
  startedAt: number;
  handle: ShellHandle;
  /** Set once the command has ended. */
  result?: ShellResult;
  /** Its output is shown as it comes (it runs in the foreground). */
  foreground: boolean;
  /** Set when it went to the background. */
  reason?: BackgroundReason;
}

export class ShellJobs {
  private readonly jobs: ShellJob[] = [];
  private next = 1;

  add(command: string, handle: ShellHandle, now = Date.now()): ShellJob {
    const job: ShellJob = { id: this.next++, command, startedAt: now, handle, foreground: true };
    this.jobs.push(job);
    void handle.done.then((result) => {
      job.result = result;
    });
    return job;
  }

  get(id: number): ShellJob | undefined {
    return this.jobs.find((job) => job.id === id);
  }

  /** Background jobs, newest last; finished ones stay listed until the session ends. */
  background(): ShellJob[] {
    return this.jobs.filter((job) => !job.foreground);
  }

  running(): ShellJob[] {
    return this.jobs.filter((job) => job.result === undefined);
  }

  /** Stops every job that is still running; returns how many there were. */
  stopAll(signal: NodeJS.Signals = 'SIGTERM'): number {
    const running = this.running();
    for (const job of running) job.handle.stop(signal);
    return running.length;
  }
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
}

/** `ps -A -o pid=,ppid=,pgid=` lines. */
export function parseProcessList(text: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of text.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) processes.push({ pid, ppid, pgid });
  }
  return processes;
}

/**
 * Whether a command left a process running: a process of its group whose
 * parent is outside the group (it was handed to init, launchd or a
 * subreaper when the script that started it ended). Such a process (an
 * emulator, a server started with `&`) can hold the output open, so a
 * pipe such as `script | tail` never ends. `owner` is this CLI, the parent
 * of the group's shell.
 */
export function leftRunning(processes: readonly ProcessInfo[], group: number, owner: number): boolean {
  const members = processes.filter((info) => info.pgid === group);
  const ids = new Set(members.map((info) => info.pid));
  return members.some((info) => info.pid !== group && info.ppid !== owner && !ids.has(info.ppid));
}

/** The processes of the system, or undefined where ps is missing (Windows). */
export function readProcesses(): Promise<ProcessInfo[] | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : parseProcessList(stdout));
    });
  });
}

/** A duration as 5s, 2m 5s or 1h 2m. */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The /jobs list: number, state, how long, command. */
export function formatJobs(jobs: readonly ShellJob[], now = Date.now()): string[] {
  return jobs.map((job) => {
    const state = job.result === undefined
      ? `running ${formatElapsed(now - job.startedAt)}`
      : job.result.signal ? `stopped (${job.result.signal})` : `exit ${job.result.code}`;
    const command = job.command.length > 60 ? `${job.command.slice(0, 59)}…` : job.command;
    return `  [${job.id}] ${state.padEnd(16)} ${command}`;
  });
}

/** The last `count` lines of `text`, with a note when lines were left out. */
export function tailLines(text: string, count: number): string {
  const lines = text.replace(/\n+$/, '').split('\n');
  if (lines.length <= count) return lines.join('\n');
  return [`[... ${lines.length - count} earlier lines ...]`, ...lines.slice(-count)].join('\n');
}

/** What the model reads when a command goes to the background. */
export function backgroundNote(job: ShellJob, output: string): string {
  const trimmed = output.trimEnd();
  return [
    `The user started a shell command in the folder (you did not run it). It is still running in the background as job ${job.id}:`,
    `$ ${job.command}`,
    trimmed ? `Output so far:\n${clipOutput(trimmed)}` : 'No output so far.',
  ].join('\n');
}

/** What the model reads when a background command ends. */
export function finishedNote(job: ShellJob, result: ShellResult): string {
  const output = result.output.trimEnd();
  return [
    `Background job ${job.id} ended:`,
    `$ ${job.command}`,
    result.signal ? `Stopped by ${result.signal}.` : `Exit code: ${result.code}`,
    output ? `Last output:\n${clipOutput(tailLines(output, 200), 8000)}` : 'No output.',
  ].join('\n');
}

/** Whether the model gets a job's result as a message of its own when it ends: the model is waiting for it. */
export function repliesWhenDone(job: ShellJob): boolean {
  return job.reason !== undefined && job.reason !== 'left-running';
}

/** The tool result of a command the model ran that went on in the background. */
export function commandBackgroundResult(job: ShellJob, output: string): string {
  const trimmed = output.trimEnd();
  const why = job.reason === 'left-running'
    ? `The command started a process that keeps running (an emulator, a server or similar), so it goes on in the background as job ${job.id}. ` +
      'Output piped through tail or head only arrives when that process ends; next time start such a command with background set to true and without a pipe.'
    : `The command is still running in the background as job ${job.id}. Its result is sent to you in a message of its own when it ends, so do not wait or poll for it.`;
  return [
    `${why} The user can see it with /jobs ${job.id} and stop it with /kill ${job.id}.`,
    trimmed ? `Output so far:\n${clipOutput(trimmed)}` : 'No output so far.',
  ].join('\n');
}

/** The message that hands the model the results of its background commands (sent without the user). */
export function jobResultsMessage(notes: readonly string[]): string {
  return [
    '[Session note: background commands you ran have ended. This message was sent by the session, not typed by the user.]',
    ...notes,
  ].join('\n\n');
}
