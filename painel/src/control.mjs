import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const UNSLOTH_PORT = 8888;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCH_SCRIPT = path.resolve(__dirname, '../scripts/launch-hidden-console.ps1');
const TOGGLE_SCRIPT = path.resolve(__dirname, '../scripts/toggle-console.ps1');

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
 * @param {Array<{ ProcessId: number, ParentProcessId?: number, Name: string, ExecutablePath?: string, CommandLine?: string }>} processes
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

/**
 * Acha na árvore de processos viva o PID do processo dono do console oculto
 * (unsloth.exe sob .unsloth\ ligado a um conhost.exe).
 * Retorna null se não houver conhost.exe dedicado na árvore (ex.: servidor externo).
 *
 * @param {Array<{ ProcessId: number, ParentProcessId?: number, Name: string, ExecutablePath?: string, CommandLine?: string }>} processes
 * @param {string} [userHome]
 * @returns {number | null}
 */
export function findControlledConsolePid(processes, userHome = os.homedir()) {
  const unslothPrefix = normalizeWinPath(path.win32.join(userHome, '.unsloth')) + '\\';
  const conhostPids = new Set();
  const conhostParents = new Map();

  for (const proc of processes || []) {
    const pid = Number(proc?.ProcessId);
    const name = String(proc?.Name || '').toLowerCase();
    if (name === 'conhost.exe' && Number.isInteger(pid) && pid > 0) {
      conhostPids.add(pid);
      conhostParents.set(pid, Number(proc?.ParentProcessId) || 0);
    }
  }

  if (conhostPids.size === 0) return null;

  for (const proc of processes || []) {
    const pid = Number(proc?.ProcessId);
    const ppid = Number(proc?.ParentProcessId) || 0;
    const name = String(proc?.Name || '').toLowerCase();
    const exePath = normalizeWinPath(extractExePath(proc));
    if (name === 'unsloth.exe' && Number.isInteger(pid) && pid > 0 && exePath.startsWith(unslothPrefix)) {
      if (conhostPids.has(ppid)) {
        return pid;
      }
      for (const [, chParent] of conhostParents.entries()) {
        if (chParent === pid) return pid;
      }
    }
  }

  return null;
}

export async function defaultListTargetProcesses() {
  try {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"name='unsloth.exe' or name='llama-server.exe' or name='conhost.exe'\" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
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

export async function defaultLaunchHiddenConsole(profile) {
  const argsBase64 = Buffer.from(JSON.stringify(profile.args || []), 'utf8').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      LAUNCH_SCRIPT,
      '-Executable',
      profile.executable,
      '-ArgsBase64',
      argsBase64
    ],
    { timeout: 10000, windowsHide: true, cwd: os.homedir(), maxBuffer: 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout.trim());
  if (!parsed?.ok) {
    throw new Error('Falha ao iniciar console oculto.');
  }
  return parsed;
}

export async function defaultControlConsoleWindow(pid, action = 'toggle') {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      TOGGLE_SCRIPT,
      '-TargetPid',
      String(pid),
      '-Action',
      action
    ],
    { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }
  );
  return JSON.parse(stdout.trim());
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createServerController(options = {}) {
  const userHome = options.userHome || os.homedir();
  const listProcesses = options.listTargetProcesses || defaultListTargetProcesses;
  const killPid = options.killPid || defaultTaskKill;
  const isPortOccupied = options.isPortOccupied || defaultIsPortOccupied;
  const launchHiddenConsole = options.launchHiddenConsole || defaultLaunchHiddenConsole;
  const controlConsoleWindow = options.controlConsoleWindow || defaultControlConsoleWindow;
  const startTimeoutMs = options.startTimeoutMs ?? 90000;
  const earlyExitGraceMs = options.earlyExitGraceMs ?? 3000;
  const monitorIntervalMs = options.monitorIntervalMs ?? 1500;
  const checkIsOnline = options.checkIsOnline || (async () => false);

  let transitionState = null; // 'starting' | 'stopping' | null
  let lastError = null;
  let startMonitorTimer = null;
  let cachedConsole = { pid: null, available: false, visible: false };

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
      await launchHiddenConsole(profile);

      // Monitora em background até ficar online, morrer precocemente ou expirar o prazo
      const startedAt = Date.now();
      const deadline = startedAt + startTimeoutMs;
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
          if (Date.now() - startedAt >= earlyExitGraceMs) {
            const procs = await listProcesses();
            const sel = selectProcessesToKill(procs, userHome);
            if (sel.unslothPids.length === 0 && sel.llamaPids.length === 0) {
              lastError = 'O servidor encerrou logo após iniciar.';
              transitionState = null;
              clearStartMonitor();
              return;
            }
          }
        } catch {
          // Continua aguardando até o prazo
        }
        if (Date.now() >= deadline) {
          lastError = 'O servidor não respondeu dentro do prazo após iniciar.';
          transitionState = null;
          clearStartMonitor();
        }
      }, monitorIntervalMs);
      if (typeof startMonitorTimer.unref === 'function') startMonitorTimer.unref();

      return { ok: true, state: 'starting' };
    } catch (err) {
      transitionState = null;
      lastError = 'Não foi possível iniciar o servidor em console oculto no Windows.';
      const wrapped = new Error(lastError);
      wrapped.statusCode = 502;
      throw wrapped;
    }
  }

  async function syncConsoleStateFromProcesses(processes) {
    const pid = findControlledConsolePid(processes, userHome);
    if (!pid) {
      cachedConsole = { pid: null, available: false, visible: false };
      return { available: false, visible: false };
    }
    if (cachedConsole.pid === pid && cachedConsole.available) {
      return { available: true, visible: cachedConsole.visible };
    }
    try {
      const res = await controlConsoleWindow(pid, 'status');
      cachedConsole = {
        pid,
        available: Boolean(res?.found),
        visible: Boolean(res?.visible)
      };
      return { available: cachedConsole.available, visible: cachedConsole.visible };
    } catch {
      cachedConsole = { pid, available: false, visible: false };
      return { available: false, visible: false };
    }
  }

  function getCachedConsoleState() {
    return {
      available: cachedConsole.available,
      visible: cachedConsole.visible
    };
  }

  async function getConsoleState() {
    const procs = await listProcesses();
    return syncConsoleStateFromProcesses(procs);
  }

  async function toggleConsole(action = 'toggle') {
    const procs = await listProcesses();
    const pid = findControlledConsolePid(procs, userHome);
    if (!pid) {
      cachedConsole = { pid: null, available: false, visible: false };
      const err = new Error('Terminal oculto controlado pelo painel não encontrado.');
      err.statusCode = 404;
      throw err;
    }
    const res = await controlConsoleWindow(pid, action);
    if (!res?.found) {
      cachedConsole = { pid: null, available: false, visible: false };
      const err = new Error('Janela do terminal do servidor não encontrada.');
      err.statusCode = 404;
      throw err;
    }
    cachedConsole = {
      pid,
      available: true,
      visible: Boolean(res.visible)
    };
    return {
      ok: true,
      available: true,
      visible: Boolean(res.visible)
    };
  }

  return {
    startServer,
    stopServer,
    syncConsoleStateFromProcesses,
    getCachedConsoleState,
    getConsoleState,
    toggleConsole,
    getControlState,
    getLastError: () => lastError,
    close: clearStartMonitor
  };
}
