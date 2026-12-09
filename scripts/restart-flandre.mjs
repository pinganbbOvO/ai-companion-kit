#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve, relative } from 'node:path';
import process from 'node:process';

const DEFAULT_TARGET = 'examples/flandre/qq.js';
const DEFAULT_LOCK = 'examples/flandre/data/.qq-instance.lock';
const WAIT_MS = 250;
const TIMEOUT_MS = 8000;

function usage() {
  console.log(`Usage: node scripts/restart-flandre.mjs [options]

Stop the PID recorded by the Flandre lock file only after verifying its
command line points at this repository's examples/flandre/qq.js.

Options:
  --lock <path>    Lock file (default: ${DEFAULT_LOCK})
  --target <path>  QQ entry point (default: ${DEFAULT_TARGET})
  --help           Show this help

Exit codes:
  0  No active instance, or the verified instance was stopped
  2  Invalid command line
  3  Lock file could not be read (a missing/stale lock is ignored)
  4  Active PID could not be verified safely
  5  Verified PID could not be stopped
`);
}

function parseArgs(argv) {
  const options = { lock: DEFAULT_LOCK, target: DEFAULT_TARGET };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--lock' || arg === '--target') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a path`);
      options[arg.slice(2)] = value;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function readPid(lockPath) {
  if (!existsSync(lockPath)) return null;
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    const value = typeof parsed === 'number' ? parsed : parsed?.pid;
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    const value = raw.trim();
    return /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : null;
  }
}

function commandLine(pid) {
  try {
    return execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `(Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\").CommandLine`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return null;
  }
}

function normalized(value) {
  return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

function isTargetCommand(command, targetPath) {
  if (!command) return false;
  const commandText = normalized(command);
  const absoluteTarget = normalized(resolve(targetPath));
  const repoRelativeTarget = normalized(relative(process.cwd(), resolve(targetPath)));
  return commandText.includes(absoluteTarget) || commandText.includes(repoRelativeTarget);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(pid, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
  }
  return !isAlive(pid);
}

function taskkill(pid, force) {
  const args = ['/PID', String(pid)];
  if (force) args.push('/F');
  const result = spawnSync('taskkill.exe', args, { stdio: 'ignore', windowsHide: true });
  return result.status === 0;
}

function stopVerified(pid) {
  if (!taskkill(pid, false) && isAlive(pid)) {
    console.error(`Verified Flandre PID ${pid} did not accept a graceful stop.`);
  }
  if (waitForExit(pid)) return true;
  console.error(`Verified Flandre PID ${pid} remained alive after ${TIMEOUT_MS} ms; forcing the same PID.`);
  taskkill(pid, true);
  return waitForExit(pid, 3000);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    usage();
    return 2;
  }
  if (options.help) {
    usage();
    return 0;
  }

  const lockPath = resolve(options.lock);
  const targetPath = resolve(options.target);
  const pid = readPid(lockPath);
  if (pid === undefined) {
    console.error(`Could not read lock file: ${lockPath}`);
    return 3;
  }
  if (pid === null || !isAlive(pid)) return 0;

  const command = commandLine(pid);
  if (!isTargetCommand(command, targetPath)) {
    console.error(`Refusing to stop PID ${pid}: its command line was not verified as ${targetPath}.`);
    return 4;
  }
  return stopVerified(pid) ? 0 : 5;
}

process.exitCode = main();
