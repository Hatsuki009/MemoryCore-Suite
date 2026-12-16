// @ts-check

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

const PICK_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
  '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
  "$dialog.Title = '选择要附带的文件'",
  "$dialog.Multiselect = ($env:SR_PICK_MULTIPLE -eq '1')",
  'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
  '  foreach ($name in $dialog.FileNames) { Write-Output $name }',
  '}',
].join('\r\n');

/**
 * @param {string} value
 */
function unquoteGitPath(value) {
  const text = String(value).trim();
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text;
  return text.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

/**
 * 解析 `git status --porcelain` 输出，返回仍存在的变更文件绝对路径。
 * 删除项（任一侧为 D）不计入交付物，重命名取目标路径。
 *
 * @param {string} text
 * @param {string} cwd
 * @returns {string[]}
 */
export function parseGitStatus(text, cwd) {
  const root = path.resolve(String(cwd || '.'));
  const seen = new Set();
  /** @type {string[]} */
  const files = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    if (x === '!') continue;
    let rest = line.slice(3);
    if (!rest) continue;
    const renameAt = rest.indexOf(' -> ');
    if (renameAt >= 0) rest = rest.slice(renameAt + 4);
    const relative = unquoteGitPath(rest);
    if (!relative) continue;
    if (x === 'D' || y === 'D') continue;
    const absolute = path.resolve(root, relative);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    files.push(absolute);
  }
  return files.sort();
}

/**
 * @param {string} dir
 */
function defaultExecGit(dir) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (/** @type {{ code: number, stdout: string, stderr: string }} */ result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn('git', ['-C', dir, '-c', 'core.quotePath=false', 'status', '--porcelain'], {
        cwd: dir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.once('error', (error) => finish({ code: -1, stdout: '', stderr: error.message }));
      child.once('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
    } catch (error) {
      finish({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * @param {string} target
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
function ensureExisting(target) {
  const text = String(target ?? '').trim();
  if (!text) return { ok: false, error: '缺少 path' };
  const absolute = path.resolve(text);
  if (!existsSync(absolute)) return { ok: false, error: `路径不存在：${absolute}` };
  return { ok: true, path: absolute };
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {Record<string, string | undefined>} [env]
 */
function defaultLaunch(command, args, env) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  child.unref();
}

/**
 * @param {{ multiple?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
function defaultPickFiles(options = {}) {
  return new Promise((resolve, reject) => {
    if (!IS_WINDOWS) {
      reject(new Error('当前仅支持 Windows 原生文件选择器'));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (/** @type {Error | undefined} */ error) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      const files = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      resolve(files);
    };
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', PICK_SCRIPT],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, SR_PICK_MULTIPLE: options.multiple ? '1' : '0' },
        },
      );
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 选择器已退出时忽略
        }
        finish(new Error('文件选择器超时（180s）'));
      }, 180_000);
      if (typeof timer.unref === 'function') timer.unref();
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        finish(error);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          finish(new Error(stderr.trim() || `文件选择器退出码 ${code}`));
          return;
        }
        finish(undefined);
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * 本机环回文件动作。所有外部调用都可注入，测试不会真的弹窗或打开资源管理器。
 *
 * @param {{
 *   launcher?: (command: string, args: string[], env?: Record<string, string | undefined>) => void,
 *   picker?: (options: { multiple?: boolean }) => Promise<string[]>,
 *   execGit?: (dir: string) => Promise<{ code: number, stdout: string, stderr?: string }>
 * }} [input]
 */
export function createFsActions(input = {}) {
  const launch = input.launcher ?? defaultLaunch;
  const pick = input.picker ?? defaultPickFiles;
  const execGit = input.execGit ?? defaultExecGit;

  return {
    /**
     * @param {string} target
     */
    openPath(target) {
      const checked = ensureExisting(target);
      if (!checked.ok) return checked;
      if (IS_WINDOWS) {
        launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:SR_TARGET'], {
          SR_TARGET: checked.path,
        });
      } else {
        launch('xdg-open', [checked.path]);
      }
      return { ok: /** @type {const} */ (true), path: checked.path };
    },

    /**
     * @param {string} target
     */
    revealPath(target) {
      const checked = ensureExisting(target);
      if (!checked.ok) return checked;
      if (IS_WINDOWS) {
        launch('explorer.exe', [`/select,${checked.path}`]);
      } else {
        launch('xdg-open', [path.dirname(checked.path)]);
      }
      return { ok: /** @type {const} */ (true), path: checked.path };
    },

    /**
     * @param {{ multiple?: boolean }} [options]
     */
    async pickLocalFiles(options = {}) {
      try {
        const files = await pick({ multiple: options.multiple !== false });
        return {
          ok: /** @type {const} */ (true),
          files: files
            .map((file) => String(file).trim())
            .filter((file) => file.length > 0)
            .map((file) => path.resolve(file)),
        };
      } catch (error) {
        return { ok: /** @type {const} */ (false), error: error instanceof Error ? error.message : String(error) };
      }
    },

    /**
     * @param {string} cwd
     */
    async collectArtifacts(cwd) {
      const dir = path.resolve(String(cwd ?? '').trim() || process.cwd());
      try {
        if (!statSync(dir).isDirectory()) return [];
      } catch {
        return [];
      }
      try {
        const result = await execGit(dir);
        if (!result || result.code !== 0) return [];
        return parseGitStatus(result.stdout, dir);
      } catch {
        return [];
      }
    },
  };
}
