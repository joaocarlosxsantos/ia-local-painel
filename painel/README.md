# Painel IA Local

Painel web local, leve e sem dependências externas para monitorar e controlar servidores de IA rodando na sua máquina Windows (**Unsloth**, **llama.cpp** e **Ollama**).

## Funcionalidades

- **Métricas ao vivo**: velocidade de entrada e saída (`tok/s`), tokens de entrada/saída/cache, requisições em andamento/fila e barra de uso da janela de contexto.
- **Hardware em tempo real**: uso de GPU, VRAM, temperatura e consumo (via `nvidia-smi`) e memória RAM do sistema.
- **Histórico local persistente**: agregação por período (`24h`, `7d` e `Tudo`) com detecção automática de reinício de contadores — **sem gravar prompts ou respostas**.
- **Auto-detecção de modelos instalados**: descobre automaticamente modelos em cache do HuggingFace/Unsloth (`~/.cache/huggingface/hub`), manifests do Ollama (`~/.ollama/models/manifests`), LM Studio (`~/.lmstudio/models`) e pastas extras configuradas, agrupando shards multi-parte (`.gguf`) e ignorando arquivos `mmproj`.
- **Controle pelo navegador**: ligue e desligue modelos Unsloth, `llama-server` ou Ollama direto pelo painel.
- **Console oculto no Windows**: executa o servidor em segundo plano via `conhost.exe` dedicado, com botão **Ver terminal / Esconder terminal** nos cards controlados e proteção contra fechamento acidental no botão `X`.
- **Início opcional com o Windows**: scripts prontos para instalar ou remover a inicialização automática silenciosa.

## Requisitos

- **Windows 10/11** com **PowerShell** nativo
- **Node.js 20+**
- Pelo menos um runtime instalado (opcional para visualizar histórico): **Unsloth**, **llama.cpp** (`llama-server.exe`) ou **Ollama**
- Driver NVIDIA (`nvidia-smi` no `PATH`) para telemetria de GPU (opcional)

## Como rodar em 1 minuto

```powershell
cd painel
npm start
```

Ou via PowerShell:

```powershell
cd painel
.\iniciar.ps1
```

Acesse **http://127.0.0.1:3789** no navegador.

## Personalização opcional (`config.json`)

O painel funciona sem configuração manual graças à auto-descoberta. Se quiser adicionar pastas extras de `.gguf`, desativar a auto-descoberta ou definir perfis customizados, copie [config.example.json](config.example.json) para `config.json`:

```json
{
  "autoDiscover": true,
  "extraModelDirs": ["D:\\Modelos-GGUF"],
  "profiles": []
}
```

- `autoDiscover`: `true` por padrão; defina `false` para usar apenas `profiles`.
- `extraModelDirs`: pastas adicionais varridas até profundidade 3 por arquivos `.gguf` (também suporta a variável de ambiente `LOCAL_AI_MODEL_DIRS`).
- `profiles`: perfis explícitos têm prioridade sobre os auto-detectados e substituem duplicatas.

## Início automático no Windows (opcional)

Para iniciar o painel silenciosamente ao fazer login no Windows:

```powershell
cd painel
.\instalar-inicio-windows.ps1
```

Para remover:

```powershell
cd painel
.\remover-inicio-windows.ps1
```

## Segurança e Privacidade

- **Escuta local restrita**: o servidor HTTP escuta exclusivamente em `127.0.0.1` (porta padrão `3789`).
- **Anti-DNS Rebinding**: requisições com header `Host` diferente de `127.0.0.1` ou `localhost` recebem `403`.
- **Proteção CSRF estrita**: rotas `POST` (`/api/server/start`, `/api/server/stop`, `/api/server/terminal`) exigem `Origin` idêntico ao host do painel e o cabeçalho `X-Painel-Acao: 1`.
- **Content Security Policy (CSP)**: `default-src 'none'`, sem conexões externas.
- **Zero vazamento de dados**: prompts, respostas e chaves de `--api-key-file` nunca são gravados no histórico nem expostos na API.

## Testes

```powershell
cd painel
npm test
```

## Licença

[MIT](LICENSE)
