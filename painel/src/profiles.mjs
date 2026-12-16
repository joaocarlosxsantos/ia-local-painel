import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function getDefaultProfiles(userHome = os.homedir()) {
  return [
    {
      id: 'unsloth-qwen4-35b',
      label: 'Qwen4 35B A3B (UD-IQ4_XS)',
      executable: path.win32.join(
        userHome,
        '.unsloth',
        'studio',
        'unsloth_studio',
        'Scripts',
        'unsloth.exe'
      ),
      args: [
        'run',
        '--model',
        'unsloth/Qwen4-35B-A3B-GGUF',
        '--gguf-variant',
        'UD-IQ4_XS',
        '--max-seq-length',
        '32768',
        '-p',
        '8888',
        '--disable-tools'
      ]
    }
  ];
}

function expandUserProfileVar(value, userHome) {
  if (typeof value !== 'string') return '';
  return value.replace(/%USERPROFILE%/gi, userHome);
}

/**
 * Carrega perfis de um arquivo JSON local (se existir) ou usa o padrão embutido.
 * @param {string} [configPath]
 * @param {string} [userHome]
 */
export async function loadProfiles(configPath, userHome = os.homedir()) {
  if (!configPath) {
    return getDefaultProfiles(userHome);
  }

  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.profiles) || parsed.profiles.length === 0) {
      return getDefaultProfiles(userHome);
    }

    const valid = parsed.profiles
      .filter(
        (p) =>
          p &&
          typeof p.id === 'string' &&
          p.id.trim() !== '' &&
          typeof p.label === 'string' &&
          typeof p.executable === 'string' &&
          Array.isArray(p.args) &&
          p.args.every((a) => typeof a === 'string')
      )
      .map((p) => ({
        id: p.id.trim(),
        label: p.label.trim() || p.id.trim(),
        executable: expandUserProfileVar(p.executable.trim(), userHome),
        args: p.args.map((a) => expandUserProfileVar(a, userHome))
      }));

    return valid.length > 0 ? valid : getDefaultProfiles(userHome);
  } catch {
    return getDefaultProfiles(userHome);
  }
}

/**
 * Monta string de comando segura a partir de executable + args, sem aspas aninhadas.
 * @param {{ executable: string, args: string[] }} profile
 * @returns {string}
 */
export function formatCommandForTerminal(profile) {
  const quoteIfNeeded = (token) => {
    if (/[\s"&|<>^;()]/.test(token)) {
      return `'${token.replace(/'/g, "''")}'`;
    }
    return token;
  };

  const exe = quoteIfNeeded(profile.executable);
  const needsCallOp = exe.startsWith("'");
  const parts = [needsCallOp ? `& ${exe}` : exe, ...profile.args.map(quoteIfNeeded)];
  return parts.join(' ');
}
