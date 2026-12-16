// 进程 PID / 代码路径 / 监听 / 清理核对工具。
// 清理只允许终止本次由 replay.mjs 创建且身份仍与创建时一致的 PID。

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

const IS_WIN = process.platform === 'win32';

function runPowerShell(script) {
  const utf8Script = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    script,
  ].join('\n');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', utf8Script],
    { encoding: 'utf8', timeout: 20_000, windowsHide: true },
  ).trim();
}

export function getProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (IS_WIN) {
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
      'if ($null -ne $p) {',
      '  $created = $null',
      '  if ($p.CreationDate) { $created = $p.CreationDate.ToUniversalTime().ToString("o") }',
      '  [pscustomobject]@{',
      '    ProcessId = [int]$p.ProcessId',
      '    ParentProcessId = [int]$p.ParentProcessId',
      '    ExecutablePath = $p.ExecutablePath',
      '    CommandLine = $p.CommandLine',
      '    CreationDate = $created',
      '  } | ConvertTo-Json -Compress',
      '}',
    ].join('\n');
    try {
      const out = runPowerShell(script);
      if (!out) return null;
      const parsed = JSON.parse(out);
      if (!parsed || Number(parsed.ProcessId) !== pid) return null;
      return {
        pid,
        ppid: parsed.ParentProcessId ?? null,
        executablePath: parsed.ExecutablePath || '',
        commandLine: parsed.CommandLine || '',
        creationDate: parsed.CreationDate || null,
      };
    } catch {
      return null;
    }
  }
  try {
    if (!existsSync(`/proc/${pid}`)) return null;
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    return {
      pid,
      ppid: null,
      executablePath: '',
      commandLine: cmdline,
      creationDate: null,
    };
  } catch {
    return null;
  }
}

export function splitCommandLineTokens(commandLine) {
  const tokens = [];
  const re = /"([^"]+)"|(\S+)/g;
  const text = String(commandLine || '');
  let m;
  while ((m = re.exec(text)) !== null) tokens.push(m[1] ?? m[2]);
  return tokens;
}

export function commandLineHasScript(commandLine, scriptAbs) {
  const wanted = scriptAbs.replace(/\\/g, '/').toLowerCase();
  const tokens = splitCommandLineTokens(commandLine);
  return tokens.some((tok) => {
    const normalized = tok.replace(/\\/g, '/').toLowerCase();
    return normalized === wanted;
  });
}

export function getListeningPortsForPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  if (IS_WIN) {
    const script = [
      `$ports = Get-NetTCPConnection -State Listen -OwningProcess ${pid} -ErrorAction SilentlyContinue`,
      'if ($null -ne $ports -and @($ports).Count -gt 0) {',
      '  @($ports | Select-Object -ExpandProperty LocalPort | Sort-Object -Unique) | ConvertTo-Json -Compress',
      '} else { "[]" }',
    ].join('\n');
    try {
      const out = runPowerShell(script);
      const parsed = JSON.parse(out || '[]');
      return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
    } catch {
      // 退化路径：解析 netstat -ano -p TCP。
      try {
        const out = execFileSync('netstat.exe', ['-ano', '-p', 'TCP'], {
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        });
        const ports = [];
        for (const line of out.split(/\r?\n/)) {
          const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
          if (m && Number(m[2]) === pid) ports.push(Number(m[1]));
        }
        return [...new Set(ports)].sort((a, b) => a - b);
      } catch {
        return [];
      }
    }
  }
  try {
    const out = execFileSync('ss', ['-ltnpH'], { encoding: 'utf8', timeout: 10_000 });
    const ports = [];
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes(`pid=${pid},`)) continue;
      const m = /\s\S*:(\d+)\s/.exec(line);
      if (m) ports.push(Number(m[1]));
    }
    return [...new Set(ports)].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function waitFor(predicate, timeoutMs = 20_000, intervalMs = 150) {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        const value = await predicate();
        if (value) {
          stopped = true;
          resolvePromise(value);
          return;
        }
      } catch {
        /* 继续等待直到超时 */
      }
      if (Date.now() - started > timeoutMs) {
        stopped = true;
        reject(new Error(`等待超时（${timeoutMs}ms）`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    void tick();
  });
}

export async function terminateOwnedProcess({ child, scriptAbs, identityAtStart, graceMs = 3000 }) {
  const pid = child?.pid;
  if (!pid) return { pid: null, action: 'none', reason: 'no-pid' };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { pid, action: 'already-exited', exitCode: child.exitCode };
  }
  const current = getProcessIdentity(pid);
  if (!current) return { pid, action: 'already-exited' };

  const scriptOk = scriptAbs ? commandLineHasScript(current.commandLine, scriptAbs) : true;
  const creationOk = !identityAtStart?.creationDate
    || !current.creationDate
    || String(current.creationDate) === String(identityAtStart.creationDate);
  if (!scriptOk || !creationOk) {
    return {
      pid,
      action: 'skipped-identity-mismatch',
      scriptOk,
      creationOk,
      currentCommandLine: current.commandLine,
    };
  }

  try {
    child.kill('SIGTERM');
  } catch {
    /* 进程可能刚好退出 */
  }
  try {
    await waitFor(() => getProcessIdentity(pid) === null, graceMs, 150);
  } catch {
    const still = getProcessIdentity(pid);
    const stillScript = still && commandLineHasScript(still.commandLine, scriptAbs);
    const stillCreated = !still?.creationDate || !identityAtStart?.creationDate
      || String(still.creationDate) === String(identityAtStart.creationDate);
    if (still && stillScript && stillCreated) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      await waitFor(() => getProcessIdentity(pid) === null, 1500, 100).catch(() => null);
    }
  }
  return {
    pid,
    script: scriptAbs ? basename(scriptAbs) : null,
    action: getProcessIdentity(pid) === null ? 'terminated' : 'still-running',
  };
}
