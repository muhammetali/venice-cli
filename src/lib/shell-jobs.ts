/**
 * Shell commands of the session that run in the background: one sent there
 * with Ctrl+B, or one that left a process running (`emulator &`). They keep
 * running while you type; /jobs lists them and shows their output, /kill
 * stops them, and they are stopped when the session ends.
 */

import { clipOutput, type ShellHandle, type ShellResult } from './shell-command.js';

export interface ShellJob {
  id: number;
  command: string;
  startedAt: number;
  handle: ShellHandle;
  /** Set once the command has ended. */
  result?: ShellResult;
  /** Its output is shown as it comes (it runs in the foreground). */
  foreground: boolean;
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

function elapsed(ms: number): string {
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
      ? `running ${elapsed(now - job.startedAt)}`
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

/** The tool result of a command the model ran that went on in the background. */
export function commandBackgroundResult(job: ShellJob, output: string): string {
  const trimmed = output.trimEnd();
  return [
    `The command is still running in the background as job ${job.id}. You get its result with a later message when it ends; the user can see it with /jobs ${job.id} and stop it with /kill ${job.id}.`,
    trimmed ? `Output so far:\n${clipOutput(trimmed)}` : 'No output so far.',
  ].join('\n');
}
