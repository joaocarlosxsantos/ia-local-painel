import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectBackendsAndHardware } from './discovery.mjs';
import { HistoryStore } from './history.mjs';
import { loadProfiles } from './profiles.mjs';
import { createServerController } from './control.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML_PATH = path.resolve(__dirname, '../public/index.html');
const FAVICON_SVG_PATH = path.resolve(__dirname, '../public/favicon.svg');
const DEFAULT_HISTORY_PATH = path.resolve(__dirname, '../data/history.json');
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../config.json');
const REPO_ROOT_PATH = path.resolve(__dirname, '..');

/**
 * Valida o header Host contra DNS rebinding.
 * Aceita apenas 127.0.0.1 ou localhost (com ou sem porta).
 * @param {string | undefined} hostHeader
 * @returns {boolean}
 */
export function isAllowedHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  // Remove :porta no final, se houver
  const match = trimmed.match(/^(127\.0\.0\.1|localhost)(?::(\d+))?$/);
  if (!match) return false;
  if (match[2]) {
    const port = Number.parseInt(match[2], 10);
    return port > 0 && port <= 65535;
  }
  return true;
}

/**
 * Valida cabeçalhos anti-CSRF para requisições de ação (POST).
 * Exige Origin idêntico à origem do painel e X-Painel-Acao: 1.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isValidCsrfRequest(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  if (origin.trim().toLowerCase() !== `http://${host.trim().toLowerCase()}`) {
    return false;
  }
  return req.headers['x-painel-acao'] === '1';
}

async function readJsonBody(req, maxBytes = 4096) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Corpo da requisição excede o limite.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    const err = new Error('JSON inválido.');
    err.statusCode = 400;
    throw err;
  }
}

function isControlledBackend(backend, consoleState) {
  if (!backend || !consoleState?.available) return false;
  if (backend.backendType === 'llama-server') {
    return (
      consoleState.rootKind === 'llama-server' &&
      consoleState.descendantPids instanceof Set &&
      consoleState.descendantPids.has(backend.pid)
    );
  }
  if (backend.backendType === 'ollama') {
    return consoleState.rootKind === 'ollama';
  }
  return false;
}

/**
 * Cria a aplicação do painel (servidor HTTP + polling + histórico + controle).
 * @param {object} [options]
 */
export async function createMonitorApp(options = {}) {
  const host = '127.0.0.1';
  const port = options.port ?? (Number(process.env.PORT) || 3789);
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const historyPath = options.historyPath || DEFAULT_HISTORY_PATH;
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const discoveryDeps = options.discoveryDeps || {};
  const controlDeps = options.controlDeps || {};
  const profilesRefreshMs = options.profilesRefreshMs ?? 15000;
  const profileOptions = options.profileOptions;

  let cachedProfiles = options.profiles || (await loadProfiles(configPath, profileOptions));
  let lastProfilesLoadAt = Date.now();

  async function getProfiles(force = false) {
    if (options.profiles) return options.profiles;
    const now = Date.now();
    if (force || now - lastProfilesLoadAt >= profilesRefreshMs) {
      cachedProfiles = await loadProfiles(configPath, profileOptions);
      lastProfilesLoadAt = now;
    }
    return cachedProfiles;
  }

  const history = new HistoryStore(historyPath);
  await history.load();

  let latestSnapshot = {
    backends: [],
    hardware: { gpu: null, ram: { totalBytes: 0, usedBytes: 0, freeBytes: 0, percent: 0 } },
    lastPollAt: 0
  };

  let pollingInFlight = null;

  const controller = createServerController({
    worktreePath: REPO_ROOT_PATH,
    fetchFn: discoveryDeps.fetchFn,
    ...controlDeps,
    checkIsOnline: async () => {
      await pollOnce();
      return latestSnapshot.backends.some((b) => b.online);
    }
  });

  async function pollOnce() {
    if (pollingInFlight) return pollingInFlight;
    pollingInFlight = (async () => {
      try {
        const now = Date.now();
        const data = await collectBackendsAndHardware(discoveryDeps);
        let historyChanged = false;

        for (const backend of data.backends) {
          if (!backend.online) continue;
          const res = history.recordSample({
            instanceKey: backend.instanceKey,
            model: backend.model,
            quantization: backend.quantization,
            backendType: backend.backendType,
            ts: now,
            promptTokens: backend.sessionPromptTokens,
            cachedTokens: backend.sessionCachedTokens,
            predictedTokens: backend.sessionPredictedTokens,
            promptSeconds: backend.promptSeconds,
            predictedSeconds: backend.predictedSeconds,
            observedTaskIds: backend.observedTaskIds
          });
          if (res.changed) historyChanged = true;
        }

        if (historyChanged) {
          await history.save();
        }

        if (Array.isArray(data.rawProcesses) && data.rawProcesses.length > 0) {
          await controller.syncConsoleStateFromProcesses(data.rawProcesses);
        } else if (controlDeps.listTargetProcesses) {
          await controller.getConsoleState();
        } else {
          await controller.syncConsoleStateFromProcesses([]);
        }

        // Remove observedTaskIds internos antes de expor na API
        const safeBackends = data.backends.map(({ observedTaskIds, ...rest }) => rest);

        latestSnapshot = {
          backends: safeBackends,
          hardware: data.hardware,
          lastPollAt: now
        };
      } finally {
        pollingInFlight = null;
      }
    })();
    return pollingInFlight;
  }

  let htmlCache = null;
  async function getIndexHtml() {
    if (options.disableHtmlCache || !htmlCache) {
      htmlCache = await fs.readFile(PUBLIC_HTML_PATH, 'utf8');
    }
    return htmlCache;
  }

  let faviconCache = null;
  async function getFaviconSvg() {
    if (options.disableHtmlCache || !faviconCache) {
      faviconCache = await fs.readFile(FAVICON_SVG_PATH, 'utf8');
    }
    return faviconCache;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(JSON.stringify({ error: 'Host não permitido' }));
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host}`);

      if (req.method === 'GET' && url.pathname === '/favicon.svg') {
        const svg = await getFaviconSvg();
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(svg);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const html = await getIndexHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;"
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        const periodParam = url.searchParams.get('period');
        const period = periodParam === '7d' || periodParam === 'all' ? periodParam : '24h';

        // Garante dados frescos se o último poll passou de 1s ou ainda não rodou
        if (Date.now() - latestSnapshot.lastPollAt > 1000) {
          await pollOnce();
        }

        const historyData = history.query(period);
        const activeProfiles = await getProfiles();
        const anyOnline = latestSnapshot.backends.some((b) => b.online);
        const consoleState = controller.getCachedConsoleState();

        const backendsWithTerminal = latestSnapshot.backends.map(({ pid, ...b }) =>
          isControlledBackend({ ...b, pid }, consoleState)
            ? {
                ...b,
                canToggleTerminal: true,
                terminalVisible: consoleState.visible
              }
            : b
        );

        const body = JSON.stringify({
          serverTime: Date.now(),
          lastPollAt: latestSnapshot.lastPollAt,
          online: anyOnline,
          period,
          backends: backendsWithTerminal,
          hardware: latestSnapshot.hardware,
          summary: historyData.summary,
          byModel: historyData.byModel,
          recentActivity: historyData.recentActivity,
          control: {
            state: controller.getControlState(anyOnline),
            lastError: controller.getLastError(),
            canToggleTerminal: consoleState.available,
            terminalVisible: consoleState.visible,
            profiles: activeProfiles.map(({ id, label, sizeBytes }) =>
              Number.isFinite(sizeBytes) && sizeBytes > 0 ? { id, label, sizeBytes } : { id, label }
            )
          }
        });

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(body);
        return;
      }

      if (
        url.pathname === '/api/server/start' ||
        url.pathname === '/api/server/stop' ||
        url.pathname === '/api/server/terminal'
      ) {
        if (req.method !== 'POST') {
          res.writeHead(405, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            Allow: 'POST'
          });
          res.end(JSON.stringify({ ok: false, error: 'Método não permitido.' }));
          return;
        }

        if (!isValidCsrfRequest(req)) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(JSON.stringify({ ok: false, error: 'Requisição bloqueada pela proteção CSRF.' }));
          return;
        }

        try {
          if (url.pathname === '/api/server/start') {
            const payload = await readJsonBody(req);
            const activeProfiles = await getProfiles();
            let selectedProfile = activeProfiles[0];
            if ('profileId' in payload && payload.profileId !== undefined) {
              if (typeof payload.profileId !== 'string' || payload.profileId.trim() === '') {
                res.writeHead(400, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff'
                });
                res.end(JSON.stringify({ ok: false, error: 'Perfil de modelo desconhecido.' }));
                return;
              }
              selectedProfile = activeProfiles.find((p) => p.id === payload.profileId.trim());
            }

            if (!selectedProfile) {
              res.writeHead(400, {
                'Content-Type': 'application/json; charset=utf-8',
                'X-Content-Type-Options': 'nosniff'
              });
              res.end(JSON.stringify({ ok: false, error: 'Perfil de modelo desconhecido.' }));
              return;
            }

            const result = await controller.startServer(selectedProfile);
            res.writeHead(202, {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Content-Type-Options': 'nosniff'
            });
            res.end(JSON.stringify({ ok: true, state: result.state }));
            return;
          }

          if (url.pathname === '/api/server/terminal') {
            const payload = await readJsonBody(req);
            if ('id' in payload && payload.id !== undefined) {
              if (typeof payload.id !== 'string' || payload.id.trim() === '') {
                res.writeHead(400, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff'
                });
                res.end(JSON.stringify({ ok: false, error: 'Identificador inválido.' }));
                return;
              }
              const targetId = payload.id.trim();
              const consoleState = controller.getCachedConsoleState();
              const targetBackend = latestSnapshot.backends.find(
                (b) => b.instanceKey === targetId
              );
              if (!targetBackend || !isControlledBackend(targetBackend, consoleState)) {
                res.writeHead(404, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff'
                });
                res.end(JSON.stringify({ ok: false, error: 'Instância controlada não encontrada.' }));
                return;
              }
            }
            const action =
              payload.action === 'show' || payload.action === 'hide' ? payload.action : 'toggle';
            const result = await controller.toggleConsole(action);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Content-Type-Options': 'nosniff'
            });
            res.end(JSON.stringify({ ok: true, visible: result.visible }));
            return;
          }

          const consoleState = controller.getCachedConsoleState();
          const controlledPorts = latestSnapshot.backends
            .filter(
              (b) =>
                b.online &&
                b.backendType === 'llama-server' &&
                Number.isInteger(b.port) &&
                b.port > 0 &&
                isControlledBackend(b, consoleState)
            )
            .map((b) => b.port);
          const result = await controller.stopServer({ ports: controlledPorts });
          await pollOnce();
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(JSON.stringify({ ok: true, state: result.state }));
          return;
        } catch (err) {
          const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
          res.writeHead(code, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: err?.message || 'Erro ao executar ação no servidor.'
            })
          );
          return;
        }
      }

      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(JSON.stringify({ error: 'Rota não encontrada' }));
    } catch {
      res.writeHead(500, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(JSON.stringify({ error: 'Erro interno ao coletar métricas' }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  let timer = null;
  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      pollOnce().catch(() => {});
    }, pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    history,
    pollOnce,
    async close() {
      controller.close();
      if (timer) clearInterval(timer);
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  let app;
  try {
    app = await createMonitorApp();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      // Segunda instância: sai limpa sem erro nem janela
      process.exit(0);
    }
    throw err;
  }
  await app.pollOnce();
  console.log(`Painel IA Local rodando em ${app.url}`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
