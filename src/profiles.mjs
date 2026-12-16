import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseQuantizationFromPath } from './metrics.mjs';

const SHARD_RE = /-(\d+)-of-(\d+)\.gguf$/i;
const IGNORED_GGUF_RE = /(?:^mmproj|projector)/i;

function expandUserProfileVar(value, userHome) {
  if (typeof value !== 'string') return '';
  return value.replace(/%USERPROFILE%/gi, userHome);
}

function slugifyId(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function cleanRepoName(repo) {
  return String(repo || '').replace(/-gguf$/i, '');
}

function stripGgufOrShard(fileName) {
  if (SHARD_RE.test(fileName)) {
    return fileName.replace(SHARD_RE, '');
  }
  return fileName.replace(/\.gguf$/i, '');
}

async function safeFileSize(filePath, fsImpl = fs) {
  if (!filePath) return 0;
  try {
    const st = await fsImpl.stat(filePath);
    return st.isFile() && Number.isFinite(st.size) && st.size > 0 ? st.size : 0;
  } catch {
    return 0;
  }
}

async function isFile(filePath, fsImpl = fs) {
  if (!filePath) return false;
  try {
    const st = await fsImpl.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath, fsImpl = fs) {
  if (!dirPath) return false;
  try {
    const st = await fsImpl.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function isEntryFile(ent, fullPath, fsImpl = fs) {
  if (ent.isFile()) return true;
  if (ent.isSymbolicLink()) return isFile(fullPath, fsImpl);
  return false;
}

async function isEntryDir(ent, fullPath, fsImpl = fs) {
  if (ent.isDirectory()) return true;
  if (ent.isSymbolicLink()) return isDirectory(fullPath, fsImpl);
  return false;
}

async function safeReadDir(dirPath, fsImpl = fs) {
  try {
    return await fsImpl.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function getEnvValue(env, ...keys) {
  for (const key of keys) {
    if (env[key]) return env[key];
    const found = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
    if (found && env[found]) return env[found];
  }
  return '';
}

async function findExecutable(candidates, pathExeNames, env, fsImpl = fs) {
  for (const candidate of candidates) {
    if (candidate && (await isFile(candidate, fsImpl))) {
      return candidate;
    }
  }

  const rawPath = getEnvValue(env, 'PATH', 'Path');
  if (!rawPath || !pathExeNames.length) return null;

  const pathDirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const dir of pathDirs) {
    for (const exeName of pathExeNames) {
      const full = path.join(dir, exeName);
      if (await isFile(full, fsImpl)) {
        return full;
      }
    }
  }

  return null;
}

/**
 * Resolve executáveis instalados (unsloth, llama-server, ollama) sem spawnar CLI.
 */
export async function resolveInstalledRuntimes(options = {}) {
  const userHome = options.userHome || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const deps = options.deps || {};
  const isWin = process.platform === 'win32' || /^[a-z]:\\/i.test(userHome);
  const pathApi = isWin ? path.win32 : path;

  const unslothExe =
    deps.unslothExe !== undefined
      ? deps.unslothExe
      : await findExecutable(
          [
            pathApi.join(userHome, '.unsloth', 'studio', 'unsloth_studio', 'Scripts', 'unsloth.exe'),
            pathApi.join(userHome, '.unsloth', 'studio', 'bin', 'unsloth.exe')
          ],
          isWin ? ['unsloth.exe', 'unsloth'] : ['unsloth'],
          env,
          fsImpl
        );

  const llamaServerExe =
    deps.llamaServerExe !== undefined
      ? deps.llamaServerExe
      : await findExecutable(
          [
            getEnvValue(env, 'LLAMA_SERVER_PATH'),
            pathApi.join(userHome, '.unsloth', 'llama.cpp', 'llama-server.exe'),
            pathApi.join(userHome, '.unsloth', 'llama.cpp', 'build', 'bin', 'Release', 'llama-server.exe')
          ],
          isWin ? ['llama-server.exe', 'llama-server'] : ['llama-server'],
          env,
          fsImpl
        );

  const localAppData = getEnvValue(env, 'LOCALAPPDATA') || pathApi.join(userHome, 'AppData', 'Local');
  const ollamaExe =
    deps.ollamaExe !== undefined
      ? deps.ollamaExe
      : await findExecutable(
          [pathApi.join(localAppData, 'Programs', 'Ollama', 'ollama.exe')],
          isWin ? ['ollama.exe', 'ollama'] : ['ollama'],
          env,
          fsImpl
        );

  return { unslothExe, llamaServerExe, ollamaExe };
}

/**
 * Agrupa arquivos .gguf (inclusive shards -00001-of-00002.gguf) por variante/base.
 * @param {Array<{ filePath: string, fileName: string, subdirVariant?: string }>} entries
 */
export function groupGgufFiles(entries) {
  const groups = new Map();

  for (const entry of entries) {
    if (!entry?.fileName || !/\.gguf$/i.test(entry.fileName)) continue;
    if (IGNORED_GGUF_RE.test(entry.fileName)) continue;

    const variant =
      entry.subdirVariant && entry.subdirVariant.trim()
        ? entry.subdirVariant.trim()
        : parseQuantizationFromPath(entry.fileName);

    const baseKey = entry.subdirVariant
      ? `sub:${entry.subdirVariant}`
      : `file:${stripGgufOrShard(entry.fileName).toLowerCase()}:${variant}`;

    const shardMatch = entry.fileName.match(SHARD_RE);
    const shardIndex = shardMatch ? Number.parseInt(shardMatch[1], 10) : 0;
    const entrySize = Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : 0;

    const existing = groups.get(baseKey);
    const totalSizeBytes = (existing?.sizeBytes || 0) + entrySize;
    if (
      !existing ||
      shardIndex < existing.shardIndex ||
      (shardIndex === existing.shardIndex && entry.fileName.localeCompare(existing.fileName) < 0)
    ) {
      groups.set(baseKey, {
        filePath: entry.filePath,
        fileName: entry.fileName,
        variant,
        shardIndex,
        sizeBytes: totalSizeBytes
      });
    } else {
      existing.sizeBytes = totalSizeBytes;
    }
  }

  return Array.from(groups.values());
}

async function resolveHfSnapshotDir(modelDir, fsImpl = fs) {
  const snapshotsDir = path.join(modelDir, 'snapshots');
  if (!(await isDirectory(snapshotsDir, fsImpl))) return null;

  const refMainPath = path.join(modelDir, 'refs', 'main');
  try {
    const hash = (await fsImpl.readFile(refMainPath, 'utf8')).trim();
    if (hash) {
      const target = path.join(snapshotsDir, hash);
      if (await isDirectory(target, fsImpl)) return target;
    }
  } catch {
    // Sem refs/main válido: usa snapshot mais recente por mtime
  }

  const entries = await safeReadDir(snapshotsDir, fsImpl);
  let latestDir = null;
  let latestMtime = -1;

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const full = path.join(snapshotsDir, ent.name);
    try {
      const st = await fsImpl.stat(full);
      if (st.mtimeMs > latestMtime) {
        latestMtime = st.mtimeMs;
        latestDir = full;
      }
    } catch {
      // Ignora snapshot inacessível
    }
  }

  return latestDir;
}

/**
 * Varre o cache HuggingFace / Unsloth por modelos .gguf.
 */
export async function discoverHuggingFaceProfiles(options = {}) {
  const userHome = options.userHome || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const runtimes = options.runtimes || (await resolveInstalledRuntimes(options));

  if (!runtimes.unslothExe && !runtimes.llamaServerExe) {
    return [];
  }

  const hfHubCache =
    options.hfCacheDir ||
    getEnvValue(env, 'HF_HUB_CACHE') ||
    (getEnvValue(env, 'HF_HOME') ? path.join(getEnvValue(env, 'HF_HOME'), 'hub') : '') ||
    path.join(userHome, '.cache', 'huggingface', 'hub');

  if (!(await isDirectory(hfHubCache, fsImpl))) return [];

  const entries = await safeReadDir(hfHubCache, fsImpl);
  const profiles = [];

  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.startsWith('models--')) continue;
    const parts = ent.name.slice('models--'.length).split('--');
    if (parts.length < 2) continue;
    const org = parts[0];
    const repo = parts.slice(1).join('--');
    if (!org || !repo) continue;

    const modelDir = path.join(hfHubCache, ent.name);
    const snapshotDir = await resolveHfSnapshotDir(modelDir, fsImpl);
    if (!snapshotDir) continue;

    const snapEntries = await safeReadDir(snapshotDir, fsImpl);
    const ggufEntries = [];

    for (const sEnt of snapEntries) {
      const fullPath = path.join(snapshotDir, sEnt.name);
      if ((await isEntryFile(sEnt, fullPath, fsImpl)) && /\.gguf$/i.test(sEnt.name)) {
        const sizeBytes = await safeFileSize(fullPath, fsImpl);
        ggufEntries.push({ filePath: fullPath, fileName: sEnt.name, sizeBytes });
      } else if (await isEntryDir(sEnt, fullPath, fsImpl)) {
        const subEntries = await safeReadDir(fullPath, fsImpl);
        for (const sub of subEntries) {
          const subPath = path.join(fullPath, sub.name);
          if ((await isEntryFile(sub, subPath, fsImpl)) && /\.gguf$/i.test(sub.name)) {
            const sizeBytes = await safeFileSize(subPath, fsImpl);
            ggufEntries.push({
              filePath: subPath,
              fileName: sub.name,
              subdirVariant: sEnt.name,
              sizeBytes
            });
          }
        }
      }
    }

    const grouped = groupGgufFiles(ggufEntries);
    const repoClean = cleanRepoName(repo);
    const hfModel = `${org}/${repo}`;

    for (const item of grouped) {
      const hasKnownVariant = item.variant && item.variant !== 'Desconhecida';
      const variantSuffix = hasKnownVariant ? ` (${item.variant})` : '';

      if (runtimes.unslothExe) {
        profiles.push({
          id: `auto-unsloth-${slugifyId(hfModel)}-${slugifyId(item.variant)}`,
          kind: 'llama-server',
          label: `${repoClean}${variantSuffix} · Unsloth`,
          ...(item.sizeBytes > 0 ? { sizeBytes: item.sizeBytes } : {}),
          executable: runtimes.unslothExe,
          args: [
            'run',
            '--model',
            hfModel,
            ...(hasKnownVariant ? ['--gguf-variant', item.variant] : []),
            '--max-seq-length',
            '32768',
            '-p',
            '8888',
            '--disable-tools'
          ],
          _dedupeKey: `hf:${hfModel.toLowerCase()}+${(item.variant || '').toLowerCase()}`
        });
      } else if (runtimes.llamaServerExe) {
        profiles.push({
          id: `auto-llamacpp-${slugifyId(hfModel)}-${slugifyId(item.variant)}`,
          kind: 'llama-server',
          label: `${repoClean}${variantSuffix} · llama.cpp`,
          ...(item.sizeBytes > 0 ? { sizeBytes: item.sizeBytes } : {}),
          executable: runtimes.llamaServerExe,
          args: ['-m', item.filePath, '-c', '32768', '--port', '8888', '--metrics'],
          _dedupeKey: `hf:${hfModel.toLowerCase()}+${(item.variant || '').toLowerCase()}`
        });
      }
    }
  }

  return profiles;
}

function parseOllamaManifestRef(relPosixPath) {
  const parts = relPosixPath.split('/').filter(Boolean);
  if (parts.length < 3) return null;

  const [host, ...rest] = parts;
  if (host === 'registry.ollama.ai') {
    if (rest.length === 3 && rest[0] === 'library') {
      const [, model, tag] = rest;
      return tag === 'latest' ? model : `${model}:${tag}`;
    }
    if (rest.length === 3) {
      const [ns, model, tag] = rest;
      return tag === 'latest' ? `${ns}/${model}` : `${ns}/${model}:${tag}`;
    }
  }

  if (parts.length >= 4) {
    const tag = parts[parts.length - 1];
    const model = parts[parts.length - 2];
    const ns = parts.slice(1, -2).join('/');
    return `${host}/${ns}/${model}:${tag}`;
  }

  return null;
}

async function readOllamaManifestSize(filePath, fsImpl = fs) {
  try {
    const raw = await fsImpl.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    let total = Number(parsed?.config?.size) || 0;
    if (Array.isArray(parsed?.layers)) {
      for (const layer of parsed.layers) {
        total += Number(layer?.size) || 0;
      }
    }
    return Number.isFinite(total) && total > 0 ? total : 0;
  } catch {
    return 0;
  }
}

async function collectManifestFiles(rootDir, currentDir, fsImpl, out) {
  const entries = await safeReadDir(currentDir, fsImpl);
  for (const ent of entries) {
    const full = path.join(currentDir, ent.name);
    if (await isEntryDir(ent, full, fsImpl)) {
      await collectManifestFiles(rootDir, full, fsImpl, out);
    } else if (await isEntryFile(ent, full, fsImpl)) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      out.push({ rel, fullPath: full });
    }
  }
}

/**
 * Varre manifests do Ollama e gera perfis `kind: 'ollama'`.
 */
export async function discoverOllamaProfiles(options = {}) {
  const userHome = options.userHome || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const runtimes = options.runtimes || (await resolveInstalledRuntimes(options));

  if (!runtimes.ollamaExe) return [];

  const ollamaModelsEnv = getEnvValue(env, 'OLLAMA_MODELS');
  const manifestsDir =
    options.ollamaManifestsDir ||
    (ollamaModelsEnv ? path.join(ollamaModelsEnv, 'manifests') : '') ||
    path.join(userHome, '.ollama', 'models', 'manifests');

  if (!(await isDirectory(manifestsDir, fsImpl))) return [];

  const relFiles = [];
  await collectManifestFiles(manifestsDir, manifestsDir, fsImpl, relFiles);
  relFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const profiles = [];
  for (const entry of relFiles) {
    const modelRef = parseOllamaManifestRef(entry.rel);
    if (!modelRef) continue;
    const sizeBytes = await readOllamaManifestSize(entry.fullPath, fsImpl);
    profiles.push({
      id: `auto-ollama-${slugifyId(modelRef)}`,
      kind: 'ollama',
      model: modelRef,
      label: `${modelRef} · Ollama`,
      ...(sizeBytes > 0 ? { sizeBytes } : {}),
      executable: runtimes.ollamaExe,
      args: ['serve'],
      _dedupeKey: `ollama:${modelRef.toLowerCase()}`
    });
  }

  return profiles;
}

async function scanGgufDir(dirPath, depth, maxDepth, fsImpl, out) {
  if (depth > maxDepth) return;
  const entries = await safeReadDir(dirPath, fsImpl);
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if ((await isEntryFile(ent, full, fsImpl)) && /\.gguf$/i.test(ent.name)) {
      const sizeBytes = await safeFileSize(full, fsImpl);
      out.push({ filePath: full, fileName: ent.name, sizeBytes });
    } else if ((await isEntryDir(ent, full, fsImpl)) && depth < maxDepth) {
      await scanGgufDir(full, depth + 1, maxDepth, fsImpl, out);
    }
  }
}

/**
 * Varre pastas extras configuradas (config.json, LOCAL_AI_MODEL_DIRS, ~/.lmstudio/models) por .gguf.
 */
export async function discoverExtraDirProfiles(options = {}) {
  const userHome = options.userHome || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const runtimes = options.runtimes || (await resolveInstalledRuntimes(options));

  if (!runtimes.llamaServerExe && !runtimes.unslothExe) return [];

  const envDirsRaw = getEnvValue(env, 'LOCAL_AI_MODEL_DIRS');
  const envDirs = envDirsRaw
    ? envDirsRaw
        .split(path.delimiter)
        .map((d) => d.trim())
        .filter(Boolean)
    : [];

  const configuredDirs = Array.isArray(options.extraModelDirs)
    ? options.extraModelDirs.map((d) => expandUserProfileVar(String(d || '').trim(), userHome)).filter(Boolean)
    : [];

  const lmStudioDir = path.join(userHome, '.lmstudio', 'models');
  const allDirs = Array.from(new Set([...configuredDirs, ...envDirs, lmStudioDir]));

  const profiles = [];
  for (const dir of allDirs) {
    if (!(await isDirectory(dir, fsImpl))) continue;
    const found = [];
    await scanGgufDir(dir, 0, 3, fsImpl, found);
    const grouped = groupGgufFiles(found);

    for (const item of grouped) {
      const hasKnownVariant = item.variant && item.variant !== 'Desconhecida';
      let baseName = cleanRepoName(stripGgufOrShard(item.fileName));
      if (hasKnownVariant) {
        const escapedVar = item.variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        baseName = baseName.replace(new RegExp(`[._-]${escapedVar}$`, 'i'), '');
      }
      const variantSuffix = hasKnownVariant ? ` (${item.variant})` : '';

      if (runtimes.llamaServerExe) {
        profiles.push({
          id: `auto-gguf-${slugifyId(baseName)}-${slugifyId(item.variant)}`,
          kind: 'llama-server',
          label: `${baseName}${variantSuffix} · llama.cpp`,
          ...(item.sizeBytes > 0 ? { sizeBytes: item.sizeBytes } : {}),
          executable: runtimes.llamaServerExe,
          args: ['-m', item.filePath, '-c', '32768', '--port', '8888', '--metrics']
        });
      } else if (runtimes.unslothExe) {
        profiles.push({
          id: `auto-gguf-${slugifyId(baseName)}-${slugifyId(item.variant)}`,
          kind: 'llama-server',
          label: `${baseName}${variantSuffix} · Unsloth`,
          ...(item.sizeBytes > 0 ? { sizeBytes: item.sizeBytes } : {}),
          executable: runtimes.unslothExe,
          args: ['run', '--model', item.filePath, '--max-seq-length', '32768', '-p', '8888', '--disable-tools']
        });
      }
    }
  }

  return profiles;
}

function inferDedupeKeys(profile) {
  const keys = [`id:${String(profile.id || '').toLowerCase()}`];
  if (profile._dedupeKey) {
    keys.push(profile._dedupeKey);
  }

  if (profile.kind === 'ollama' && profile.model) {
    keys.push(`ollama:${String(profile.model).toLowerCase()}`);
  }

  const args = Array.isArray(profile.args) ? profile.args : [];
  let hfModel = null;
  let variant = '';
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--model' || args[i] === '-m') && args[i + 1]) {
      hfModel = args[i + 1];
      i++;
    } else if (args[i] === '--gguf-variant' && args[i + 1]) {
      variant = args[i + 1];
      i++;
    }
  }
  if (hfModel && hfModel.includes('/')) {
    keys.push(`hf:${hfModel.toLowerCase()}+${variant.toLowerCase()}`);
  }

  return keys;
}

function stripInternalFields(profile) {
  const { _dedupeKey, ...clean } = profile;
  return clean;
}

/**
 * Mescla perfis explícitos (com prioridade) e perfis auto-detectados, deduplicando.
 */
export function mergeProfiles(explicitProfiles, discoveredProfiles) {
  const result = [];
  const seenKeys = new Set();

  for (const profile of [...explicitProfiles, ...discoveredProfiles]) {
    const keys = inferDedupeKeys(profile);
    if (keys.some((k) => seenKeys.has(k))) continue;
    for (const k of keys) seenKeys.add(k);
    result.push(stripInternalFields(profile));
  }

  return result;
}

function parseExplicitProfiles(parsed, userHome) {
  if (!parsed || !Array.isArray(parsed.profiles)) return [];
  return parsed.profiles
    .filter(
      (p) =>
        p &&
        typeof p.id === 'string' &&
        p.id.trim() !== '' &&
        typeof p.label === 'string' &&
        (p.kind === 'ollama'
          ? typeof p.model === 'string' && p.model.trim() !== ''
          : typeof p.executable === 'string' &&
            Array.isArray(p.args) &&
            p.args.every((a) => typeof a === 'string'))
    )
    .map((p) => ({
      id: p.id.trim(),
      kind: p.kind === 'ollama' ? 'ollama' : 'llama-server',
      ...(p.model ? { model: p.model.trim() } : {}),
      ...(Number.isFinite(p.sizeBytes) && p.sizeBytes > 0 ? { sizeBytes: p.sizeBytes } : {}),
      label: p.label.trim() || p.id.trim(),
      executable: expandUserProfileVar((p.executable || 'ollama').trim(), userHome),
      args: Array.isArray(p.args)
        ? p.args.map((a) => expandUserProfileVar(a, userHome))
        : ['serve']
    }));
}

/**
 * Carrega perfis de um config.json opcional e mescla com modelos instalados auto-detectados.
 * @param {string} [configPath]
 * @param {string | object} [userHomeOrOptions]
 */
export async function loadProfiles(configPath, userHomeOrOptions = os.homedir()) {
  const options =
    typeof userHomeOrOptions === 'string'
      ? { userHome: userHomeOrOptions }
      : { ...(userHomeOrOptions || {}) };

  const userHome = options.userHome || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;

  let parsedConfig = null;
  if (configPath) {
    try {
      const raw = await fsImpl.readFile(configPath, 'utf8');
      parsedConfig = JSON.parse(raw);
    } catch {
      parsedConfig = null;
    }
  }

  const explicitProfiles = parseExplicitProfiles(parsedConfig, userHome);
  if (parsedConfig && parsedConfig.autoDiscover === false) {
    return explicitProfiles;
  }

  const runtimes = await resolveInstalledRuntimes({ ...options, userHome, env, fs: fsImpl });
  const extraModelDirs = Array.isArray(parsedConfig?.extraModelDirs) ? parsedConfig.extraModelDirs : [];

  const [hfProfiles, ollamaProfiles, extraProfiles] = await Promise.all([
    discoverHuggingFaceProfiles({ ...options, userHome, env, fs: fsImpl, runtimes }),
    discoverOllamaProfiles({ ...options, userHome, env, fs: fsImpl, runtimes }),
    discoverExtraDirProfiles({ ...options, userHome, env, fs: fsImpl, runtimes, extraModelDirs })
  ]);

  return mergeProfiles(explicitProfiles, [...hfProfiles, ...ollamaProfiles, ...extraProfiles]);
}
