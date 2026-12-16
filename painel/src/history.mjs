import fs from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_EVENTS = 200;
const MAX_BUCKETS = 24 * 90; // 90 dias de buckets por hora

function toHourBucket(ts) {
  return Math.floor(ts / (60 * 60 * 1000)) * (60 * 60 * 1000);
}

function emptyCounters() {
  return {
    requests: 0,
    promptTokens: 0,
    cachedTokens: 0,
    predictedTokens: 0,
    promptSeconds: 0,
    predictedSeconds: 0,
    resets: 0
  };
}

export class HistoryStore {
  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.state = {
      version: 1,
      lastRaw: {},
      seenTasks: {},
      totalsByModel: {},
      hourlyBuckets: [],
      recentEvents: []
    };
    this._savePromise = Promise.resolve();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.state = {
          version: 1,
          lastRaw: parsed.lastRaw && typeof parsed.lastRaw === 'object' ? parsed.lastRaw : {},
          seenTasks: parsed.seenTasks && typeof parsed.seenTasks === 'object' ? parsed.seenTasks : {},
          totalsByModel: parsed.totalsByModel && typeof parsed.totalsByModel === 'object' ? parsed.totalsByModel : {},
          hourlyBuckets: Array.isArray(parsed.hourlyBuckets) ? parsed.hourlyBuckets : [],
          recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents : []
        };
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // Arquivo corrompido: inicia limpo sem quebrar o painel
        this.state = {
          version: 1,
          lastRaw: {},
          seenTasks: {},
          totalsByModel: {},
          hourlyBuckets: [],
          recentEvents: []
        };
      }
    }
  }

  async save() {
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp`;
    const payload = JSON.stringify(this.state, null, 2);

    this._savePromise = this._savePromise.then(async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmpPath, payload, 'utf8');
      await fs.rename(tmpPath, this.filePath);
    });
    return this._savePromise;
  }

  /**
   * Aplica uma amostra de contadores cumulativos de um backend.
   * Detecta reinício de contadores (quando o valor atual é menor que o anterior)
   * e soma apenas deltas positivos ao histórico.
   *
   * @param {object} sample
   * @param {string} sample.instanceKey
   * @param {string} sample.model
   * @param {string} sample.quantization
   * @param {string} sample.backendType
   * @param {number} [sample.ts]
   * @param {number} sample.promptTokens
   * @param {number} sample.cachedTokens
   * @param {number} sample.predictedTokens
   * @param {number} sample.promptSeconds
   * @param {number} sample.predictedSeconds
   * @param {number[]} [sample.observedTaskIds]
   * @returns {{ delta: object, resetDetected: boolean, changed: boolean }}
   */
  recordSample(sample) {
    const ts = Number.isFinite(sample.ts) ? sample.ts : Date.now();
    const key = sample.instanceKey;
    const prev = this.state.lastRaw[key];

    const curr = {
      promptTokens: Math.max(0, Number(sample.promptTokens) || 0),
      cachedTokens: Math.max(0, Number(sample.cachedTokens) || 0),
      predictedTokens: Math.max(0, Number(sample.predictedTokens) || 0),
      promptSeconds: Math.max(0, Number(sample.promptSeconds) || 0),
      predictedSeconds: Math.max(0, Number(sample.predictedSeconds) || 0)
    };

    if (!this.state.totalsByModel[sample.model]) {
      this.state.totalsByModel[sample.model] = {
        ...emptyCounters(),
        model: sample.model,
        quantization: sample.quantization || 'Desconhecida',
        backendType: sample.backendType || 'llama-server',
        lastSeen: ts
      };
    }

    const modelEntry = this.state.totalsByModel[sample.model];
    if (sample.quantization && sample.quantization !== 'Desconhecida') {
      modelEntry.quantization = sample.quantization;
    }
    if (sample.backendType) {
      modelEntry.backendType = sample.backendType;
    }
    modelEntry.lastSeen = Math.max(modelEntry.lastSeen || 0, ts);

    if (!prev) {
      this.state.lastRaw[key] = curr;
      if (Array.isArray(sample.observedTaskIds)) {
        this.state.seenTasks[key] = sample.observedTaskIds.slice(-20);
      }
      return { delta: emptyCounters(), resetDetected: false, changed: false };
    }

    const resetDetected =
      curr.promptTokens < prev.promptTokens ||
      curr.predictedTokens < prev.predictedTokens ||
      curr.cachedTokens < prev.cachedTokens;

    const calcDelta = (c, p) => (c < p ? c : c - p);

    const promptDelta = calcDelta(curr.promptTokens, prev.promptTokens);
    const cachedDelta = calcDelta(curr.cachedTokens, prev.cachedTokens);
    const predictedDelta = calcDelta(curr.predictedTokens, prev.predictedTokens);
    const promptSecDelta = calcDelta(curr.promptSeconds, prev.promptSeconds);
    const predictedSecDelta = calcDelta(curr.predictedSeconds, prev.predictedSeconds);

    // Contagem de requisições: usa novos id_task vistos nos slots ou infere 1 se houve geração de tokens
    const prevTasks = new Set(this.state.seenTasks[key] || []);
    const incomingTasks = Array.isArray(sample.observedTaskIds)
      ? sample.observedTaskIds.filter((id) => Number.isFinite(id) && id > 0)
      : [];
    let newTasksCount = 0;
    for (const id of incomingTasks) {
      if (!prevTasks.has(id)) {
        newTasksCount++;
        prevTasks.add(id);
      }
    }
    if (resetDetected) {
      prevTasks.clear();
      for (const id of incomingTasks) prevTasks.add(id);
    }
    this.state.seenTasks[key] = Array.from(prevTasks).slice(-30);

    const hasTokenActivity = promptDelta > 0 || predictedDelta > 0;
    const requestsDelta = newTasksCount > 0 ? newTasksCount : (hasTokenActivity ? 1 : 0);

    this.state.lastRaw[key] = curr;

    if (!hasTokenActivity && !resetDetected && requestsDelta === 0) {
      return { delta: emptyCounters(), resetDetected: false, changed: false };
    }

    const delta = {
      requests: requestsDelta,
      promptTokens: promptDelta,
      cachedTokens: cachedDelta,
      predictedTokens: predictedDelta,
      promptSeconds: promptSecDelta,
      predictedSeconds: predictedSecDelta,
      resets: resetDetected ? 1 : 0
    };

    modelEntry.requests += delta.requests;
    modelEntry.promptTokens += delta.promptTokens;
    modelEntry.cachedTokens += delta.cachedTokens;
    modelEntry.predictedTokens += delta.predictedTokens;
    modelEntry.promptSeconds += delta.promptSeconds;
    modelEntry.predictedSeconds += delta.predictedSeconds;
    modelEntry.resets += delta.resets;

    // Atualiza bucket horário para filtro de período (24h / 7d / all)
    const bucketTs = toHourBucket(ts);
    let bucket = this.state.hourlyBuckets.find(
      (b) => b.bucketTs === bucketTs && b.model === sample.model
    );
    if (!bucket) {
      bucket = {
        bucketTs,
        model: sample.model,
        quantization: modelEntry.quantization,
        backendType: modelEntry.backendType,
        ...emptyCounters()
      };
      this.state.hourlyBuckets.push(bucket);
      if (this.state.hourlyBuckets.length > MAX_BUCKETS) {
        this.state.hourlyBuckets.sort((a, b) => a.bucketTs - b.bucketTs);
        this.state.hourlyBuckets = this.state.hourlyBuckets.slice(-MAX_BUCKETS);
      }
    }
    bucket.quantization = modelEntry.quantization;
    bucket.requests += delta.requests;
    bucket.promptTokens += delta.promptTokens;
    bucket.cachedTokens += delta.cachedTokens;
    bucket.predictedTokens += delta.predictedTokens;
    bucket.promptSeconds += delta.promptSeconds;
    bucket.predictedSeconds += delta.predictedSeconds;
    bucket.resets += delta.resets;

    if (hasTokenActivity) {
      const tpsOut = predictedSecDelta > 0 ? Number((predictedDelta / predictedSecDelta).toFixed(1)) : 0;
      const tpsIn = promptSecDelta > 0 ? Number((promptDelta / promptSecDelta).toFixed(1)) : 0;
      this.state.recentEvents.unshift({
        ts,
        model: sample.model,
        quantization: modelEntry.quantization,
        backendType: modelEntry.backendType,
        requests: delta.requests,
        promptTokens: delta.promptTokens,
        cachedTokens: delta.cachedTokens,
        predictedTokens: delta.predictedTokens,
        totalTokens: delta.promptTokens + delta.predictedTokens,
        tpsIn,
        tpsOut,
        durationSec: Number((promptSecDelta + predictedSecDelta).toFixed(2)),
        resetDetected
      });
      if (this.state.recentEvents.length > MAX_RECENT_EVENTS) {
        this.state.recentEvents.length = MAX_RECENT_EVENTS;
      }
    }

    return { delta, resetDetected, changed: true };
  }

  /**
   * Retorna resumo, quebra por modelo e eventos recentes filtrados por período.
   * @param {'24h'|'7d'|'all'} period
   * @param {number} [nowTs]
   */
  query(period = '24h', nowTs = Date.now()) {
    const cutoff =
      period === '24h'
        ? nowTs - DAY_MS
        : period === '7d'
          ? nowTs - 7 * DAY_MS
          : 0;

    const byModelMap = new Map();

    if (period === 'all') {
      for (const [model, entry] of Object.entries(this.state.totalsByModel)) {
        byModelMap.set(model, {
          model,
          quantization: entry.quantization || 'Desconhecida',
          backendType: entry.backendType || 'llama-server',
          requests: entry.requests,
          promptTokens: entry.promptTokens,
          cachedTokens: entry.cachedTokens,
          predictedTokens: entry.predictedTokens,
          totalTokens: entry.promptTokens + entry.predictedTokens,
          promptSeconds: entry.promptSeconds,
          predictedSeconds: entry.predictedSeconds,
          resets: entry.resets,
          lastSeen: entry.lastSeen || 0
        });
      }
    } else {
      for (const bucket of this.state.hourlyBuckets) {
        if (bucket.bucketTs < cutoff) continue;
        let agg = byModelMap.get(bucket.model);
        if (!agg) {
          const meta = this.state.totalsByModel[bucket.model] || {};
          agg = {
            model: bucket.model,
            quantization: bucket.quantization || meta.quantization || 'Desconhecida',
            backendType: bucket.backendType || meta.backendType || 'llama-server',
            requests: 0,
            promptTokens: 0,
            cachedTokens: 0,
            predictedTokens: 0,
            totalTokens: 0,
            promptSeconds: 0,
            predictedSeconds: 0,
            resets: 0,
            lastSeen: meta.lastSeen || bucket.bucketTs
          };
          byModelMap.set(bucket.model, agg);
        }
        agg.requests += bucket.requests;
        agg.promptTokens += bucket.promptTokens;
        agg.cachedTokens += bucket.cachedTokens;
        agg.predictedTokens += bucket.predictedTokens;
        agg.totalTokens = agg.promptTokens + agg.predictedTokens;
        agg.promptSeconds += bucket.promptSeconds;
        agg.predictedSeconds += bucket.predictedSeconds;
        agg.resets += bucket.resets;
      }
    }

    const byModel = Array.from(byModelMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);

    const summary = byModel.reduce(
      (acc, item) => {
        acc.totalRequests += item.requests;
        acc.totalPromptTokens += item.promptTokens;
        acc.totalCachedTokens += item.cachedTokens;
        acc.totalPredictedTokens += item.predictedTokens;
        acc.totalTokens += item.totalTokens;
        acc.totalPromptSeconds += item.promptSeconds;
        acc.totalPredictedSeconds += item.predictedSeconds;
        return acc;
      },
      {
        totalRequests: 0,
        totalPromptTokens: 0,
        totalCachedTokens: 0,
        totalPredictedTokens: 0,
        totalTokens: 0,
        totalPromptSeconds: 0,
        totalPredictedSeconds: 0
      }
    );

    summary.avgPromptTps =
      summary.totalPromptSeconds > 0
        ? Number((summary.totalPromptTokens / summary.totalPromptSeconds).toFixed(1))
        : 0;
    summary.avgPredictedTps =
      summary.totalPredictedSeconds > 0
        ? Number((summary.totalPredictedTokens / summary.totalPredictedSeconds).toFixed(1))
        : 0;

    const recentActivity = this.state.recentEvents.filter((ev) => ev.ts >= cutoff).slice(0, 40);

    return {
      period,
      summary,
      byModel,
      recentActivity
    };
  }
}
