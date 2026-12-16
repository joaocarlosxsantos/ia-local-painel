import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const UNSLOTH_PORT = 8888;
const OLLAMA_PORT = 11434;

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

export function extractPortFromArgs(args, defaultPort = UNSLOTH_PORT) {
  if (!Array.isArray(args)) return defaultPort;
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-p' || args[i] === '--port') && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1], 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    }
  }
  return defaultPort;
}

function extractPortFromCommandLine(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return null;
  const match = commandLine.match(/(?:^|\s)(?:-p|--port)(?:=|\s+)(\d{1,5})(?=\s|$)/i);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : null;
}

/**
 * Seleciona apenas processos pertencentes ao servidor Unsloth/llama.cpp do usuário.
 * Nunca seleciona python.exe genérico, Ollama externo, node do painel ou shell pai.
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
 * Identifica a árvore de processos do console oculto controlado pelo painel.
 * Retorna { rootPid, rootKind, descendantPids } ou null se não houver conhost.exe dedicado.
 */
export function findControlledTreeInfo(processes, userHome = os.homedir()) {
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

  let rootPid = null;
  let rootKind = null;

  for (const proc of processes || []) {
    const pid = Number(proc?.ProcessId);
    const ppid = Number(proc?.ParentProcessId) || 0;
    const name = String(proc?.Name || '').toLowerCase();
    const exePath = normalizeWinPath(extractExePath(proc));
    if (!Number.isInteger(pid) || pid <= 0) continue;

    const hasConhost =
      conhostPids.has(ppid) || Array.from(conhostParents.values()).includes(pid);
    if (!hasConhost) continue;

    if (name === 'unsloth.exe' && exePath.startsWith(unslothPrefix)) {
      rootPid = pid;
      rootKind = 'llama-server';
      break;
    }
    if (name === 'llama-server.exe') {
      rootPid = pid;
      rootKind = 'llama-server';
      break;
    }
    if (name === 'ollama.exe') {
      rootPid = pid;
      rootKind = 'ollama';
      break;
    }
  }

  if (!rootPid) return null;

  const descendantPids = new Set([rootPid]);
  let added = true;
  while (added) {
    added = false;
    for (const proc of processes || []) {
      const pid = Number(proc?.ProcessId);
      const ppid = Number(proc?.ParentProcessId) || 0;
      if (Number.isInteger(pid) && pid > 0 && descendantPids.has(ppid) && !descendantPids.has(pid)) {
        descendantPids.add(pid);
        added = true;
      }
    }
  }

  return { rootPid, rootKind, descendantPids };
}

/**
 * Acha na árvore de processos viva o PID do processo dono do console oculto.
 * Retorna null se não houver conhost.exe dedicado na árvore (ex.: servidor externo).
 *
 * @param {Array<{ ProcessId: number, ParentProcessId?: number, Name: string, ExecutablePath?: string, CommandLine?: string }>} processes
 * @param {string} [userHome]
 * @returns {number | null}
 */
export function findControlledConsolePid(processes, userHome = os.homedir()) {
  return findControlledTreeInfo(processes, userHome)?.rootPid ?? null;
}

export async function defaultListTargetProcesses() {
  try {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"name='unsloth.exe' or name='llama-server.exe' or name='conhost.exe' or name='ollama.exe' or name='python.exe'\" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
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

async function fetchJsonWithTimeout(fetchFn, url, options = {}, timeoutMs = 1000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...options, signal: controller.signal });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

export function createServerController(options = {}) {
  const userHome = options.userHome || os.homedir();
  const listProcesses = options.listTargetProcesses || defaultListTargetProcesses;
  const killPid = options.killPid || defaultTaskKill;
  const isPortOccupied = options.isPortOccupied || defaultIsPortOccupied;
  const launchHiddenConsole = options.launchHiddenConsole || defaultLaunchHiddenConsole;
  const controlConsoleWindow = options.controlConsoleWindow || defaultControlConsoleWindow;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const ollamaBaseUrl = options.ollamaBaseUrl || `http://127.0.0.1:${OLLAMA_PORT}`;
  const ollamaReadyTimeoutMs = options.ollamaReadyTimeoutMs ?? 15000;
  const startTimeoutMs = options.startTimeoutMs ?? 90000;
  const earlyExitGraceMs = options.earlyExitGraceMs ?? 3000;
  const monitorIntervalMs = options.monitorIntervalMs ?? 1500;
  const checkIsOnline = options.checkIsOnline || (async () => false);

  let transitionState = null; // 'starting' | 'stopping' | null
  let lastError = null;
  let lastStartedPort = null;
  let startMonitorTimer = null;
  let cachedConsole = {
    pid: null,
    rootKind: null,
    descendantPids: new Set(),
    available: false,
    visible: false
  };

  function clearStartMonitor() {
    if (startMonitorTimer) {
      clearInterval(startMonitorTimer);
      startMonitorTimer = null;
    }
  }

  function getControlState(anyOnline) {
    if (transitionState === 'starting') {
      if (anyOnline) {
        transitionState = null;
        clearStartMonitor();
        return 'running';
      }
      return 'starting';
    }
    if (transitionState === 'stopping') {
      return 'stopping';
    }
    return anyOnline ? 'running' : 'stopped';
  }

  async function unloadOllamaModels() {
    const psRes = await fetchJsonWithTimeout(fetchFn, `${ollamaBaseUrl}/api/ps`, {}, 1000);
    if (!psRes.ok || !Array.isArray(psRes.data?.models) || psRes.data.models.length === 0) {
      return false;
    }

    for (const m of psRes.data.models) {
      const modelName = m?.name || m?.model;
      if (!modelName) continue;
      await fetchJsonWithTimeout(
        fetchFn,
        `${ollamaBaseUrl}/api/generate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelName,
            prompt: '',
            keep_alive: 0,
            stream: false
          })
        },
        3000
      );
    }
    return true;
  }

  async function stopServer(stopOptions = {}) {
    if (transitionState) {
      const err = new Error('Já existe uma ação em andamento.');
      err.statusCode = 409;
      throw err;
    }

    clearStartMonitor();
    transitionState = 'stopping';
    lastError = null;

    try {
      // Descarrega modelos Ollama da VRAM imediatamente se houver algum ativo
      await unloadOllamaModels();

      const initialProcs = await listProcesses();
      const { unslothPids, llamaPids } = selectProcessesToKill(initialProcs, userHome);
      const controlledTree = findControlledTreeInfo(initialProcs, userHome);
      const procNameByPid = new Map(
        (initialProcs || []).map((p) => [Number(p?.ProcessId), String(p?.Name || '').toLowerCase()])
      );

      for (const pid of unslothPids) {
        try {
          await killPid(pid);
        } catch {
          // Processo pode já ter encerrado
        }
      }

      // Encerra ollama.exe apenas se pertencer ao console oculto controlado pelo painel
      if (controlledTree?.rootKind === 'ollama' && controlledTree.rootPid) {
        try {
          await killPid(controlledTree.rootPid);
        } catch {
          // Ignora se já encerrado
        }
      }

      if (unslothPids.length > 0 || llamaPids.length > 0) {
        await delay(500);
      }

      // Varredura de llama-server.exe órfãos sob .unsloth\llama.cpp\ ou árvore controlada
      // Nunca inclui python.exe na lista de kill
      const remainingProcs = await listProcesses();
      const orphanSelection = selectProcessesToKill(remainingProcs, userHome);
      const remainingLlama = new Set([...llamaPids, ...orphanSelection.llamaPids]);
      if (controlledTree?.rootKind === 'llama-server') {
        for (const pid of controlledTree.descendantPids) {
          const name = procNameByPid.get(pid);
          if (name === 'llama-server.exe' || name === 'unsloth.exe' || name === 'conhost.exe') {
            remainingLlama.add(pid);
          }
        }
      }
      for (const pid of remainingLlama) {
        try {
          await killPid(pid);
        } catch {
          // Ignora se já encerrado
        }
      }

      const hadManagedLlama = unslothPids.length > 0 || remainingLlama.size > 0;
      const portsToCheck = new Set();
      if (Array.isArray(stopOptions?.ports)) {
        for (const p of stopOptions.ports) {
          if (Number.isInteger(p) && p > 0 && p <= 65535) portsToCheck.add(p);
        }
      }
      if (Number.isInteger(lastStartedPort) && lastStartedPort > 0 && lastStartedPort <= 65535) {
        portsToCheck.add(lastStartedPort);
      }
      const trackedPids = new Set([...unslothPids, ...llamaPids, ...remainingLlama]);
      for (const proc of initialProcs || []) {
        const pid = Number(proc?.ProcessId);
        if (!trackedPids.has(pid)) continue;
        const cmdPort = extractPortFromCommandLine(proc?.CommandLine);
        if (cmdPort) portsToCheck.add(cmdPort);
      }
      if (portsToCheck.size === 0 && hadManagedLlama) {
        portsToCheck.add(UNSLOTH_PORT);
      }

      // Aguarda processos controlados sumirem e portas controladas liberarem (até 10s)
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const procs = await listProcesses();
        const sel = selectProcessesToKill(procs, userHome);
        const tree = findControlledTreeInfo(procs, userHome);
        let portBusy = false;
        if (hadManagedLlama) {
          for (const p of portsToCheck) {
            if (await isPortOccupied(p)) {
              portBusy = true;
              break;
            }
          }
        }
        if (sel.unslothPids.length === 0 && sel.llamaPids.length === 0 && !tree && !portBusy) {
          lastStartedPort = null;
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

  async function waitForOllamaTags(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await fetchJsonWithTimeout(fetchFn, `${ollamaBaseUrl}/api/tags`, {}, 1000);
      if (res.ok) return true;
      await delay(250);
    }
    return false;
  }

  async function startOllamaProfile(profile) {
    if (!profile?.model) {
      const err = new Error('Perfil Ollama sem nome de modelo.');
      err.statusCode = 400;
      lastError = err.message;
      throw err;
    }

    const ollamaPortBusy = await isPortOccupied(OLLAMA_PORT);
    if (!ollamaPortBusy) {
      try {
        await launchHiddenConsole(profile);
      } catch {
        lastError = 'Não foi possível iniciar o servidor em console oculto no Windows.';
        const wrapped = new Error(lastError);
        wrapped.statusCode = 502;
        throw wrapped;
      }
    }

    transitionState = 'starting';
    lastError = null;

    // Aguarda /api/tags e solicita carregamento do modelo em VRAM em background
    (async () => {
      try {
        if (!ollamaPortBusy) {
          const ready = await waitForOllamaTags(ollamaReadyTimeoutMs);
          if (!ready) {
            if (transitionState === 'starting') {
              lastError = 'Ollama não respondeu em /api/tags dentro do prazo.';
              transitionState = null;
              clearStartMonitor();
            }
            return;
          }
        }

        const genRes = await fetchJsonWithTimeout(
          fetchFn,
          `${ollamaBaseUrl}/api/generate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: profile.model,
              prompt: '',
              keep_alive: '24h',
              stream: false
            })
          },
          startTimeoutMs
        );

        if (!genRes.ok && transitionState === 'starting') {
          lastError = `Falha ao carregar modelo ${profile.model} no Ollama.`;
          transitionState = null;
          clearStartMonitor();
          return;
        }

        const online = await checkIsOnline();
        if (online && transitionState === 'starting') {
          transitionState = null;
          clearStartMonitor();
        }
      } catch {
        if (transitionState === 'starting') {
          lastError = `Erro ao carregar modelo ${profile.model} no Ollama.`;
          transitionState = null;
          clearStartMonitor();
        }
      }
    })();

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
    }, monitorIntervalMs);
    if (typeof startMonitorTimer.unref === 'function') startMonitorTimer.unref();

    return { ok: true, state: 'starting' };
  }

  async function startServer(profile) {
    if (transitionState) {
      const err = new Error('Já existe uma ação em andamento.');
      err.statusCode = 409;
      throw err;
    }

    if (profile?.kind === 'ollama') {
      return startOllamaProfile(profile);
    }

    const targetPort = extractPortFromArgs(profile?.args, UNSLOTH_PORT);
    const portBusy = await isPortOccupied(targetPort);
    if (portBusy) {
      const err = new Error(
        `A porta ${targetPort} já está ocupada. Encerre o processo atual antes de ligar.`
      );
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
      lastStartedPort = targetPort;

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
            const selAfter = selectProcessesToKill(procs, userHome);
            const tree = findControlledTreeInfo(procs, userHome);
            if (selAfter.unslothPids.length === 0 && selAfter.llamaPids.length === 0 && !tree) {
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
    } catch {
      transitionState = null;
      lastError = 'Não foi possível iniciar o servidor em console oculto no Windows.';
      const wrapped = new Error(lastError);
      wrapped.statusCode = 502;
      throw wrapped;
    }
  }

  async function syncConsoleStateFromProcesses(processes) {
    const tree = findControlledTreeInfo(processes, userHome);
    if (!tree) {
      cachedConsole = {
        pid: null,
        rootKind: null,
        descendantPids: new Set(),
        available: false,
        visible: false
      };
      return { available: false, visible: false };
    }
    if (cachedConsole.pid === tree.rootPid && cachedConsole.available) {
      cachedConsole.rootKind = tree.rootKind;
      cachedConsole.descendantPids = tree.descendantPids;
      return { available: true, visible: cachedConsole.visible };
    }
    try {
      const res = await controlConsoleWindow(tree.rootPid, 'status');
      cachedConsole = {
        pid: tree.rootPid,
        rootKind: tree.rootKind,
        descendantPids: tree.descendantPids,
        available: Boolean(res?.found),
        visible: Boolean(res?.visible)
      };
      return { available: cachedConsole.available, visible: cachedConsole.visible };
    } catch {
      cachedConsole = {
        pid: tree.rootPid,
        rootKind: tree.rootKind,
        descendantPids: tree.descendantPids,
        available: false,
        visible: false
      };
      return { available: false, visible: false };
    }
  }

  function getCachedConsoleState() {
    return {
      available: cachedConsole.available,
      visible: cachedConsole.visible,
      rootPid: cachedConsole.pid,
      rootKind: cachedConsole.rootKind,
      descendantPids: cachedConsole.descendantPids
    };
  }

  async function getConsoleState() {
    const procs = await listProcesses();
    return syncConsoleStateFromProcesses(procs);
  }

  async function toggleConsole(action = 'toggle') {
    const procs = await listProcesses();
    const tree = findControlledTreeInfo(procs, userHome);
    if (!tree) {
      cachedConsole = {
        pid: null,
        rootKind: null,
        descendantPids: new Set(),
        available: false,
        visible: false
      };
      const err = new Error('Terminal oculto controlado pelo painel não encontrado.');
      err.statusCode = 404;
      throw err;
    }
    const res = await controlConsoleWindow(tree.rootPid, action);
    if (!res?.found) {
      cachedConsole = {
        pid: null,
        rootKind: null,
        descendantPids: new Set(),
        available: false,
        visible: false
      };
      const err = new Error('Janela do terminal do servidor não encontrada.');
      err.statusCode = 404;
      throw err;
    }
    cachedConsole = {
      pid: tree.rootPid,
      rootKind: tree.rootKind,
      descendantPids: tree.descendantPids,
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
