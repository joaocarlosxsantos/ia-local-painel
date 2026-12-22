# Painel IA Local

Painel web local, leve e **sem dependências externas** para monitorar e controlar servidores de IA rodando na sua máquina Windows (**Unsloth**, **llama.cpp** e **Ollama**).

Tudo roda apenas em `127.0.0.1` — nada sai da sua máquina. Não grava prompts nem respostas.

---

## Índice

- [Funcionalidades](#funcionalidades)
- [Requisitos](#requisitos)
- [Começando em 1 minuto](#começando-em-1-minuto)
- [Como usar: ligar / desligar um modelo](#como-usar-ligar--desligar-um-modelo)
- [Auto-detecção de modelos instalados](#auto-detecção-de-modelos-instalados)
- [Configuração opcional (config.json)](#configuração-opcional-configjson)
- [Início automático com o Windows](#início-automático-com-o-windows)
- [Segurança e privacidade](#segurança-e-privacidade)
- [API do painel](#api-do-painel)
- [Testes](#testes)
- [Desenvolvimento e contribuição](#desenvolvimento-e-contribuição)
- [Licença](#licença)

---

## Funcionalidades

| Recurso | O que faz |
|---------|-----------|
| **Métricas ao vivo** | Velocidade de entrada/saída (tok/s) com sparkline, tokens de entrada/saída/cache, taxa de acerto do KV cache (%), ocupação de slots (`ativos / total`), requisições em fila/andamento e uso da janela de contexto. |
| **Backends Ollama** | Exibe VRAM alocada (e offload para RAM), tamanho do modelo, contagem de parâmetros e tempo restante até expirar (`/api/ps`). |
| **Hardware em tempo real** | GPU, VRAM com sparkline de tendência, temperatura e consumo via `nvidia-smi`; memória RAM do sistema. |
| **Histórico local persistente** | Agregação por período (`24h`, `7d`, `Tudo`) com detecção automática de reinício de contadores. Sem gravar prompts ou respostas. |
| **Auto-detecção de modelos** | Descobre modelos no cache HuggingFace/Unsloth, manifests do Ollama, LM Studio e pastas extras configuradas. Agrupa shards `.gguf` e ignora `mmproj`. |
| **Controle pelo navegador** | Liga e desliga modelos Unsloth, `llama-server` e Ollama direto pelo painel. |
| **Console oculto (Windows)** | Executa o servidor em segundo plano via `conhost.exe` dedicado, com botão **Ver terminal / Esconder terminal** nos cards controlados. |
| **Início automático no Windows** | Scripts prontos para instalar ou remover a inicialização silenciosa ao logar. |

---

## Requisitos

- **Windows 10/11** com **PowerShell** nativo
- **Node.js 20+** (`node -v` para confirmar)
- Pelo menos um runtime instalado (opcional para visualizar histórico): **Unsloth**, **llama.cpp** (`llama-server.exe`) ou **Ollama**
- Driver NVIDIA (`nvidia-smi` no `PATH`) para telemetria de GPU (opcional)

---

## Começando em 1 minuto

```powershell
npm start
```

Ou via PowerShell (aceita `-Port`, padrão `3789`):

```powershell
.\iniciar.ps1
```

Também é possível definir a porta pela variável de ambiente `PORT`. Acesse **http://127.0.0.1:3789** no navegador.

---

## Como usar: ligar / desligar um modelo

O painel faz **auto-detecção** dos modelos instalados e os lista no seletor de perfil (dropdown) no topo da página.

1. **No seletor de perfil**, escolha o modelo que deseja rodar (ex: `Qwen4-35B-A3B (UD-IQ4_XS) · Unsloth`).
2. Clique em **Ligar <nome do modelo>**. O painel inicia o servidor em console oculto e o card do backend aparece na seção "Atividade ao vivo".
3. Enquanto o modelo estiver rodando, o botão muda para **Desligar <nome do modelo>**. Clique para encerrar e liberar VRAM/RAM.
4. Nos cards de backend controlados, use **Ver terminal / Esconder terminal** para mostrar ou ocultar a janela do console do servidor.

> **Dica:** se nenhum modelo aparecer no seletor, o painel não encontrou runtimes ou modelos instalados. Veja a seção [Auto-detecção de modelos instalados](#auto-detecção-de-modelos-instalados) ou adicione um perfil manual em `config.json`.

---

## Auto-detecção de modelos instalados

Ao iniciar, o painel varre (sem executar CLIs):

- **HuggingFace / Unsloth:** `%USERPROFILE%\.cache\huggingface\hub` (ou `HF_HUB_CACHE` / `HF_HOME`), em pastas `models--*`, agrupando shards `.gguf` e ignorando `mmproj`/`projector`.
- **Ollama:** `%USERPROFILE%\.ollama\models\manifests` (ou `OLLAMA_MODELS`).
- **LM Studio:** `%USERPROFILE%\.lmstudio\models`.
- **Pastas extras:** configuráveis em `config.json` (`extraModelDirs`) ou pela variável de ambiente `LOCAL_AI_MODEL_DIRS`. (Executáveis também são buscados no `PATH` e em `LLAMA_SERVER_PATH`.)

Os perfis descobertos aparecem automaticamente no seletor do painel. Perfis definidos manualmente em `config.json` têm prioridade sobre os auto-detectados.

---

## Configuração opcional (config.json)

O painel funciona sem configuração manual. Se quiser adicionar pastas extras de `.gguf`, desativar a auto-detecção ou definir perfis customizados, copie `config.example.json` para `config.json`:

```json
{
  "autoDiscover": true,
  "extraModelDirs": ["D:\\Modelos-GGUF"],
  "profiles": [
    {
      "id": "meu-qwen",
      "label": "Qwen4 35B · Unsloth",
      "executable": "%USERPROFILE%\\.unsloth\\studio\\unsloth_studio\\Scripts\\unsloth.exe",
      "args": [
        "run",
        "--model",
        "unsloth/Qwen4-35B-A3B-GGUF",
        "--gguf-variant",
        "UD-IQ4_XS",
        "--max-seq-length",
        "32768",
        "-p",
        "8888",
        "--disable-tools"
      ]
    },
    {
      "id": "meu-ollama",
      "kind": "ollama",
      "model": "qwen3.5:0.8b",
      "label": "Qwen3.5 0.8B · Ollama",
      "executable": "%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe",
      "args": ["serve"]
    }
  ]
}
```

- `autoDiscover`: `true` por padrão. Defina `false` para usar apenas `profiles`.
- `extraModelDirs`: pastas adicionais varridas até profundidade 3 por arquivos `.gguf` (suporta `%USERPROFILE%` e a variável `LOCAL_AI_MODEL_DIRS`).
- `profiles`: perfis explícitos têm prioridade sobre os auto-detectados e substituem duplicatas.
  - `kind` pode ser `llama-server` (padrão) ou `ollama`.
  - Para `ollama`, informe `model` (ex: `qwen3.5:0.8b`) e `args: ["serve"]`.

> **Importante:** `config.json` não é versionado. Crie-o localmente e não o suba para o repositório (já está no `.gitignore`).

---

## Início automático com o Windows

Para iniciar o painel silenciosamente ao fazer login:

```powershell
.\instalar-inicio-windows.ps1
```

Para remover:

```powershell
.\remover-inicio-windows.ps1
```

Isso cria um atalho `.vbs` na pasta Startup que abre o painel em `http://127.0.0.1:3789` com uma instância única (segunda instância sai limpa se a porta estiver ocupada).

---

## Segurança e privacidade

- **Escuta local restrita:** o servidor HTTP escuta exclusivamente em `127.0.0.1` (porta padrão `3789`).
- **Anti-DNS Rebinding:** requisições com header `Host` diferente de `127.0.0.1` ou `localhost` recebem `403`.
- **Proteção CSRF estrita:** rotas `POST` (`/api/server/start`, `/api/server/stop`, `/api/server/terminal`) exigem `Origin` idêntico ao host do painel e o cabeçalho `X-Painel-Acao: 1`.
- **Content Security Policy (CSP):** `default-src 'none'`, sem conexões externas.
- **Zero vazamento de dados:** prompts, respostas e chaves de `--api-key-file` nunca são gravados no histórico nem expostos na API.
- **Árvore de processos controlada:** `canToggleTerminal` e o encerramento automático são restritos a processos filhos/descendentes do console oculto (`conhost.exe`) iniciado pelo painel. Processos externos (Ollama alheio, `python.exe` genérico, etc.) nunca são mortos.

---

## API do painel

Todos os endpoints retornam JSON e exigem header `Host` válido (`127.0.0.1` ou `localhost`).

| Endpoint | Método | Descrição |
|----------|--------|-----------|
| `/` | GET | Página HTML do painel |
| `/favicon.svg` | GET | Ícone SVG |
| `/api/status?period=24h\|7d\|all` | GET | Status geral, backends, hardware, histórico e perfis disponíveis |
| `/api/server/start` | POST | Inicia um modelo (exige CSRF; body: `{ profileId: "id-do-perfil" }`) |
| `/api/server/stop` | POST | Encerra o servidor controlado (exige CSRF) |
| `/api/server/terminal` | POST | Mostra/esconde o terminal do backend controlado (exige CSRF; body: `{ id: "instanceKey", action: "toggle\|show\|hide" }`) |

Resposta de `/api/status` inclui:
- `backends[].canToggleTerminal` e `backends[].terminalVisible`: presentes nos backends iniciados pelo painel (visibilidade também em `control`).
- `control.profiles[]`: lista de perfis disponíveis (`{ id, label, sizeBytes? }`) para o seletor da UI (com tamanho em GB quando disponível).

---

## Testes

```powershell
npm test
```

A suíte usa apenas `node:test` (sem dependências externas) e valida parsing de métricas, histórico, segurança (CSRF/DNS rebinding), controle de servidor, árvore de processos e auto-detecção de modelos.

---

## Desenvolvimento e contribuição

- **Zero dependências externas:** `package.json` usa apenas biblioteca padrão do Node 20+ e PowerShell nativo do Windows.
- **Higiene de repositório:** `data/`, `config.json`, logs, `.env*` e caminhos pessoais ficam fora do versionamento (veja `.gitignore`).
- **Fixtures de teste:** usam `C:\Users\dev` (caminhos genéricos, nunca caminhos pessoais reais).

Para contribuir, abra um issue ou pull request no repositório.

---

## Licença

MIT License

---

> O painel é um projeto open source. Se usar em produção ou modificar, mantenha o aviso de licença e não exponha segredos locais em commits públicos.