/**
 * Faz o parse do formato Prometheus text exposition retornado por /metrics do llama-server.
 * Ignora comentários (#) e extrai o valor numérico de cada métrica.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parsePrometheusMetrics(text) {
  const result = {};
  if (!text || typeof text !== 'string') return result;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Suporta métricas com ou sem labels: nome{label="val"} 123.45
    const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|NaN|Inf|-Inf)$/);
    if (!match) continue;

    const [, name, rawValue] = match;
    const value = Number(rawValue);
    if (Number.isFinite(value)) {
      result[name] = value;
    }
  }
  return result;
}

/**
 * Extrai a quantização provável a partir do caminho do arquivo .gguf.
 * @param {string} modelPath
 * @returns {string}
 */
export function parseQuantizationFromPath(modelPath) {
  if (!modelPath || typeof modelPath !== 'string') return 'Desconhecida';

  // Padrões comuns: UD-IQ4_XS, IQ4_XS, Q4_K_M, Q5_K_S, Q8_0, BF16, FP16, MXFP4_MOE
  const match = modelPath.match(/(?:^|[\\/._-])((?:UD-)?(?:IQ\d+_[A-Z0-9]+|Q\d+_[A-Z0-9_]+|BF16|FP16|FP32|F16|F32|MXFP\d+(?:_[A-Z0-9]+)?))/i);
  if (match) {
    return match[1].toUpperCase();
  }
  return 'Desconhecida';
}

/**
 * Faz tokenização simples de linha de comando Windows respeitando aspas duplas.
 * @param {string} cmdLine
 * @returns {string[]}
 */
export function splitCommandLine(cmdLine) {
  if (!cmdLine || typeof cmdLine !== 'string') return [];
  const args = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (/\s/.test(ch) && !inQuotes) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) args.push(current);
  return args;
}

/**
 * Extrai parâmetros relevantes da linha de comando do llama-server.exe.
 * Nunca expõe o conteúdo do arquivo de chave.
 * @param {string} cmdLine
 * @param {number} [pid]
 */
export function parseLlamaCmdLine(cmdLine, pid = 0) {
  const args = splitCommandLine(cmdLine);
  let port = null;
  let alias = null;
  let ctxSize = null;
  let apiKeyFile = null;
  let modelPath = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if ((arg === '--port' || arg === '-p') && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
      i++;
    } else if ((arg === '--alias' || arg === '-a') && next) {
      alias = next;
      i++;
    } else if ((arg === '-c' || arg === '--ctx-size') && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed > 0) ctxSize = parsed;
      i++;
    } else if (arg === '--api-key-file' && next) {
      apiKeyFile = next;
      i++;
    } else if ((arg === '-m' || arg === '--model') && next) {
      modelPath = next;
      i++;
    }
  }

  const fileName = modelPath ? modelPath.split(/[\\/]/).pop() : null;
  const model = alias || (fileName ? fileName.replace(/\.gguf$/i, '') : 'llama-server');
  const quantization = parseQuantizationFromPath(modelPath || model);

  return {
    pid,
    port,
    model,
    quantization,
    ctxSize,
    apiKeyFile,
    hasModelPath: Boolean(modelPath)
  };
}
