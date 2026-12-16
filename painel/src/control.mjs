import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { formatCommandForTerminal } from './profiles.mjs';

const execFileAsync = promisify(execFile);
const TERMINAL_TITLE = 'servidor IA local (Unsloth)';
const UNSLOTH_PORT = 8888;

function extractExePath(proc) {
  if (proc.ExecutablePath && typeof proc.ExecutablePath === 'string') {
    return proc.ExecutablePath.trim();
  }
  if (proc.CommandLine && typeof proc.CommandLine === 'string') {
    const trimmed = proc.CommandLine.trim();
    if (trimmed.startsWith('"')) {
      const end = trimmed.indexOf('"', 1);
      if (end > 1) return trimmed.slice(1, end);
    }
    return trimmed.split(/\s+/)[0] || '';
  }
  return '';
}

function normalizeWinPath(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase();
}

/**
 * Seleciona apenas processos pertencentes ao servidor Unsloth/llama.cpp do usuário.
 * Nunca seleciona python.exe genérico, Ollama, node do painel ou shell pai.
 *
 * @param {Array<{ ProcessId: number, Name: string, ExecutablePath?: string, CommandLine?: string }>} processes
 * @param {string} [userHome]
 * @param {number} [currentPid]
 * @param {number} [parentPid]
 */
export function selectProcessesToKill(
  processes,
  userHome = os.homedir(),
  currentPid = process.pid,
  parentPid = process.ppid
) {
  const unslothPrefix = normalizeWinPath(path.win32.join(userHome, '.unsloth')) + '\\';
  const llamaPrefix = normalizeWinPath(path.win32.join(userHome, '.unsloth', 'llama.cpp')) + '\\';

  const unslothPids = [];
  const llamaPids = [];

  for (const proc of processes || []) {
    const pid = Number(proc?.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === currentPid || pid === parentPid) continue;

    const name = String(proc?.Name || '').toLowerCase();
    const exePath = normalizeWinPath(extractExePath(proc));
    if (!exePath) continue;

    if (name === 'unsloth.exe' && exePath.startsWith(unslothPrefix)) {
      unslothPids.push(pid);
    } else if (name === 'llama-server.exe' && exePath.startsWith(llamaPrefix)) {
      llamaPids.push(pid);
    }
  }

  return { unslothPids, llamaPids };
}

export async function defaultListTargetProcesses() {
  try {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"name='unsloth.exe' or name='llama-server.exe'\" | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export async function defaultTaskKill(pid) {
  await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    timeout: 8000,
    windowsHide: true
  });
}

export async function defaultIsPortOccupied(port = UNSLOTH_PORT, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(val);
    };
    socket.setTimeout(600);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

export function getOrcaFallbackPath(userHome = os.homedir(), localAppData = process.env.LOCALAPPDATA) {
  const base = localAppData || path.win32.join(userHome, 'AppData', 'Local');
  return path.win32.join(base, 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
}

export async function defaultExecOrca(args) {
  const candidates = ['orca', getOrcaFallbackPath()];
  let lastErr;
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      });
      return stdout;
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
  }
  throw lastErr;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createServerController(options = {}) {
  const userHome = options.userHome || os.homedir();
  const worktreePath = options.worktreePath || process.cwd();
  const listProcesses = options.listTargetProcesses || defaultListTargetProcesses;
  const killPid = options.killPid || defaultTaskKill;
  const isPortOccupied = options.isPortOccupied || defaultIsPortOccupied;
  const execOrca = options.execOrca || defaultExecOrca;
  const startTimeoutMs = options.startTimeoutMs ?? 90000;
  const checkIsOnline = options.checkIsOnline || (async () => false);

  let transitionState = null; // 'starting' | 'stopping' | null
  let lastError = null;
  let startMonitorTimer = null;

  function clearStartMonitor() {
    if (startMonitorTimer) {
      clearInterval(startMonitorTimer);
      startMonitorTimer = null;
    }
  }

  function getControlState(anyLlamaOnline) {
    if (transitionState === 'starting') {
      if (anyLlamaOnline) {
        transitionState = null;
        clearStartMonitor();
        return 'running';
      }
      return 'starting';
    }
    if (transitionState === 'stopping') {
      return 'stopping';
    }
    return anyLlamaOnline ? 'running' : 'stopped';
  }

  async function stopServer() {
    if (transitionState) {
      const err = new Error('Já existe uma ação em andamento.');
      err.statusCode = 409;
      throw err;
    }

    clearStartMonitor();
    transitionState = 'stopping';
    lastError = null;

    try {
      const initialProcs = await listProcesses();
      const { unslothPids, llamaPids } = selectProcessesToKill(initialProcs, userHome);

      for (const pid of unslothPids) {
        try {
          await killPid(pid);
        } catch {
          // Processo pode já ter encerrado
        }
      }

      await delay(500);

      // Varredura de llama-server.exe órfãos sob .unsloth\llama.cpp\
      const remainingProcs = await listProcesses();
      const orphanSelection = selectProcessesToKill(remainingProcs, userHome);
      const remainingLlama = new Set([...llamaPids, ...orphanSelection.llamaPids]);
      for (const pid of remainingLlama) {
        try {
          await killPid(pid);
        } catch {
          // Ignora se já encerrado
        }
      }

      // Aguarda processos sumirem e porta 8888 liberar (até 10s)
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const procs = await listProcesses();
        const sel = selectProcessesToKill(procs, userHome);
        const portBusy = await isPortOccupied(UNSLOTH_PORT);
        if (sel.unslothPids.length === 0 && sel.llamaPids.length === 0 && !portBusy) {
          transitionState = null;
          return { ok: true, state: 'stopped' };
        }
        await delay(400);
      }

      throw new Error('Tempo esgotado ao aguardar o encerramento dos processos.');
    } catch (err) {
      lastError = err.message || 'Falha ao encerrar o servidor.';
      transitionState = null;
      throw err;
    }
  }

  async function startServer(profile) {
    if (transitionState) {
      const err = new Error('Já existe uma ação em andamento.');
      err.statusCode = 409;
      throw err;
    }

    const portBusy = await isPortOccupied(UNSLOTH_PORT);
    if (portBusy) {
      const err = new Error('A porta 8888 já está ocupada. Encerre o processo atual antes de ligar.');
      err.statusCode = 409;
      lastError = err.message;
      throw err;
    }

    const existingProcs = await listProcesses();
    const sel = selectProcessesToKill(existingProcs, userHome);
    if (sel.unslothPids.length > 0 || sel.llamaPids.length > 0) {
      const err = new Error('Já existe um processo do servidor de IA em execução.');
      err.statusCode = 409;
      lastError = err.message;
      throw err;
    }

    transitionState = 'starting';
    lastError = null;

    try {
      const cmdText = formatCommandForTerminal(profile);
      const listOut = await execOrca([
        'terminal',
        'list',
        '--worktree',
        `path:${worktreePath}`,
        '--json'
      ]);
      const listJson = JSON.parse(listOut);
      const terminals = listJson?.result?.terminals || [];
      const existingTerm = terminals.find(
        (t) => t && t.title === TERMINAL_TITLE && t.connected && t.writable
      );

      if (existingTerm) {
        await execOrca([
          'terminal',
          'send',
          '--terminal',
          existingTerm.handle,
          '--text',
          cmdText,
          '--enter',
          '--json'
        ]);
      } else {
        await execOrca([
          'terminal',
          'create',
          '--worktree',
          `path:${worktreePath}`,
          '--title',
          TERMINAL_TITLE,
          '--command',
          cmdText,
          '--keep-open',
          '--json'
        ]);
      }

      // Monitora em background até ficar online ou expirar o prazo
      const deadline = Date.now() + startTimeoutMs;
      clearStartMonitor();
      startMonitorTimer = setInterval(async () => {
        if (transitionState !== 'starting') {
          clearStartMonitor();
          return;
        }
        try {
          const online = await checkIsOnline();
          if (online) {
            transitionState = null;
            clearStartMonitor();
            return;
          }
        } catch {
          // Continua aguardando até o prazo
        }
        if (Date.now() >= deadline) {
          lastError = 'O servidor não respondeu dentro do prazo após iniciar.';
          transitionState = null;
          clearStartMonitor();
        }
      }, 1500);
      if (typeof startMonitorTimer.unref === 'function') startMonitorTimer.unref();

      return { ok: true, state: 'starting' };
    } catch (err) {
      transitionState = null;
      const msg = String(err?.message || '').toLowerCase();
      if (err?.code === 'ENOENT') {
        lastError = 'Executável do Orca não encontrado. Verifique se o Orca está instalado.';
      } else if (msg.includes('connect') || msg.includes('daemon') || msg.includes('socket') || msg.includes('pipe')) {
        lastError = 'Orca não está acessível no momento. Abra o Orca antes de ligar o servidor de IA.';
      } else {
        lastError = 'Não foi possível iniciar o servidor pelo terminal do Orca.';
      }
      const wrapped = new Error(lastError);
      wrapped.statusCode = 502;
      throw wrapped;
    }
  }

  return {
    startServer,
    stopServer,
    getControlState,
    getLastError: () => lastError,
    close: clearStartMonitor
  };
}
