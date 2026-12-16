# AGENTS.md — Configuração e Manutenção do Painel IA Local

Guia operacional para agentes de IA configurarem, validarem e contribuírem no diretório `painel/`. Qualquer agente deve ser capaz de seguir este guia sozinho, sem intervenção humana.

---

## 1. Setup e Validação Local (em ordem)

### 1.1 Verificar ambiente
Confirme Windows e Node.js `>= 20`:
```powershell
node -v
```
- **Critério de término:** versão do Node confirmada `>= 20.0.0`.

### 1.2 Validar suíte de testes
Execute dentro de `painel/`:
```powershell
npm test
```
- **Critério de término:** saída com `fail 0` (22/22 verdes), usando mocks/fixtures, sem encerrar servidores de IA que já estejam ativos na máquina.

### 1.3 Inspecionar runtimes e modelos locais
Verifique se há modelos instalados nos caminhos padrão:
- `%USERPROFILE%\.cache\huggingface\hub` (HuggingFace/Unsloth `.gguf`)
- `%USERPROFILE%\.ollama\models\manifests` (Ollama)
- `%USERPROFILE%\.lmstudio\models` (LM Studio)
- Pastas informadas pelo usuário (variável `LOCAL_AI_MODEL_DIRS` ou `extraModelDirs` em `config.json`)

- **Critério de término:** se houver modelos em pastas fora dos caminhos padrão, crie `painel/config.json` a partir de `painel/config.example.json` preenchendo `extraModelDirs`.

### 1.4 Iniciar e comprovar o painel
Execute dentro de `painel/`:
```powershell
npm start
# ou
.\iniciar.ps1
```
Depois acesse `GET http://127.0.0.1:3789/api/status`.

- **Critério de término:** resposta HTTP `200`, `control.profiles` listando os modelos instalados, `control.lastError` vazio e `online` refletindo o estado real.

### 1.5 Início automático no Windows (opcional)
Pergunte ao usuário antes de executar:
```powershell
.\instalar-inicio-windows.ps1
```
- **Critério de término:** arquivo `painel-ia-local.vbs` criado na pasta `Startup` apenas após confirmação explícita do usuário.

---

## 2. Invariantes de Arquitetura e Segurança

Preserve sempre estas regras ao alterar qualquer arquivo em `painel/`:

1. **Zero dependências externas:** `painel/package.json` mantém apenas biblioteca padrão do Node 20+ e PowerShell nativo do Windows. Não adicione pacotes npm.
2. **Privacidade estrita:** prompts, respostas e conteúdo de arquivos de chave (`--api-key-file`, `.env`, credenciais) nunca entram em logs, `data/history.json` nem respostas HTTP.
3. **Segurança HTTP:** preserve o bind em `127.0.0.1`, a validação de `Host` em `isAllowedHost` (`src/server.mjs`), a verificação CSRF (`Origin` + `X-Painel-Acao: 1`) nas rotas `POST` e a política CSP em `src/server.mjs`.
4. **Árvore de processos controlada:** restrinja `canToggleTerminal` e o encerramento automático aos processos filhos/descendentes do console oculto (`conhost.exe`) iniciado pelo painel. Nunca mate `python.exe` genérico, Ollama externo ou processos fora da árvore controlada.
5. **Higiene de repositório:** mantenha `data/`, `config.json`, logs, `.env*` e caminhos pessoais fora de arquivos versionados (veja `.gitignore`). Fixtures de teste usam caminhos genéricos como `C:\Users\dev`.

---

## 3. Estrutura do Projeto

```
painel/
├── README.md              # Documentação para usuários
├── AGENTS.md              # Este guia (para agentes/IA)
├── LICENSE                # Licença do projeto
├── .gitignore             # Ignora data/, config.json, *.log, .env*, node_modules/
├── config.example.json    # Exemplo de configuração (não versionar config.json)
├── iniciar.ps1            # Script PowerShell para iniciar o painel
├── instalar-inicio-windows.ps1   # Instala inicialização automática no Windows
├── remover-inicio-windows.ps1    # Remove inicialização automática
├── package.json           # Scripts start/test (Node stdlib apenas)
├── data/                  # Histórico persistente (não versionar)
│   └── history.json
├── public/
│   ├── index.html         # UI do painel (HTML + CSS + JS vanilla)
│   └── favicon.svg        # Ícone da aba
└── src/
    ├── server.mjs         # Servidor HTTP, rotas API, CSRF, CSP, polling
    ├── control.mjs        # Controle de servidor (start/stop/terminal), árvore de processos
    ├── discovery.mjs      # Coleta de backends, hardware, GPU/RAM
    ├── profiles.mjs       # Auto-detecção de modelos (HF/Unsloth, Ollama, pastas extras)
    ├── metrics.mjs        # Parsing de /metrics Prometheus e linha de comando
    ├── history.mjs        # Armazenamento local de histórico com detecção de reinício
    └── test/
        └── painel.test.mjs # 22 testes com node:test
```

---

## 4. Como cada módulo funciona

### `src/server.mjs`
Cria o servidor HTTP em `127.0.0.1:3789`. Rotas:
- `GET /` — página HTML
- `GET /favicon.svg` — ícone SVG
- `GET /api/status` — status geral, backends, hardware, histórico, perfis
- `POST /api/server/start` — inicia um perfil (exige CSRF)
- `POST /api/server/stop` — encerra o servidor controlado (exige CSRF)
- `POST /api/server/terminal` — mostra/esconde terminal do backend controlado (exige CSRF)

### `src/control.mjs`
`createServerController(options)` expõe `startServer`, `stopServer`, `toggleConsole`, `getConsoleState`, `getControlState`.
- `selectProcessesToKill`: escolhe apenas `unsloth.exe` e `llama-server.exe` sob `.unsloth`, ignorando `currentPid`/`parentPid`.
- `findControlledTreeInfo`: identifica a árvore `conhost → unsloth/llama-server/ollama` e todos os descendentes.
- `stopServer`: nunca mata `python.exe`; verifica porta customizada do processo em vez de `8888` fixa.

### `src/discovery.mjs`
`collectBackendsAndHardware(deps)` coleta:
- Backends `llama-server` descobertos dinamicamente (processos + `/health`, `/metrics`, `/slots`).
- Backends Ollama via `http://127.0.0.1:11434/api/ps`.
- GPU via `nvidia-smi`; RAM via `os.totalmem()`/`os.freemem()`.

### `src/profiles.mjs`
`loadProfiles(configPath, options)` mescla perfis explícitos de `config.json` com auto-detecção:
- `discoverHuggingFaceProfiles`: cache HF/Unsloth, agrupa shards `.gguf`, ignora `mmproj`.
- `discoverOllamaProfiles`: manifests do Ollama.
- `discoverExtraDirProfiles`: pastas extras (config.json, env `LOCAL_AI_MODEL_DIRS`, LM Studio).
- `mergeProfiles`: deduplica por `id`, modelo Ollama, chave HF e caminho do arquivo.

### `src/history.mjs`
`HistoryStore` armazena amostras locais com detecção automática de reinício de contadores (quando os tokens do servidor zeram). Query por período (`24h`, `7d`, `all`).

### `src/metrics.mjs`
`parsePrometheusMetrics`, `parseLlamaCmdLine`, `parseQuantizationFromPath`.

---

## 5. Como adicionar um novo recurso (checklist para agentes)

- [ ] Não adicionar dependências npm (usar apenas Node stdlib).
- [ ] Manter bind em `127.0.0.1` e validação de `Host`.
- [ ] Manter proteção CSRF (`Origin` + `X-Painel-Acao: 1`) em rotas `POST`.
- [ ] Não gravar prompts/respostas/chaves em histórico nem API.
- [ ] Restringir `canToggleTerminal` e `stopServer` à árvore de processos controlada.
- [ ] Adicionar teste em `painel/test/painel.test.mjs` usando mocks (não encerre servidores reais).
- [ ] Atualizar `README.md` se mudar comportamento visível ao usuário.
- [ ] Manter `data/`, `config.json`, `.env*` fora do versionamento.

---

## 6. Solução de problemas comum

| Sintoma | Provável causa | Ação |
|---------|---------------|------|
| Nenhum modelo no seletor | Sem runtimes ou modelos instalados nos caminhos padrão | Verifique `%USERPROFILE%\.cache\huggingface\hub`, `.ollama`, `.lmstudio` ou configure `extraModelDirs` em `config.json` |
| `canToggleTerminal` ausente no card | Backend não foi iniciado pelo painel (processo externo) | Só backends na árvore controlada (`conhost → servidor`) mostram o botão |
| `stopServer` não libera porta | Porta customizada não verificada | Confirme que `stopServer` usa `extractPortFromCommandLine` e `lastStartedPort` |
| Erro CSRF `403` | `Origin` ou `X-Painel-Acao` ausente/errado | Envie `Origin: http://127.0.0.1:3789` e `X-Painel-Acao: 1` |
| Segunda instância não sobe | Porta `3789` já ocupada | Primeira instância sai limpa com `process.exit(0)` em `EADDRINUSE` |

---

## 7. Licença

MIT License. Veja `LICENSE`.