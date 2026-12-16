# AGENTS.md — Configuração e Manutenção do Painel IA Local

Guia operacional para agentes de IA configurarem, validarem e contribuírem no diretório `painel/`.

## 1. Setup e Validação Local (em ordem)

1. **Verificar ambiente**: confirme Windows e Node.js `>= 20` (`node -v`).
   - *Critério de término*: versão do Node confirmada `>= 20.0.0`.
2. **Validar suíte de testes**: execute `npm test` dentro de `painel/`.
   - *Critério de término*: saída com `fail 0` usando mocks/fixtures, sem encerrar servidores de IA que já estejam ativos na máquina.
3. **Inspecionar runtimes e modelos locais**: verifique se há modelos em `%USERPROFILE%\.cache\huggingface\hub`, `%USERPROFILE%\.ollama\models\manifests`, `%USERPROFILE%\.lmstudio\models` ou pastas informadas pelo usuário.
   - *Critério de término*: se houver modelos em pastas fora dos caminhos padrão, crie `painel/config.json` a partir de `painel/config.example.json` preenchendo `extraModelDirs`.
4. **Iniciar e comprovar o painel**: execute `npm start` (ou `.\iniciar.ps1`) em `painel/` e consulte `GET http://127.0.0.1:3789/api/status`.
   - *Critério de término*: resposta HTTP `200`, `control.profiles` listando os modelos instalados e ausência de erros em `control.lastError`.
5. **Início automático no Windows (opcional)**: pergunte ao usuário antes de executar `.\instalar-inicio-windows.ps1`.
   - *Critério de término*: arquivo `painel-ia-local.vbs` criado na pasta `Startup` apenas após confirmação explícita.

## 2. Invariantes de Arquitetura e Segurança

- **Zero dependências externas**: mantenha `painel/package.json` apenas com biblioteca padrão do Node 20+ e PowerShell nativo do Windows.
- **Privacidade estrita**: mantenha prompts, respostas e conteúdo de arquivos de chave (`--api-key-file`, `.env`, credenciais) fora de logs, `data/history.json` e respostas HTTP.
- **Segurança HTTP**: preserve o bind em `127.0.0.1`, a validação de `Host` em `isAllowedHost`, a verificação CSRF (`Origin` + `X-Painel-Acao: 1`) nas rotas `POST` e a política CSP em `src/server.mjs`.
- **Árvore de processos controlada**: restrinja `canToggleTerminal` e o encerramento automático aos processos filhos/descendentes do console oculto (`conhost.exe`) iniciado pelo painel.
- **Higiene de repositório**: mantenha `data/`, `config.json`, logs e caminhos pessoais fora de arquivos versionados; use `C:\Users\dev` em fixtures de teste.
