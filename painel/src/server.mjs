import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectBackendsAndHardware } from './discovery.mjs';
import { HistoryStore } from './history.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML_PATH = path.resolve(__dirname, '../public/index.html');
const DEFAULT_HISTORY_PATH = path.resolve(__dirname, '../data/history.json');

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
 * Cria a aplicação do painel (servidor HTTP + polling + histórico).
 * @param {object} [options]
 */
export async function createMonitorApp(options = {}) {
  const host = '127.0.0.1';
  const port = options.port ?? (Number(process.env.PORT) || 3789);
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const historyPath = options.historyPath || DEFAULT_HISTORY_PATH;
  const discoveryDeps = options.discoveryDeps || {};

  const history = new HistoryStore(historyPath);
  await history.load();

  let latestSnapshot = {
    backends: [],
    hardware: { gpu: null, ram: { totalBytes: 0, usedBytes: 0, freeBytes: 0, percent: 0 } },
    lastPollAt: 0
  };

  let pollingInFlight = null;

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
        const anyOnline = latestSnapshot.backends.some((b) => b.online);

        const body = JSON.stringify({
          serverTime: Date.now(),
          lastPollAt: latestSnapshot.lastPollAt,
          online: anyOnline,
          period,
          backends: latestSnapshot.backends,
          hardware: latestSnapshot.hardware,
          summary: historyData.summary,
          byModel: historyData.byModel,
          recentActivity: historyData.recentActivity
        });

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(body);
        return;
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
      if (timer) clearInterval(timer);
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const app = await createMonitorApp();
  await app.pollOnce();
  console.log(`Painel IA Local rodando em ${app.url}`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
