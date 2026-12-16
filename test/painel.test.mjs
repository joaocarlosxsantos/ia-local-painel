import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { parsePrometheusMetrics, parseLlamaCmdLine, parseQuantizationFromPath } from '../src/metrics.mjs';
import { HistoryStore } from '../src/history.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMonitorApp, isAllowedHost } from '../src/server.mjs';
import { selectProcessesToKill, findControlledConsolePid, createServerController } from '../src/control.mjs';
import { loadProfiles } from '../src/profiles.mjs';
import { collectBackendsAndHardware } from '../src/discovery.mjs';

const execFileAsync = promisify(execFile);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ia-local-test-'));
}

describe('Parse de métricas e linha de comando', () => {
  it('faz parse de /metrics Prometheus ignorando comentários e preservando valores', () => {
    const sample = `
# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed.
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total 23290
llamacpp:prompt_tokens_cached_total 65908
llamacpp:prompt_seconds_total 158.908
llamacpp:tokens_predicted_total 924
llamacpp:tokens_predicted_seconds_total 44.1386
llamacpp:requests_processing 1
llamacpp:requests_deferred 2
llamacpp:predicted_tokens_seconds 21.5
`;
    const parsed = parsePrometheusMetrics(sample);
    assert.equal(parsed['llamacpp:prompt_tokens_total'], 23290);
    assert.equal(parsed['llamacpp:prompt_tokens_cached_total'], 65908);
    assert.equal(parsed['llamacpp:prompt_seconds_total'], 158.908);
    assert.equal(parsed['llamacpp:tokens_predicted_total'], 924);
    assert.equal(parsed['llamacpp:requests_processing'], 1);
    assert.equal(parsed['llamacpp:requests_deferred'], 2);
    assert.equal(parsed['llamacpp:predicted_tokens_seconds'], 21.5);
  });

  it('extrai porta, modelo, contexto, chave e quantização da linha de comando do llama-server', () => {
    const cmd =
      'C:\\llama-server.exe -m "C:\\models\\Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf" --port 63303 -c 32768 --alias unsloth/Qwen4-35B-A3B-GGUF --api-key-file C:\\auth\\key.txt';
    const info = parseLlamaCmdLine(cmd, 1234);
    assert.equal(info.pid, 1234);
    assert.equal(info.port, 63303);
    assert.equal(info.ctxSize, 32768);
    assert.equal(info.model, 'unsloth/Qwen4-35B-A3B-GGUF');
    assert.equal(info.quantization, 'UD-IQ4_XS');
    assert.equal(info.apiKeyFile, 'C:\\auth\\key.txt');
  });

  it('extrai quantizações comuns de caminhos .gguf', () => {
    assert.equal(parseQuantizationFromPath('model-Q4_K_M.gguf'), 'Q4_K_M');
    assert.equal(parseQuantizationFromPath('DeepSeek-V3-Q8_0.gguf'), 'Q8_0');
    assert.equal(parseQuantizationFromPath('sem-quant.gguf'), 'Desconhecida');
  });
});

describe('Histórico: detecção de reinício e filtro de período', () => {
  it('detecta reinício dos contadores e mantém os totais corretos', async () => {
    const dir = await makeTempDir();
    try {
      const histFile = path.join(dir, 'history.json');
      const store = new HistoryStore(histFile);
      await store.load();

      const t0 = 1_700_000_000_000;
      // Baseline inicial
      const r0 = store.recordSample({
        instanceKey: 'llama:63303:Qwen4',
        model: 'Qwen4',
        quantization: 'UD-IQ4_XS',
        backendType: 'llama-server',
        ts: t0,
        promptTokens: 100,
        cachedTokens: 20,
        predictedTokens: 50,
        promptSeconds: 2,
        predictedSeconds: 2.5,
        observedTaskIds: [1]
      });
      assert.equal(r0.changed, false);

      // Incremento normal
      const r1 = store.recordSample({
        instanceKey: 'llama:63303:Qwen4',
        model: 'Qwen4',
        quantization: 'UD-IQ4_XS',
        backendType: 'llama-server',
        ts: t0 + 5000,
        promptTokens: 140,
        cachedTokens: 30,
        predictedTokens: 80,
        promptSeconds: 3,
        predictedSeconds: 4,
        observedTaskIds: [2]
      });
      assert.equal(r1.resetDetected, false);
      assert.equal(r1.delta.promptTokens, 40);
      assert.equal(r1.delta.predictedTokens, 30);
      assert.equal(r1.delta.requests, 1);

      // Reinício do servidor: contadores zeram e sobem para 25 / 15
      const r2 = store.recordSample({
        instanceKey: 'llama:63303:Qwen4',
        model: 'Qwen4',
        quantization: 'UD-IQ4_XS',
        backendType: 'llama-server',
        ts: t0 + 10000,
        promptTokens: 25,
        cachedTokens: 5,
        predictedTokens: 15,
        promptSeconds: 0.5,
        predictedSeconds: 0.7,
        observedTaskIds: [1]
      });
      assert.equal(r2.resetDetected, true);
      assert.equal(r2.delta.promptTokens, 25);
      assert.equal(r2.delta.predictedTokens, 15);
      assert.equal(r2.delta.resets, 1);

      await store.save();

      // Recarrega do disco e verifica totais acumulados: (40+25)=65 prompt, (30+15)=45 predicted
      const reloaded = new HistoryStore(histFile);
      await reloaded.load();
      const q = reloaded.query('all', t0 + 20000);
      assert.equal(q.summary.totalPromptTokens, 65);
      assert.equal(q.summary.totalPredictedTokens, 45);
      assert.equal(q.summary.totalRequests, 2);
      assert.equal(q.byModel[0].resets, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('filtra corretamente por período 24h, 7d e tudo', async () => {
    const dir = await makeTempDir();
    try {
      const store = new HistoryStore(path.join(dir, 'history.json'));
      const now = 1_750_000_000_000;
      const HOUR = 3_600_000;
      const DAY = 24 * HOUR;

      // Baseline antigo (10 dias atrás)
      store.recordSample({
        instanceKey: 'llama:1:M1',
        model: 'M1',
        quantization: 'Q4_K_M',
        backendType: 'llama-server',
        ts: now - 10 * DAY,
        promptTokens: 0,
        cachedTokens: 0,
        predictedTokens: 0,
        promptSeconds: 0,
        predictedSeconds: 0
      });
      // Evento há 9 dias (só entra em 'all')
      store.recordSample({
        instanceKey: 'llama:1:M1',
        model: 'M1',
        quantization: 'Q4_K_M',
        backendType: 'llama-server',
        ts: now - 9 * DAY,
        promptTokens: 100,
        cachedTokens: 0,
        predictedTokens: 50,
        promptSeconds: 1,
        predictedSeconds: 1
      });
      // Evento há 3 dias (entra em '7d' e 'all', não em '24h')
      store.recordSample({
        instanceKey: 'llama:1:M1',
        model: 'M1',
        quantization: 'Q4_K_M',
        backendType: 'llama-server',
        ts: now - 3 * DAY,
        promptTokens: 300,
        cachedTokens: 0,
        predictedTokens: 150,
        promptSeconds: 2,
        predictedSeconds: 2
      });
      // Evento há 2 horas (entra em '24h', '7d' e 'all')
      store.recordSample({
        instanceKey: 'llama:1:M1',
        model: 'M1',
        quantization: 'Q4_K_M',
        backendType: 'llama-server',
        ts: now - 2 * HOUR,
        promptTokens: 400,
        cachedTokens: 0,
        predictedTokens: 200,
        promptSeconds: 1,
        predictedSeconds: 1
      });

      const q24h = store.query('24h', now);
      const q7d = store.query('7d', now);
      const qAll = store.query('all', now);

      assert.equal(q24h.summary.totalPromptTokens, 100);
      assert.equal(q24h.summary.totalPredictedTokens, 50);

      assert.equal(q7d.summary.totalPromptTokens, 300);
      assert.equal(q7d.summary.totalPredictedTokens, 150);

      assert.equal(qAll.summary.totalPromptTokens, 400);
      assert.equal(qAll.summary.totalPredictedTokens, 200);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Servidor do painel: offline, múltiplos backends e segurança', () => {
  it('mostra offline e mantém histórico quando não há nenhum servidor de IA ligado', async () => {
    const dir = await makeTempDir();
    const historyPath = path.join(dir, 'history.json');

    // Pré-popula histórico
    const preStore = new HistoryStore(historyPath);
    preStore.recordSample({
      instanceKey: 'llama:63303:ModeloAnterior',
      model: 'ModeloAnterior',
      quantization: 'Q4_K_M',
      backendType: 'llama-server',
      ts: Date.now() - 10000,
      promptTokens: 0,
      cachedTokens: 0,
      predictedTokens: 0,
      promptSeconds: 0,
      predictedSeconds: 0
    });
    preStore.recordSample({
      instanceKey: 'llama:63303:ModeloAnterior',
      model: 'ModeloAnterior',
      quantization: 'Q4_K_M',
      backendType: 'llama-server',
      ts: Date.now() - 5000,
      promptTokens: 50,
      cachedTokens: 0,
      predictedTokens: 20,
      promptSeconds: 1,
      predictedSeconds: 1
    });
    await preStore.save();

    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath,
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => {
          throw new Error('offline');
        },
        getGpuInfo: async () => null
      }
    });

    try {
      await app.pollOnce();
      const res = await fetch(`${app.url}/api/status?period=24h`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.online, false);
      assert.equal(data.backends.length, 0);
      assert.equal(data.summary.totalTokens, 70);
      assert.equal(data.byModel[0].model, 'ModeloAnterior');
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('descobre um segundo backend simulado dinamicamente e nunca vaza segredos ou prompts', async () => {
    const dir = await makeTempDir();
    const secretValue = 'super-secret-api-key-12345';
    const secretPath = path.join(dir, 'key.txt');
    await fs.writeFile(secretPath, `${secretValue}\n`, 'utf8');

    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [
          {
            pid: 101,
            port: 61001,
            model: 'unsloth/Qwen4-35B-A3B-GGUF',
            quantization: 'UD-IQ4_XS',
            ctxSize: 32768,
            apiKeyFile: secretPath
          },
          {
            pid: 202,
            port: 61002,
            model: 'segundo-modelo-teste',
            quantization: 'Q8_0',
            ctxSize: 8192,
            apiKeyFile: null
          }
        ],
        fetchFn: async (url) => {
          if (url.includes('11434/api/ps')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                models: [
                  {
                    name: 'llama3.2:latest',
                    context_length: 8192,
                    details: { quantization_level: 'Q4_K_M' }
                  }
                ]
              })
            };
          }
          if (url.endsWith('/health')) {
            return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          }
          if (url.endsWith('/metrics')) {
            const isFirst = url.includes('61001');
            return {
              ok: true,
              status: 200,
              text: async () =>
                isFirst
                  ? 'llamacpp:prompt_tokens_total 500\nllamacpp:tokens_predicted_total 120\nllamacpp:requests_processing 1\n'
                  : 'llamacpp:prompt_tokens_total 80\nllamacpp:tokens_predicted_total 40\n'
            };
          }
          if (url.endsWith('/slots')) {
            return {
              ok: true,
              status: 200,
              json: async () => [
                {
                  id: 0,
                  id_task: 7,
                  n_ctx: 32768,
                  is_processing: true,
                  n_prompt_tokens_processed: 500,
                  prompt: 'PROMPT_CONFIDENCIAL_NAO_EXIBIR',
                  next_token: { '0': { text: 'RESPOSTA_CONFIDENCIAL' } }
                }
              ]
            };
          }
          return { ok: false, status: 404 };
        },
        getGpuInfo: async () => ({
          name: 'RTX 3060 Ti',
          vramUsedMb: 7000,
          vramTotalMb: 8192,
          vramPercent: 85.4,
          utilizationPercent: 45,
          tempC: 60,
          powerW: 150
        })
      }
    });

    try {
      await app.pollOnce();
      const res = await fetch(`${app.url}/api/status?period=24h`);
      assert.equal(res.status, 200);
      const rawText = await res.text();
      assert.equal(rawText.includes(secretValue), false, 'Chave nunca pode vazar na API');
      assert.equal(rawText.includes('PROMPT_CONFIDENCIAL'), false, 'Prompt nunca pode vazar na API');
      assert.equal(rawText.includes('RESPOSTA_CONFIDENCIAL'), false, 'Resposta nunca pode vazar na API');

      const data = JSON.parse(rawText);
      assert.equal(data.online, true);
      assert.equal(data.backends.length, 3);
      assert.deepEqual(
        data.backends.map((b) => b.model),
        ['unsloth/Qwen4-35B-A3B-GGUF', 'segundo-modelo-teste', 'llama3.2:latest']
      );
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejeita Host diferente de 127.0.0.1/localhost (proteção DNS rebinding)', async () => {
    assert.equal(isAllowedHost('127.0.0.1:3789'), true);
    assert.equal(isAllowedHost('localhost:3789'), true);
    assert.equal(isAllowedHost('evil.example.com:3789'), false);
    assert.equal(isAllowedHost('192.168.1.10:3789'), false);

    const dir = await makeTempDir();
    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => ({ ok: false, status: 404 }),
        getGpuInfo: async () => null
      }
    });

    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: app.port,
            path: '/api/status',
            method: 'GET',
            headers: { Host: 'evil.attacker.local:3789' }
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 403);
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Controle do servidor: seleção de processo, CSRF, perfis e concorrência', () => {
  it('seleciona apenas unsloth.exe e llama-server.exe sob .unsloth, ignorando python/llama/ollama/node alheios', () => {
    const fakeHome = 'C:\\Users\\dono';
    const procs = [
      {
        ProcessId: 1001,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      },
      {
        ProcessId: 1002,
        Name: 'llama-server.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\llama.cpp\\build\\bin\\Release\\llama-server.exe'
      },
      {
        ProcessId: 2001,
        Name: 'python.exe',
        ExecutablePath: 'C:\\Python312\\python.exe'
      },
      {
        ProcessId: 2002,
        Name: 'llama-server.exe',
        ExecutablePath: 'D:\\outros-modelos\\llama-server.exe'
      },
      {
        ProcessId: 2003,
        Name: 'ollama.exe',
        ExecutablePath: 'C:\\Users\\dono\\AppData\\Local\\Programs\\Ollama\\ollama.exe'
      },
      {
        ProcessId: 2004,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      }
    ];

    const sel = selectProcessesToKill(procs, fakeHome, 2004, 9999);
    assert.deepEqual(sel.unslothPids, [1001]); // 2004 ignorado por ser currentPid
    assert.deepEqual(sel.llamaPids, [1002]);
  });

  it('aplica proteção CSRF estrita (sem Origin, Origin errado, sem cabeçalho e GET)', async () => {
    const dir = await makeTempDir();
    let startCalls = 0;
    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => ({ ok: false, status: 404 }),
        getGpuInfo: async () => null
      },
      controlDeps: {
        isPortOccupied: async () => false,
        listTargetProcesses: async () => [],
        launchHiddenConsole: async () => {
          startCalls++;
          return { ok: true, conhostPid: 999 };
        }
      }
    });

    try {
      // GET nunca dispara ação
      const getRes = await fetch(`${app.url}/api/server/start`);
      assert.equal(getRes.status, 405);

      // POST sem Origin
      const noOriginRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: { 'X-Painel-Acao': '1' }
      });
      assert.equal(noOriginRes.status, 403);

      // POST com Origin errado
      const badOriginRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: { Origin: 'http://evil.local', 'X-Painel-Acao': '1' }
      });
      assert.equal(badOriginRes.status, 403);

      // POST sem cabeçalho próprio X-Painel-Acao
      const noHeaderRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: { Origin: app.url }
      });
      assert.equal(noHeaderRes.status, 403);

      assert.equal(startCalls, 0);
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recusa perfil desconhecido (400), porta 8888 ocupada (409) e ação concorrente (409)', async () => {
    const dir = await makeTempDir();
    let portBusy = false;
    let killed = false;
    let releaseStop;
    const stopGate = new Promise((resolve) => {
      releaseStop = resolve;
    });

    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-padrao',
          label: 'Modelo Padrão',
          executable: 'C:\\Users\\dono\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => ({ ok: false, status: 404 }),
        getGpuInfo: async () => null
      },
      controlDeps: {
        userHome: 'C:\\Users\\dono',
        isPortOccupied: async () => portBusy,
        listTargetProcesses: async () =>
          killed
            ? []
            : [
                {
                  ProcessId: 555,
                  Name: 'unsloth.exe',
                  ExecutablePath: 'C:\\Users\\dono\\.unsloth\\unsloth.exe'
                }
              ],
        killPid: async () => {
          await stopGate;
          killed = true;
        },
        launchHiddenConsole: async () => ({ ok: true, conhostPid: 999 })
      }
    });

    try {
      // Perfil desconhecido e profileId não-string devem retornar 400
      for (const badId of ['inexistente', 123, null, {}, '']) {
        const badProfileRes = await fetch(`${app.url}/api/server/start`, {
          method: 'POST',
          headers: {
            Origin: app.url,
            'X-Painel-Acao': '1',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ profileId: badId })
        });
        assert.equal(badProfileRes.status, 400, `Esperado 400 para profileId=${JSON.stringify(badId)}`);
      }

      // Porta 8888 ocupada recusa ligar
      portBusy = true;
      const busyRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ profileId: 'perfil-padrao' })
      });
      assert.equal(busyRes.status, 409);
      portBusy = false;

      // Trava de ação concorrente durante stopServer
      const stopPromise = fetch(`${app.url}/api/server/stop`, {
        method: 'POST',
        headers: { Origin: app.url, 'X-Painel-Acao': '1' }
      });

      // Pequena espera para stopServer entrar em transitionState = 'stopping'
      await new Promise((r) => setTimeout(r, 40));

      const concurrentRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: { Origin: app.url, 'X-Painel-Acao': '1' },
        body: '{}'
      });
      assert.equal(concurrentRes.status, 409);

      // Verifica que /api/status não expõe caminhos nem comandos dos perfis
      const statusText = await fetch(`${app.url}/api/status`).then((r) => r.text());
      assert.equal(statusText.includes('unsloth.exe'), false);
      assert.equal(statusText.includes('C:\\Users\\dono'), false);

      releaseStop();
      await stopPromise;
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('identifica conhost.exe controlado pelo painel e protege /api/server/terminal com CSRF', async () => {
    const fakeHome = 'C:\\Users\\dono';
    const controlledProcs = [
      { ProcessId: 4000, ParentProcessId: 100, Name: 'conhost.exe' },
      {
        ProcessId: 4001,
        ParentProcessId: 4000,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      },
      {
        ProcessId: 6001,
        ParentProcessId: 4001,
        Name: 'llama-server.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\llama.cpp\\llama-server.exe'
      }
    ];
    assert.equal(findControlledConsolePid(controlledProcs, fakeHome), 4001);

    const externalProcs = [
      {
        ProcessId: 5001,
        ParentProcessId: 999,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dono\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      }
    ];
    assert.equal(findControlledConsolePid(externalProcs, fakeHome), null);

    const dir = await makeTempDir();
    let visible = false;
    let statusCalls = 0;
    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [
          {
            pid: 6001,
            port: 63303,
            model: 'Qwen4',
            quantization: 'UD-IQ4_XS',
            ctxSize: 32768,
            apiKeyFile: null
          }
        ],
        fetchFn: async (url) => {
          if (url.includes('11434/api/ps')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                models: [{ name: 'ollama-m1', context_length: 4096 }]
              })
            };
          }
          if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          if (url.endsWith('/metrics')) return { ok: true, status: 200, text: async () => '' };
          if (url.endsWith('/slots')) return { ok: true, status: 200, json: async () => [] };
          return { ok: false, status: 404 };
        },
        getGpuInfo: async () => null
      },
      controlDeps: {
        userHome: fakeHome,
        listTargetProcesses: async () => controlledProcs,
        controlConsoleWindow: async (pid, action) => {
          assert.equal(pid, 4001);
          if (action === 'status') statusCalls++;
          if (action === 'toggle') visible = !visible;
          return { ok: true, found: true, visible };
        }
      }
    });

    try {
      await app.pollOnce();

      const getRes = await fetch(`${app.url}/api/server/terminal`);
      assert.equal(getRes.status, 405);

      const csrfRes = await fetch(`${app.url}/api/server/terminal`, {
        method: 'POST',
        headers: { Origin: 'http://evil.local', 'X-Painel-Acao': '1' }
      });
      assert.equal(csrfRes.status, 403);

      // id inválido (não-string) -> 400
      const badTypeRes = await fetch(`${app.url}/api/server/terminal`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: 999, action: 'toggle' })
      });
      assert.equal(badTypeRes.status, 400);

      // id inexistente ou de backend Ollama -> 404
      for (const unknownId of ['inexistente', 'ollama:11434:ollama-m1']) {
        const notFoundRes = await fetch(`${app.url}/api/server/terminal`, {
          method: 'POST',
          headers: {
            Origin: app.url,
            'X-Painel-Acao': '1',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ id: unknownId, action: 'toggle' })
        });
        assert.equal(notFoundRes.status, 404);
      }

      const okRes = await fetch(`${app.url}/api/server/terminal`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: 'llama-server:63303:Qwen4', action: 'toggle' })
      });
      assert.equal(okRes.status, 200);
      const data = await okRes.json();
      assert.equal(data.ok, true);
      assert.equal(data.visible, true);

      // GET /api/status repetido não deve disparar controlConsoleWindow('status') novamente
      const callsBeforeStatus = statusCalls;
      await fetch(`${app.url}/api/status`);
      await fetch(`${app.url}/api/status`);
      assert.equal(statusCalls, callsBeforeStatus);
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('detecta morte precoce do servidor durante startServer e exibe erro', async () => {
    const dir = await makeTempDir();
    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => ({ ok: false, status: 404 }),
        getGpuInfo: async () => null
      },
      controlDeps: {
        userHome: 'C:\\Users\\dono',
        isPortOccupied: async () => false,
        listTargetProcesses: async () => [],
        launchHiddenConsole: async () => ({ ok: true, conhostPid: 999 }),
        earlyExitGraceMs: 30,
        monitorIntervalMs: 25
      }
    });

    try {
      const startRes = await fetch(`${app.url}/api/server/start`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: '{}'
      });
      assert.equal(startRes.status, 202);

      await new Promise((r) => setTimeout(r, 150));

      const st = await fetch(`${app.url}/api/status`).then((r) => r.json());
      assert.equal(st.control.state, 'stopped');
      assert.match(st.control.lastError || '', /encerrou logo após iniciar/i);
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('escapa aspas duplas ao gerar .vbs de início no Windows (sem injeção)', async () => {
    const installerPath = path.resolve(TEST_DIR, '../instalar-inicio-windows.ps1');
    const psCmd = `. '${installerPath.replace(/'/g, "''")}'; ConvertTo-VbsStartupContent -NodeExe 'C:\\Program Files\\nodejs\\node.exe' -ServerScript 'C:\\pasta"teste\\server.mjs'`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true }
    );
    assert.ok(stdout.includes('""C:\\pasta""teste\\server.mjs""'));
  });

  it('serve /favicon.svg com Content-Type image/svg+xml e conteúdo SVG válido', async () => {
    const dir = await makeTempDir();
    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [
        {
          id: 'perfil-teste',
          label: 'Modelo Teste',
          executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
          args: ['run', '--model', 'teste']
        }
      ],
      discoveryDeps: {
        listLlamaProcesses: async () => [],
        fetchFn: async () => ({ ok: false, status: 404 }),
        getGpuInfo: async () => null
      }
    });

    try {
      const res = await fetch(`${app.url}/favicon.svg`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /^image\/svg\+xml/);
      const svg = await res.text();
      assert.ok(svg.includes('<svg') && svg.includes('</svg>'));

      const html = await fetch(`${app.url}/`).then((r) => r.text());
      assert.ok(html.includes('href="/favicon.svg"'));
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Auto-detecção de modelos, Ollama e árvore de terminal', () => {
  it('auto-detecta HuggingFace/Unsloth, agrupa shards, ignora mmproj e faz fallback para llama-server', async () => {
    const dir = await makeTempDir();
    try {
      const fakeHome = path.join(dir, 'home');
      const unslothExe = path.join(fakeHome, '.unsloth', 'studio', 'unsloth_studio', 'Scripts', 'unsloth.exe');
      await fs.mkdir(path.dirname(unslothExe), { recursive: true });
      await fs.writeFile(unslothExe, '', 'utf8');

      const hfHub = path.join(fakeHome, '.cache', 'huggingface', 'hub');
      const snapDir = path.join(hfHub, 'models--unsloth--Qwen4-35B-A3B-GGUF', 'snapshots', 'abc123');
      const variantDir = path.join(snapDir, 'UD-IQ4_XS');
      await fs.mkdir(variantDir, { recursive: true });
      await fs.mkdir(path.join(hfHub, 'models--unsloth--Qwen4-35B-A3B-GGUF', 'refs'), { recursive: true });
      await fs.writeFile(path.join(hfHub, 'models--unsloth--Qwen4-35B-A3B-GGUF', 'refs', 'main'), 'abc123\n', 'utf8');

      // Shards + mmproj
      await fs.writeFile(path.join(variantDir, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'), '', 'utf8');
      await fs.writeFile(path.join(variantDir, 'Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf'), '', 'utf8');
      await fs.writeFile(path.join(snapDir, 'mmproj-F16.gguf'), '', 'utf8');

      const profiles = await loadProfiles(undefined, {
        userHome: fakeHome,
        env: {},
        deps: { unslothExe, llamaServerExe: null, ollamaExe: null }
      });

      assert.equal(profiles.length, 1);
      assert.equal(profiles[0].label, 'Qwen4-35B-A3B (UD-IQ4_XS) · Unsloth');
      assert.equal(profiles[0].executable, unslothExe);
      assert.ok(profiles[0].args.includes('unsloth/Qwen4-35B-A3B-GGUF'));
      assert.ok(profiles[0].args.includes('UD-IQ4_XS'));

      // Sem unsloth.exe, mas com llama-server.exe
      const llamaExe = path.join(fakeHome, '.unsloth', 'llama.cpp', 'llama-server.exe');
      const llamaProfiles = await loadProfiles(undefined, {
        userHome: fakeHome,
        env: {},
        deps: { unslothExe: null, llamaServerExe: llamaExe, ollamaExe: null }
      });
      assert.equal(llamaProfiles.length, 1);
      assert.equal(llamaProfiles[0].label, 'Qwen4-35B-A3B (UD-IQ4_XS) · llama.cpp');
      assert.ok(llamaProfiles[0].args[1].endsWith('00001-of-00002.gguf'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('auto-detecta manifests do Ollama (library, namespace e host customizado)', async () => {
    const dir = await makeTempDir();
    try {
      const fakeHome = path.join(dir, 'home');
      const manifests = path.join(fakeHome, '.ollama', 'models', 'manifests');
      const files = [
        'registry.ollama.ai/library/qwen3.5/0.8b',
        'registry.ollama.ai/library/llama3.2/latest',
        'registry.ollama.ai/devuser/meu-modelo/q4',
        'hf.co/unsloth/Qwen-GGUF/Q4_K_M'
      ];
      for (const rel of files) {
        const full = path.join(manifests, ...rel.split('/'));
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, '{}', 'utf8');
      }

      const ollamaExe = 'C:\\Users\\dev\\AppData\\Local\\Programs\\Ollama\\ollama.exe';
      const profiles = await loadProfiles(undefined, {
        userHome: fakeHome,
        env: {},
        deps: { unslothExe: null, llamaServerExe: null, ollamaExe }
      });

      assert.deepEqual(
        profiles.map((p) => ({ kind: p.kind, model: p.model, label: p.label })),
        [
          { kind: 'ollama', model: 'hf.co/unsloth/Qwen-GGUF:Q4_K_M', label: 'hf.co/unsloth/Qwen-GGUF:Q4_K_M · Ollama' },
          { kind: 'ollama', model: 'devuser/meu-modelo:q4', label: 'devuser/meu-modelo:q4 · Ollama' },
          { kind: 'ollama', model: 'llama3.2', label: 'llama3.2 · Ollama' },
          { kind: 'ollama', model: 'qwen3.5:0.8b', label: 'qwen3.5:0.8b · Ollama' }
        ]
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('mescla config.json com prioridade, respeita autoDiscover:false e retorna [] quando vazio', async () => {
    const dir = await makeTempDir();
    try {
      const fakeHome = path.join(dir, 'home');
      const emptyProfiles = await loadProfiles(path.join(dir, 'inexistente.json'), {
        userHome: fakeHome,
        env: {},
        deps: { unslothExe: null, llamaServerExe: null, ollamaExe: null }
      });
      assert.deepEqual(emptyProfiles, []);

      // Cria modelo Ollama e config.json com override + extraModelDirs
      const manifests = path.join(fakeHome, '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library', 'qwen3.5');
      await fs.mkdir(manifests, { recursive: true });
      await fs.writeFile(path.join(manifests, '2b'), '{}', 'utf8');

      const extraDir = path.join(dir, 'extra-gguf');
      await fs.mkdir(extraDir, { recursive: true });
      await fs.writeFile(path.join(extraDir, 'Phi-4-Q4_K_M.gguf'), '', 'utf8');

      const configPath = path.join(dir, 'config.json');
      await fs.writeFile(
        configPath,
        JSON.stringify({
          autoDiscover: true,
          extraModelDirs: [extraDir],
          profiles: [
            {
              id: 'meu-qwen-custom',
              kind: 'ollama',
              model: 'qwen3.5:2b',
              label: 'Qwen 2B Customizado'
            }
          ]
        }),
        'utf8'
      );

      const merged = await loadProfiles(configPath, {
        userHome: fakeHome,
        env: {},
        deps: {
          unslothExe: null,
          llamaServerExe: 'C:\\Users\\dev\\llama-server.exe',
          ollamaExe: 'C:\\Users\\dev\\ollama.exe'
        }
      });

      assert.equal(merged.length, 2);
      assert.equal(merged[0].id, 'meu-qwen-custom');
      assert.equal(merged[1].label, 'Phi-4 (Q4_K_M) · llama.cpp');

      // autoDiscover: false retorna apenas explícitos
      await fs.writeFile(
        configPath,
        JSON.stringify({
          autoDiscover: false,
          extraModelDirs: [extraDir],
          profiles: [
            {
              id: 'unico',
              kind: 'ollama',
              model: 'qwen3.5:2b',
              label: 'Único'
            }
          ]
        }),
        'utf8'
      );

      const onlyExplicit = await loadProfiles(configPath, {
        userHome: fakeHome,
        env: {},
        deps: {
          unslothExe: null,
          llamaServerExe: 'C:\\Users\\dev\\llama-server.exe',
          ollamaExe: 'C:\\Users\\dev\\ollama.exe'
        }
      });
      assert.deepEqual(onlyExplicit.map((p) => p.id), ['unico']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('suporta startServer e stopServer para perfil ollama mockado sem matar ollama externo', async () => {
    const calls = [];
    let psModels = [];
    let killedPids = [];
    let ollamaPortBusy = false;
    let ollamaAlive = true;

    const controller = createServerController({
      userHome: 'C:\\Users\\dev',
      isPortOccupied: async () => ollamaPortBusy,
      launchHiddenConsole: async (profile) => {
        calls.push({ type: 'launch', executable: profile.executable, args: profile.args });
        ollamaPortBusy = true;
        ollamaAlive = true;
        return { ok: true, conhostPid: 777 };
      },
      listTargetProcesses: async () =>
        ollamaAlive
          ? [
              { ProcessId: 800, ParentProcessId: 10, Name: 'conhost.exe' },
              { ProcessId: 801, ParentProcessId: 800, Name: 'ollama.exe', ExecutablePath: 'C:\\Users\\dev\\ollama.exe' },
              { ProcessId: 902, ParentProcessId: 999, Name: 'ollama.exe', ExecutablePath: 'C:\\Users\\dev\\ollama.exe' }
            ]
          : [{ ProcessId: 902, ParentProcessId: 999, Name: 'ollama.exe', ExecutablePath: 'C:\\Users\\dev\\ollama.exe' }],
      killPid: async (pid) => {
        killedPids.push(pid);
        if (pid === 801) ollamaAlive = false;
        ollamaPortBusy = false;
      },
      fetchFn: async (url, opts) => {
        if (url.endsWith('/api/tags')) {
          return { ok: true, status: 200, json: async () => ({ models: [] }) };
        }
        if (url.endsWith('/api/generate')) {
          const body = JSON.parse(opts.body);
          calls.push({ type: 'generate', body });
          if (body.keep_alive === 0) {
            psModels = [];
          } else {
            psModels = [{ name: body.model }];
          }
          return { ok: true, status: 200, json: async () => ({ done: true }) };
        }
        if (url.endsWith('/api/ps')) {
          return { ok: true, status: 200, json: async () => ({ models: psModels }) };
        }
        return { ok: false, status: 404, json: async () => null };
      },
      checkIsOnline: async () => psModels.length > 0,
      monitorIntervalMs: 20
    });

    try {
      const startRes = await controller.startServer({
        id: 'auto-ollama-qwen3.5-0.8b',
        kind: 'ollama',
        model: 'qwen3.5:0.8b',
        executable: 'C:\\Users\\dev\\ollama.exe',
        args: ['serve']
      });
      assert.equal(startRes.state, 'starting');

      await new Promise((r) => setTimeout(r, 80));
      assert.ok(calls.some((c) => c.type === 'launch'));
      assert.ok(calls.some((c) => c.type === 'generate' && c.body.model === 'qwen3.5:0.8b' && c.body.keep_alive === '24h'));
      assert.equal(controller.getControlState(true), 'running');

      const stopRes = await controller.stopServer();
      assert.equal(stopRes.state, 'stopped');
      assert.ok(calls.some((c) => c.type === 'generate' && c.body.model === 'qwen3.5:0.8b' && c.body.keep_alive === 0));
      assert.deepEqual(killedPids, [801]);
      assert.equal(killedPids.includes(902), false);
    } finally {
      controller.close();
    }
  });

  it('aplica canToggleTerminal apenas ao backend pertencente à árvore do console controlado', async () => {
    const dir = await makeTempDir();
    const fakeHome = 'C:\\Users\\dev';
    const rawProcs = [
      { ProcessId: 4000, ParentProcessId: 100, Name: 'conhost.exe' },
      {
        ProcessId: 4001,
        ParentProcessId: 4000,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      },
      {
        ProcessId: 4002,
        ParentProcessId: 4001,
        Name: 'llama-server.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\llama.cpp\\llama-server.exe',
        CommandLine: 'llama-server.exe --port 63303 --alias ModeloControlado'
      },
      {
        ProcessId: 9001,
        ParentProcessId: 999,
        Name: 'llama-server.exe',
        ExecutablePath: 'D:\\externo\\llama-server.exe',
        CommandLine: 'llama-server.exe --port 63304 --alias ModeloExterno'
      }
    ];

    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [],
      discoveryDeps: {
        listAllProcesses: async () => rawProcs,
        fetchFn: async (url) => {
          if (url.includes('11434/api/ps')) {
            return { ok: true, status: 200, json: async () => ({ models: [{ name: 'ollama-ext' }] }) };
          }
          if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          if (url.endsWith('/metrics')) return { ok: true, status: 200, text: async () => '' };
          if (url.endsWith('/slots')) return { ok: true, status: 200, json: async () => [] };
          return { ok: false, status: 404 };
        },
        getGpuInfo: async () => null
      },
      controlDeps: {
        userHome: fakeHome,
        listTargetProcesses: async () => rawProcs,
        controlConsoleWindow: async () => ({ ok: true, found: true, visible: false })
      }
    });

    try {
      await app.pollOnce();
      const status = await fetch(`${app.url}/api/status`).then((r) => r.json());
      const controlled = status.backends.find((b) => b.model === 'ModeloControlado');
      const externalLlama = status.backends.find((b) => b.model === 'ModeloExterno');
      const externalOllama = status.backends.find((b) => b.model === 'ollama-ext');

      assert.equal(controlled.canToggleTerminal, true);
      assert.equal(Boolean(externalLlama.canToggleTerminal), false);
      assert.equal(Boolean(externalOllama.canToggleTerminal), false);
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('percorre cadeia conhost -> unsloth -> python -> python -> llama-server, marca canToggleTerminal e nao mata python.exe no stop', async () => {
    const dir = await makeTempDir();
    const fakeHome = 'C:\\Users\\dev';
    let procsAlive = true;
    const killedPids = [];

    const chainProcs = [
      { ProcessId: 4000, ParentProcessId: 100, Name: 'conhost.exe' },
      {
        ProcessId: 4001,
        ParentProcessId: 4000,
        Name: 'unsloth.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe'
      },
      {
        ProcessId: 4002,
        ParentProcessId: 4001,
        Name: 'python.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\python.exe'
      },
      {
        ProcessId: 4003,
        ParentProcessId: 4002,
        Name: 'python.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\python.exe'
      },
      {
        ProcessId: 4004,
        ParentProcessId: 4003,
        Name: 'llama-server.exe',
        ExecutablePath: 'C:\\Users\\dev\\.unsloth\\llama.cpp\\llama-server.exe',
        CommandLine: 'llama-server.exe --port 63303 --alias ModeloViaPython'
      },
      {
        ProcessId: 9001,
        ParentProcessId: 999,
        Name: 'llama-server.exe',
        ExecutablePath: 'D:\\externo\\llama-server.exe',
        CommandLine: 'llama-server.exe --port 63304 --alias ModeloExterno'
      },
      {
        ProcessId: 9002,
        ParentProcessId: 999,
        Name: 'python.exe',
        ExecutablePath: 'C:\\Python312\\python.exe'
      }
    ];

    const app = await createMonitorApp({
      port: 0,
      pollIntervalMs: 0,
      historyPath: path.join(dir, 'history.json'),
      profiles: [],
      discoveryDeps: {
        listAllProcesses: async () => (procsAlive ? chainProcs : chainProcs.filter((p) => p.ProcessId >= 9000 || p.Name === 'python.exe')),
        fetchFn: async (url) => {
          if (url.includes('11434/api/ps')) return { ok: false, status: 404 };
          if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          if (url.endsWith('/metrics')) return { ok: true, status: 200, text: async () => '' };
          if (url.endsWith('/slots')) return { ok: true, status: 200, json: async () => [] };
          return { ok: false, status: 404 };
        },
        getGpuInfo: async () => null
      },
      controlDeps: {
        userHome: fakeHome,
        isPortOccupied: async () => false,
        listTargetProcesses: async () => (procsAlive ? chainProcs : chainProcs.filter((p) => p.ProcessId >= 9000 || p.Name === 'python.exe')),
        killPid: async (pid) => {
          killedPids.push(pid);
          if (pid === 4001 || pid === 4004) procsAlive = false;
        },
        controlConsoleWindow: async () => ({ ok: true, found: true, visible: false })
      }
    });

    try {
      await app.pollOnce();
      const status = await fetch(`${app.url}/api/status`).then((r) => r.json());
      const controlled = status.backends.find((b) => b.model === 'ModeloViaPython');
      const external = status.backends.find((b) => b.model === 'ModeloExterno');

      assert.equal(controlled.canToggleTerminal, true);
      assert.equal(Boolean(external.canToggleTerminal), false);

      // /api/server/terminal rejeita backend externo nao controlado (404)
      const extTermRes = await fetch(`${app.url}/api/server/terminal`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: 'llama-server:63304:ModeloExterno', action: 'toggle' })
      });
      assert.equal(extTermRes.status, 404);

      // /api/server/terminal aceita backend controlado atras da cadeia python.exe
      const okTermRes = await fetch(`${app.url}/api/server/terminal`, {
        method: 'POST',
        headers: {
          Origin: app.url,
          'X-Painel-Acao': '1',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: 'llama-server:63303:ModeloViaPython', action: 'toggle' })
      });
      assert.equal(okTermRes.status, 200);

      // stopServer nunca deve matar python.exe (nem controlado 4002/4003 nem avulso 9002)
      const stopRes = await fetch(`${app.url}/api/server/stop`, {
        method: 'POST',
        headers: { Origin: app.url, 'X-Painel-Acao': '1' }
      });
      assert.equal(stopRes.status, 200);
      assert.equal(killedPids.includes(4002), false);
      assert.equal(killedPids.includes(4003), false);
      assert.equal(killedPids.includes(9002), false);
      assert.equal(killedPids.includes(9001), false);
      assert.ok(killedPids.includes(4001));
    } finally {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('stopServer verifica a porta customizada do perfil/processo em vez de 8888 fixa', async () => {
    const checkedPorts = [];
    let procAlive = true;

    const controller = createServerController({
      userHome: 'C:\\Users\\dev',
      isPortOccupied: async (port) => {
        checkedPorts.push(port);
        return false;
      },
      launchHiddenConsole: async () => ({ ok: true, conhostPid: 700 }),
      listTargetProcesses: async () =>
        procAlive
          ? [
              {
                ProcessId: 501,
                ParentProcessId: 100,
                Name: 'unsloth.exe',
                ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe',
                CommandLine: 'unsloth.exe studio --port 9999'
              }
            ]
          : [],
      killPid: async () => {
        procAlive = false;
      },
      fetchFn: async () => ({ ok: false, status: 404 }),
      checkIsOnline: async () => false,
      monitorIntervalMs: 50
    });

    try {
      procAlive = false;
      await controller.startServer({
        id: 'custom-port',
        label: 'Custom Port',
        executable: 'C:\\Users\\dev\\.unsloth\\unsloth.exe',
        args: ['studio', '--port', '9999']
      });
      controller.close();

      // Simula processo ativo na porta customizada 9999 durante stopServer
      procAlive = true;
      // Limpa estado 'starting' chamando stopServer (em startServer, checkIsOnline nao completou,
      // mas stopServer so bloqueia se transitionState !== null; entao testamos stopServer direto com CommandLine)
    } finally {
      controller.close();
    }

    const checkedPortsDirect = [];
    let directAlive = true;
    const directController = createServerController({
      userHome: 'C:\\Users\\dev',
      isPortOccupied: async (port) => {
        checkedPortsDirect.push(port);
        return false;
      },
      listTargetProcesses: async () =>
        directAlive
          ? [
              {
                ProcessId: 601,
                ParentProcessId: 100,
                Name: 'unsloth.exe',
                ExecutablePath: 'C:\\Users\\dev\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe',
                CommandLine: 'unsloth.exe studio --port 9999'
              }
            ]
          : [],
      killPid: async () => {
        directAlive = false;
      },
      fetchFn: async () => ({ ok: false, status: 404 })
    });

    try {
      const stopRes = await directController.stopServer();
      assert.equal(stopRes.state, 'stopped');
      assert.ok(checkedPortsDirect.includes(9999));
      assert.equal(checkedPortsDirect.includes(8888), false);
    } finally {
      directController.close();
    }
  });
});

describe('Métricas enriquecidas, tamanho de perfis e fluxo do botão Ligar', () => {
  it('expõe campos do Ollama /api/ps, cacheHitPercent e slotsActive/slotsTotal', async () => {
    const res = await collectBackendsAndHardware({
      listLlamaProcesses: async () => [
        {
          pid: 101,
          port: 63303,
          model: 'Qwen4',
          quantization: 'Q4_K_M',
          ctxSize: 32768,
          apiKeyFile: null
        },
        {
          pid: 102,
          port: 63304,
          model: 'ZeroTokens',
          quantization: 'Q8_0',
          ctxSize: 8192,
          apiKeyFile: null
        }
      ],
      fetchFn: async (url) => {
        if (url.includes('11434/api/ps')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              models: [
                {
                  name: 'qwen3.5:35b',
                  size: 20_000_000_000,
                  size_vram: 14_000_000_000,
                  context_length: 32768,
                  expires_at: '2026-12-16T18:00:00Z',
                  details: {
                    parameter_size: '35B',
                    quantization_level: 'Q4_K_M'
                  }
                }
              ]
            })
          };
        }
        if (url.startsWith('http://127.0.0.1:63303')) {
          if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          if (url.endsWith('/metrics')) {
            return {
              ok: true,
              status: 200,
              text: async () => [
                'llamacpp:prompt_tokens_total 250',
                'llamacpp:prompt_tokens_cached_total 750',
                'llamacpp:tokens_predicted_total 100'
              ].join('\n')
            };
          }
          if (url.endsWith('/slots')) {
            return {
              ok: true,
              status: 200,
              json: async () => [
                { id: 0, id_task: 1, n_ctx: 32768, is_processing: true, n_prompt_tokens_processed: 512 },
                { id: 1, id_task: 0, n_ctx: 32768, is_processing: false, n_prompt_tokens_processed: 0 }
              ]
            };
          }
        }
        if (url.startsWith('http://127.0.0.1:63304')) {
          if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
          if (url.endsWith('/metrics')) return { ok: true, status: 200, text: async () => '' };
          if (url.endsWith('/slots')) return { ok: true, status: 200, json: async () => [] };
        }
        return { ok: false, status: 404 };
      },
      getGpuInfo: async () => null
    });

    const llama = res.backends.find((b) => b.model === 'Qwen4');
    assert.equal(llama.cacheHitPercent, 75);
    assert.equal(llama.slotsActive, 1);
    assert.equal(llama.slotsTotal, 2);

    const zero = res.backends.find((b) => b.model === 'ZeroTokens');
    assert.equal(zero.cacheHitPercent, 0);
    assert.equal(zero.slotsActive, 0);
    assert.equal(zero.slotsTotal, 0);

    const ollama = res.backends.find((b) => b.backendType === 'ollama');
    assert.equal(ollama.modelSizeBytes, 20_000_000_000);
    assert.equal(ollama.vramBytes, 14_000_000_000);
    assert.equal(ollama.parameterSize, '35B');
    assert.equal(ollama.expiresAt, '2026-12-16T18:00:00Z');
  });

  it('calcula sizeBytes em shards GGUF e manifests do Ollama', async () => {
    const dir = await makeTempDir();
    try {
      const fakeHome = path.join(dir, 'home');
      const llamaExe = path.join(fakeHome, '.unsloth', 'llama.cpp', 'llama-server.exe');
      const ollamaExe = path.join(fakeHome, 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe');
      await fs.mkdir(path.dirname(llamaExe), { recursive: true });
      await fs.mkdir(path.dirname(ollamaExe), { recursive: true });
      await fs.writeFile(llamaExe, '', 'utf8');
      await fs.writeFile(ollamaExe, '', 'utf8');

      // Shards HF: 1000 + 2500 = 3500 bytes
      const hfHub = path.join(fakeHome, '.cache', 'huggingface', 'hub');
      const snapDir = path.join(hfHub, 'models--dev--ModeloShard-GGUF', 'snapshots', 's1');
      await fs.mkdir(snapDir, { recursive: true });
      await fs.writeFile(path.join(snapDir, 'ModeloShard-Q4_K_M-00001-of-00002.gguf'), Buffer.alloc(1000));
      await fs.writeFile(path.join(snapDir, 'ModeloShard-Q4_K_M-00002-of-00002.gguf'), Buffer.alloc(2500));

      // Manifest Ollama: 512 + 4000 + 1000 = 5512 bytes
      const manifestPath = path.join(
        fakeHome,
        '.ollama',
        'models',
        'manifests',
        'registry.ollama.ai',
        'library',
        'qwen3',
        '4b'
      );
      await fs.mkdir(path.dirname(manifestPath), { recursive: true });
      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          config: { size: 512 },
          layers: [{ size: 4000 }, { size: 1000 }]
        }),
        'utf8'
      );

      const profiles = await loadProfiles(undefined, {
        userHome: fakeHome,
        env: {},
        deps: { unslothExe: null, llamaServerExe: llamaExe, ollamaExe }
      });

      const hfProfile = profiles.find((p) => p.kind === 'llama-server');
      const ollamaProfile = profiles.find((p) => p.kind === 'ollama');
      assert.equal(hfProfile.sizeBytes, 3500);
      assert.equal(ollamaProfile.sizeBytes, 5512);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('não deixa #btn-power travado em disabled após sendServerAction de desligamento mesmo com polling em andamento', async () => {
    const htmlPath = path.resolve(TEST_DIR, '../public/index.html');
    const html = await fs.readFile(htmlPath, 'utf8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'tag <script> não encontrada em public/index.html');

    const elements = new Map();
    function makeEl(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          id,
          value: '',
          textContent: '',
          innerHTML: '',
          disabled: false,
          className: '',
          dataset: {},
          style: {},
          classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            toggle(c, force) {
              if (force === undefined) {
                if (this._set.has(c)) this._set.delete(c);
                else this._set.add(c);
              } else if (force) this._set.add(c);
              else this._set.delete(c);
            },
            contains(c) { return this._set.has(c); }
          },
          setAttribute() {},
          addEventListener() {},
          focus() {}
        });
      }
      return elements.get(id);
    }

    let serverState = 'running';
    let resolveInFlightStatus;
    let statusCallCount = 0;

    const fakeFetch = async (url, opts) => {
      if (url === '/api/server/stop' && opts?.method === 'POST') {
        serverState = 'stopped';
        return { ok: true, status: 200, json: async () => ({ ok: true, state: 'stopped' }) };
      }
      if (url.startsWith('/api/status')) {
        statusCallCount++;
        if (statusCallCount === 2) {
          // Simula polling anterior lento ainda em voo
          await new Promise((r) => { resolveInFlightStatus = r; });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            online: serverState === 'running',
            period: '24h',
            serverTime: Date.now(),
            backends: [],
            hardware: { gpu: null, ram: { usedBytes: 0, totalBytes: 1, percent: 0 } },
            summary: { totalRequests: 0, totalTokens: 0, avgPredictedTps: 0, avgPromptTps: 0 },
            byModel: [],
            recentActivity: [],
            control: {
              state: serverState,
              lastError: null,
              profiles: [{ id: 'p1', label: 'Modelo Teste', sizeBytes: 4 * 1024 ** 3 }]
            }
          })
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const documentStub = {
      getElementById: (id) => makeEl(id),
      querySelectorAll: () => []
    };

    const context = {
      document: documentStub,
      fetch: fakeFetch,
      Intl,
      Date,
      Math,
      Number,
      String,
      Array,
      Set,
      Map,
      JSON,
      encodeURIComponent,
      setInterval: () => 1,
      clearInterval: () => {}
    };

    const exports = vm.runInNewContext(`${scriptMatch[1]}\n;({ state, fetchStatus, sendServerAction });`, context);
    await new Promise((r) => setTimeout(r, 10));

    const btnPower = makeEl('btn-power');
    const select = makeEl('profile-select');
    assert.equal(btnPower.textContent, 'Desligar Modelo Teste');
    assert.equal(btnPower.disabled, false);

    // Dispara polling lento (statusCallCount === 2) enquanto ainda está 'running'
    const slowPoll = exports.fetchStatus();
    // Executa sendServerAction('/api/server/stop') enquanto slowPoll ainda está pendente
    const stopPromise = exports.sendServerAction('/api/server/stop', {});
    await new Promise((r) => setTimeout(r, 10));
    resolveInFlightStatus();
    await Promise.all([slowPoll, stopPromise]);

    assert.equal(exports.state.actionInFlight, false);
    assert.equal(exports.state.controlState, 'stopped');
    assert.equal(btnPower.disabled, false);
    assert.equal(select.disabled, false);
    assert.match(btnPower.textContent, /^Ligar Modelo Teste \(4 GB\)$/);
  });
});
