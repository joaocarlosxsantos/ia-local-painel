import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { parseLlamaCmdLine, parsePrometheusMetrics, parseQuantizationFromPath } from './metrics.mjs';

const execFileAsync = promisify(execFile);
const IGNORED_PORTS = new Set([8888]); // Proxy do Unsloth rejeita a chave do llama-server

async function readFirstLineSecret(filePath) {
  if (!filePath) return null;
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const firstLine = content.split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
}

export async function defaultListAllRelevantProcesses() {
  try {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"name='llama-server.exe' or name='unsloth.exe' or name='conhost.exe' or name='ollama.exe' or name='python.exe'\" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { timeout: 4000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export function extractLlamaProcsFromList(rawProcesses) {
  return (rawProcesses || [])
    .filter(
      (item) =>
        item &&
        String(item.Name || '').toLowerCase() === 'llama-server.exe' &&
        typeof item.CommandLine === 'string'
    )
    .map((item) => parseLlamaCmdLine(item.CommandLine, Number(item.ProcessId) || 0))
    .filter((item) => item.port && !IGNORED_PORTS.has(item.port));
}

export async function defaultListLlamaProcesses() {
  const all = await defaultListAllRelevantProcesses();
  return extractLlamaProcsFromList(all);
}

export async function defaultGetGpuInfo() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw',
        '--format=csv,noheader,nounits'
      ],
      { timeout: 3000, windowsHide: true }
    );
    const line = stdout.trim().split(/\r?\n/)[0];
    if (!line) return null;
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 6) return null;
    const vramUsedMb = Number(parts[1]);
    const vramTotalMb = Number(parts[2]);
    return {
      name: parts[0] || 'GPU NVIDIA',
      vramUsedMb: Number.isFinite(vramUsedMb) ? vramUsedMb : 0,
      vramTotalMb: Number.isFinite(vramTotalMb) ? vramTotalMb : 0,
      vramPercent: vramTotalMb > 0 ? Number(((vramUsedMb / vramTotalMb) * 100).toFixed(1)) : 0,
      utilizationPercent: Number.isFinite(Number(parts[3])) ? Number(parts[3]) : 0,
      tempC: Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 0,
      powerW: Number.isFinite(Number(parts[5])) ? Number(parts[5]) : 0
    };
  } catch {
    return null;
  }
}

export function getRamInfo() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    totalBytes,
    usedBytes,
    freeBytes,
    percent: totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0
  };
}

async function fetchJsonWithTimeout(fetchFn, url, options = {}, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...options, signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(fetchFn, url, options = {}, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...options, signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status, text: '' };
    const text = await res.text();
    return { ok: true, status: res.status, text };
  } catch {
    return { ok: false, status: 0, text: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Coleta o estado de todos os backends ativos (llama-server e Ollama) e hardware.
 * @param {object} [deps]
 */
export async function collectBackendsAndHardware(deps = {}) {
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const getGpu = deps.getGpuInfo || defaultGetGpuInfo;
  const getRam = deps.getRamInfo || getRamInfo;
  const readSecret = deps.readSecret || readFirstLineSecret;
  const ollamaUrl = deps.ollamaUrl || 'http://127.0.0.1:11434/api/ps';

  let rawProcesses = [];
  let llamaProcsPromise;
  if (deps.listLlamaProcesses) {
    llamaProcsPromise = deps.listLlamaProcesses();
  } else {
    const listAll = deps.listAllProcesses || defaultListAllRelevantProcesses;
    llamaProcsPromise = listAll().then((all) => {
      rawProcesses = Array.isArray(all) ? all : [];
      return extractLlamaProcsFromList(rawProcesses);
    });
  }

  const [llamaProcs, gpu, ollamaRes] = await Promise.all([
    llamaProcsPromise,
    getGpu(),
    fetchJsonWithTimeout(fetchFn, ollamaUrl, {}, 800)
  ]);

  const backends = [];

  // 1. Backends llama-server descobertos dinamicamente
  const llamaResults = await Promise.all(
    llamaProcs.map(async (proc) => {
      const baseUrl = `http://127.0.0.1:${proc.port}`;
      const apiKey = proc.apiKeyFile ? await readSecret(proc.apiKeyFile) : null;
      const authHeaders = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

      const [healthRes, metricsRes, slotsRes] = await Promise.all([
        fetchJsonWithTimeout(fetchFn, `${baseUrl}/health`, {}, 1000),
        fetchTextWithTimeout(fetchFn, `${baseUrl}/metrics`, { headers: authHeaders }, 1200),
        fetchJsonWithTimeout(fetchFn, `${baseUrl}/slots`, { headers: authHeaders }, 1200)
      ]);

      const isOnline = healthRes.ok && (healthRes.data?.status === 'ok' || healthRes.data?.status === 'loading model' || metricsRes.ok);
      const metrics = metricsRes.ok ? parsePrometheusMetrics(metricsRes.text) : {};

      // Sanitiza /slots: apenas campos numéricos/booleanos, nunca texto de prompt/resposta
      const rawSlots = Array.isArray(slotsRes.data) ? slotsRes.data : [];
      const slots = rawSlots.map((s) => ({
        id: Number(s?.id) || 0,
        id_task: Number(s?.id_task) || 0,
        n_ctx: Number(s?.n_ctx) || proc.ctxSize || 0,
        is_processing: Boolean(s?.is_processing),
        tokens_processed: Number(s?.n_prompt_tokens_processed) || Number(s?.n_prompt_tokens) || 0,
        tokens_cached: Number(s?.n_prompt_tokens_cache) || 0
      }));

      const contextSize = slots[0]?.n_ctx || proc.ctxSize || 0;
      const activeSlotTokens = slots.reduce((max, s) => Math.max(max, s.tokens_processed), 0);
      const contextUsed = activeSlotTokens > 0 ? activeSlotTokens : (metrics['llamacpp:n_tokens_max'] || 0);
      const contextPercent = contextSize > 0 ? Math.min(100, Number(((contextUsed / contextSize) * 100).toFixed(1))) : 0;

      const promptTokens = metrics['llamacpp:prompt_tokens_total'] || 0;
      const cachedTokens = metrics['llamacpp:prompt_tokens_cached_total'] || 0;
      const predictedTokens = metrics['llamacpp:tokens_predicted_total'] || 0;
      const promptSeconds = metrics['llamacpp:prompt_seconds_total'] || 0;
      const predictedSeconds = metrics['llamacpp:tokens_predicted_seconds_total'] || 0;

      // No Prometheus do llama.cpp, prompt_tokens_total contabiliza tokens avaliados (não cacheados)
      // e prompt_tokens_cached_total contabiliza tokens reaproveitados do KV cache; o total visto é a soma dos dois.
      const totalPromptSeen = promptTokens + cachedTokens;
      const cacheHitPercent =
        totalPromptSeen > 0
          ? Math.min(100, Number(((cachedTokens / totalPromptSeen) * 100).toFixed(1)))
          : 0;

      const slotsActive = slots.filter((s) => s.is_processing).length;
      const slotsTotal = slots.length;

      // Taxa instantânea ou média da sessão
      const instantPromptTps = metrics['llamacpp:prompt_tokens_seconds'] || 0;
      const instantPredictedTps = metrics['llamacpp:predicted_tokens_seconds'] || 0;
      const sessionPromptTps = promptSeconds > 0 ? Number((promptTokens / promptSeconds).toFixed(1)) : 0;
      const sessionPredictedTps = predictedSeconds > 0 ? Number((predictedTokens / predictedSeconds).toFixed(1)) : 0;

      return {
        instanceKey: `llama-server:${proc.port}:${proc.model}`,
        backendType: 'llama-server',
        pid: proc.pid,
        port: proc.port,
        online: Boolean(isOnline),
        statusText: healthRes.data?.status || (isOnline ? 'ok' : 'offline'),
        model: proc.model,
        quantization: proc.quantization || 'Desconhecida',
        contextSize,
        contextUsed,
        contextPercent,
        promptTps: instantPromptTps > 0 ? Number(instantPromptTps.toFixed(1)) : sessionPromptTps,
        predictedTps: instantPredictedTps > 0 ? Number(instantPredictedTps.toFixed(1)) : sessionPredictedTps,
        instantPromptTps: Number(instantPromptTps.toFixed(1)),
        instantPredictedTps: Number(instantPredictedTps.toFixed(1)),
        requestsProcessing: metrics['llamacpp:requests_processing'] ?? slotsActive,
        requestsDeferred: metrics['llamacpp:requests_deferred'] || 0,
        sessionPromptTokens: promptTokens,
        sessionCachedTokens: cachedTokens,
        cacheHitPercent,
        sessionPredictedTokens: predictedTokens,
        sessionTotalTokens: promptTokens + predictedTokens,
        promptSeconds,
        predictedSeconds,
        slotsActive,
        slotsTotal,
        observedTaskIds: slots.map((s) => s.id_task).filter((id) => id > 0),
        slots
      };
    })
  );

  backends.push(...llamaResults);

  // 2. Backends Ollama (se responder em 127.0.0.1:11434/api/ps)
  if (ollamaRes.ok && Array.isArray(ollamaRes.data?.models)) {
    for (const m of ollamaRes.data.models) {
      const modelName = String(m?.name || m?.model || 'ollama-model');
      const quant = m?.details?.quantization_level || parseQuantizationFromPath(modelName);
      const ctxLen = Number(m?.context_length) || 0;
      const rawSize = Number(m?.size);
      const rawVram = Number(m?.size_vram);
      const modelSizeBytes = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0;
      const vramBytes = Number.isFinite(rawVram) && rawVram >= 0 ? rawVram : 0;
      const parameterSize =
        typeof m?.details?.parameter_size === 'string' && m.details.parameter_size.trim()
          ? m.details.parameter_size.trim()
          : null;
      const expiresAt =
        typeof m?.expires_at === 'string' && m.expires_at.trim() ? m.expires_at.trim() : null;
      backends.push({
        instanceKey: `ollama:11434:${modelName}`,
        backendType: 'ollama',
        port: 11434,
        online: true,
        statusText: 'ok',
        model: modelName,
        quantization: quant,
        parameterSize,
        modelSizeBytes,
        vramBytes,
        expiresAt,
        contextSize: ctxLen,
        contextUsed: 0,
        contextPercent: 0,
        promptTps: 0,
        predictedTps: 0,
        instantPromptTps: 0,
        instantPredictedTps: 0,
        requestsProcessing: 0,
        requestsDeferred: 0,
        sessionPromptTokens: 0,
        sessionCachedTokens: 0,
        cacheHitPercent: 0,
        sessionPredictedTokens: 0,
        sessionTotalTokens: 0,
        promptSeconds: 0,
        predictedSeconds: 0,
        slotsActive: 0,
        slotsTotal: 0,
        observedTaskIds: [],
        slots: []
      });
    }
  }

  return {
    backends,
    rawProcesses,
    hardware: {
      gpu,
      ram: getRam()
    }
  };
}
