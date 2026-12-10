/**
 * 2026-12-09 incident, reproduced for real (Windows only).
 *
 * copilot.exe runs every extension host in a Job Object whose only limit is
 * JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) — no breakaway. Windows places
 * every process an extension starts in that job, `detached` or not, so when the
 * session exited the kernel killed the watchdog the SCNS extension had started,
 * and the meta-broker and every project broker below it. All later sessions
 * fell back to the global broker.
 *
 * Here a stand-in extension host runs the GENERATED launcher from inside a
 * 0x2000 job; closing the job is the session exiting.
 */

import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  reconcileRuntimeJs,
  supervisionLaunchRuntimeJs,
} from '../../../src/copilot-extension/broker-reconcile.js'

const HARNESS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class CopilotLikeJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct IOC { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXT { public BASIC Basic; public IOC Io; public UIntPtr p1, p2, p3, p4; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr i, int l, out int r);
  public static IntPtr Create() {
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    EXT e = new EXT(); e.Basic.LimitFlags = 0x2000;
    if (!SetInformationJobObject(j, 9, ref e, Marshal.SizeOf(typeof(EXT)))) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    return j;
  }
  public static void Assign(IntPtr j, int pid) {
    IntPtr p = OpenProcess(0x0101, false, pid);
    try { if (!AssignProcessToJobObject(j, p)) throw new Exception("AssignProcessToJobObject " + Marshal.GetLastWin32Error()); } finally { CloseHandle(p); }
  }
  public static bool Contains(IntPtr j, int pid) {
    IntPtr b = Marshal.AllocHGlobal(8 + 8 * 256); int r;
    try {
      if (!QueryInformationJobObject(j, 3, b, 8 + 8 * 256, out r)) return false;
      int n = Marshal.ReadInt32(b, 4);
      for (int k = 0; k < n; k++) if (Marshal.ReadIntPtr(b, 8 + k * IntPtr.Size).ToInt64() == pid) return true;
      return false;
    } finally { Marshal.FreeHGlobal(b); }
  }
}
"@
$job = [CopilotLikeJob]::Create()
$extHost = Start-Process -FilePath $env:JOB_NODE -ArgumentList @(('"' + $env:JOB_HOST + '"'), ('"' + $env:JOB_GO + '"'), ('"' + $env:JOB_OUT + '"')) -PassThru -WindowStyle Hidden
[CopilotLikeJob]::Assign($job, $extHost.Id)
New-Item -ItemType File -Path $env:JOB_GO | Out-Null
$deadline = (Get-Date).AddSeconds(60)
while (-not (Test-Path $env:JOB_OUT) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 500
$launched = Get-Content $env:JOB_OUT -Raw | ConvertFrom-Json
$inJob = [CopilotLikeJob]::Contains($job, [int]$launched.pid)
[void][CopilotLikeJob]::CloseHandle($job)
Start-Sleep -Milliseconds 1500
$alive = [bool](Get-Process -Id ([int]$launched.pid) -ErrorAction SilentlyContinue)
[pscustomobject]@{ pid = [int]$launched.pid; method = $launched.method; inJobBeforeClose = $inJob; aliveAfterClose = $alive } | ConvertTo-Json -Compress
`

interface Outcome {
  readonly pid: number
  readonly method: string
  readonly inJobBeforeClose: boolean
  readonly aliveAfterClose: boolean
}

function hostSource(sleeper: string, logPath: string): string {
  return `import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const [goFile, outFile] = process.argv.slice(2);
const RECONCILE_COMMAND = ${JSON.stringify(process.execPath)};
const RECONCILE_ARGS = ${JSON.stringify([sleeper])};
const RECONCILE_LOG_PATH = ${JSON.stringify(logPath)};
const RECONCILE_WMI_TIMEOUT_MS = 30000;
${reconcileRuntimeJs()}
${supervisionLaunchRuntimeJs()}
while (!existsSync(goFile)) await new Promise((r) => setTimeout(r, 50));
writeFileSync(outFile, JSON.stringify(launchSupervisionRoot()));
setInterval(() => {}, 1000);
`
}

function launchFromCopilotLikeJob(dir: string, name: string, logPath: string): Outcome {
  const sleeper = join(dir, 'sleeper.cjs')
  writeFileSync(sleeper, 'console.log("root up " + process.pid); setInterval(() => {}, 1000)\n')
  const host = join(dir, `${name}.mjs`)
  writeFileSync(host, hostSource(sleeper, logPath))
  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(HARNESS, 'utf16le').toString('base64'),
    ],
    {
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 120_000,
      env: {
        ...process.env,
        JOB_NODE: process.execPath,
        JOB_HOST: host,
        JOB_GO: join(dir, `${name}.go`),
        JOB_OUT: join(dir, `${name}.json`),
      },
    },
  )
  if (res.status !== 0) {
    throw new Error(`harness exited ${res.status}:\n${res.stdout}\n${res.stderr}`)
  }
  return JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1)!) as Outcome
}

function killTree(pid: number): void {
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
}

describe.runIf(process.platform === 'win32')(
  'session-start reconcile vs the Copilot extension job',
  () => {
    it('starts a supervision root that outlives the session that started it', () => {
      const dir = mkdtempSync(join(tmpdir(), 'scns-jobescape-'))
      let outcome: Outcome | null = null
      try {
        const log = join(dir, 'watchdog.log')
        outcome = launchFromCopilotLikeJob(dir, 'wmi', log)
        expect(outcome.method).toBe('wmi')
        expect(outcome.inJobBeforeClose).toBe(false)
        expect(outcome.aliveAfterClose).toBe(true)
        expect(existsSync(log) && readFileSync(log, 'utf-8')).toMatch(/root up \d+/)
      } finally {
        if (outcome) killTree(outcome.pid)
        rmSync(dir, { recursive: true, force: true })
      }
    }, 180_000)

    // Positive control: the launcher's own fallback (forced here by a log path
    // cmd.exe cannot carry) is the pre-fix behaviour, and the harness must show
    // it dying — otherwise the test above proves nothing.
    it('control: the detached-spawn fallback dies with the session, as on 2026-12-09', () => {
      const dir = mkdtempSync(join(tmpdir(), 'scns-jobescape-'))
      let outcome: Outcome | null = null
      try {
        outcome = launchFromCopilotLikeJob(dir, 'fallback', join(dir, '%unrepresentable%.log'))
        expect(outcome.method).toBe('spawn')
        expect(outcome.inJobBeforeClose).toBe(true)
        expect(outcome.aliveAfterClose).toBe(false)
      } finally {
        if (outcome) killTree(outcome.pid)
        rmSync(dir, { recursive: true, force: true })
      }
    }, 180_000)
  },
)
