# agend.a

**Central de agentes e automações** — monitora agentes de IA, fluxos (Power Automate) e scripts: quem está saudável, quem falhou, quem travou, quem não rodou no prazo e quanto cada um custa.

Aplicação web em português, com tema claro/escuro, funções Node.js serverless (Vercel) e PostgreSQL (Neon). O frontend é JavaScript puro, sem build.

> A versão anterior era um planner de atividades (Meu dia, Kanban, Calendário, Boards, Workflows…). Esse conteúdo foi removido; o histórico está no Git (tag/commit `671c370`).

## Telas

| Tela | Quem acessa | O que faz |
|---|---|---|
| **Agentes** | Administradores | Visão geral da frota com semáforo, custo e tokens de 7 dias; detalhe, histórico, cadastro e chaves de cada agente |
| **Pesagens pendentes** | Administradores | Console da primeira automação: upload do XLSX, resultado por centro, destinatários e histórico |
| **Acessos** | Administradores | Criar usuários, promover/rebaixar, desativar e redefinir senha |
| **Minha conta** | Todos | Trocar a própria senha |

## Agentes

Um **agente** é qualquer coisa que roda e precisa ser acompanhada: um agente de IA, um fluxo do Power Automate ou um script. Cada um tem uma **chave de API própria** (`agk_…`, mostrada uma única vez e guardada só como hash), então uma chave vazada afeta um agente só e pode ser trocada sem mexer nos demais.

**Estados (semáforo):** Saudável · Executando · Falhou (última execução terminou com erro) · Atrasado (sem sucesso além do intervalo esperado, com tolerância de 25%, mínimo 1 h) · Travado (execução aberta sem sinal de vida além do limite, padrão 30 min) · Sem execução · Desativado. Agentes "sob demanda" (sem intervalo) nunca ficam atrasados.

### Como um agente reporta execuções

Envie `Authorization: Bearer <chave do agente>` e JSON. A forma mais simples, uma chamada ao final da execução (ideal para Power Automate):

```bash
curl -X POST "https://SEU-APP/api/agents?action=report" \
  -H "Authorization: Bearer agk_..." -H "Content-Type: application/json" \
  -d '{"status":"success","summary":"12 itens processados","duration_ms":8400,
       "external_id":"2026-12-03-manha",
       "metrics":{"tokens_in":1200,"tokens_out":340,"cost_usd":0.04,"model":"nome-do-modelo"}}'
```

| Ação (`POST /api/agents?action=…`) | Corpo | Para quê |
|---|---|---|
| `report` | `status` (`success`/`failed`/`cancelled`), `summary`, `error`, `duration_ms`, `started_at`, `external_id`, `trigger`, `metrics` | Execução completa em uma chamada |
| `run-start` | `external_id`, `trigger`, `summary` | Abre uma execução longa e devolve `run.id` |
| `run-heartbeat` | `run_id`, `summary` | Sinal de vida (evita ser marcado como travado) |
| `run-finish` | `run_id`, `status`, `summary`, `error`, `metrics` | Encerra a execução |
| `GET ?action=ping` | — | Testa a chave |

- `external_id` torna a chamada **idempotente**: repetir (retry de rede) não duplica a execução.
- Repetir o mesmo `run-finish` é inofensivo; encerrar como outro status devolve 409.
- Métricas aceitas: `tokens_in`, `tokens_out`, `cost_usd`, `items` (números) e `model` (texto); o resto é descartado.
- Agentes desativados recebem 403 ao iniciar ou reportar.

### Rodando agentes na VPS

`clients/agend-report.js` é um cliente de linha de comando, sem dependências (Node 18+), que roda a tarefa e reporta ao painel. Funciona com cron, systemd ou qualquer runner de agentes (openbot e similares): basta que ele seja o comando executado.

```bash
export AGEND_URL="https://SEU-APP"     # precisa ser https (exceto localhost)
export AGEND_KEY="agk_..."             # chave do agente, tela Agentes → detalhe

# roda o comando, envia sinais de vida a cada 60 s e reporta o resultado
node agend-report.js run --trigger schedule --summary "Resumo diário" -- SEU_COMANDO ARGS...

# reporta uma execução que já terminou, ou testa a chave
node agend-report.js report --status failed --error "timeout na API X" --duration-ms 8400
node agend-report.js ping
```

- **O monitoramento nunca derruba a tarefa:** se o painel estiver fora do ar, o comando roda normalmente e o código de saída de `run` é sempre o do comando.
- Falha do comando = execução `failed`, com o código de saída e o final do `stderr` como erro. `SIGINT`/`SIGTERM` viram `cancelled`.
- Uso de IA: a tarefa pode gravar um JSON (`{"tokens_in":900,"tokens_out":150,"cost_usd":0.03,"model":"..."}`) e o cliente o envia com `--metrics-file caminho.json`.
- Guarde `AGEND_KEY` como variável de ambiente ou arquivo `.env` com permissão restrita na VPS; nunca no repositório.
- Exemplo de cron (todo dia às 7h): `0 7 * * * AGEND_URL=... AGEND_KEY=... node /opt/agend/agend-report.js run --trigger schedule -- /opt/agentes/resumo.sh`

## Automação: Pesagens pendentes

Responde *quais tickets de pesagem estão abertos, por centro* e prepara o e-mail semanal de cada unidade.

- **Regra:** ticket aberto = sem `Data Saída` e sem `Desativado? = X`. Aberto há menos de N horas (padrão 24) = *em andamento*; a partir disso = *pendente*. O tempo é medido até o último horário presente na própria exportação do SAP.
- **Entrada:** upload do `.xlsx` (até 4 MB) na tela ou `POST /api/ops?action=pesagens-upload`. A leitura é em streaming e o ZIP é validado (sem macros, vínculos externos ou arquivos protegidos).
- **Saúde:** última execução, duração, taxa de sucesso (10 últimas), atraso frente à cadência semanal e status de envio por centro. Arquivo inválido ou layout alterado vira falha no histórico.
- **Destinatários:** cadastrados por centro na própria tela.

### Integração com Power Automate

Defina `OPS_API_TOKEN` (32+ caracteres) na Vercel e envie `Authorization: Bearer <token>`:

1. `POST /api/ops?action=pesagens-upload&filename=pesagens.xlsx` com o XLSX (`application/octet-stream`) ou JSON `{"content_base64":"..."}`.
2. `GET /api/ops?action=report&run=latest` devolve, por centro, `to`, `subject`, `html`, `text` e `send`. Envie o e-mail quando `send` for `true`.
3. `POST /api/ops?action=email-status` com `{"run_id":12,"center":"FBE1","status":"enviado"}` (ou `falhou`) para registrar o envio e evitar reenvio.

O token só autoriza essas três ações.

## Estrutura

```text
api/        Funções HTTP: auth.js, users.js, agents.js, ops.js (+ _core.js: banco, sessão, senhas)
clients/    agend-report.js: cliente de linha de comando para a VPS
lib/        agents-health.js (validação e saúde), agents-db.js (persistência); ops-pesagens.js, ops-xlsx.js, ops-email.js, ops-db.js
dist/       Frontend: index.html, app.css, app.js (shell, acessos, conta), agents.js (Agentes), ops.js (Pesagens)
test/       Testes Node.js, incluindo integração com PostgreSQL descartável
e2e/        Teste de navegador (Playwright) com API simulada
```

Para monitorar algo novo, basta cadastrar um agente na tela **Agentes** e fazê-lo chamar `report`. Uma automação com lógica própria (como pesagens) pode também gravar suas execuções no painel com `recordSystemRun` (`lib/agents-db.js`).

## Dados

| Tabela | Uso |
|---|---|
| `app_users`, `app_sessions` | Usuários (senha com scrypt) e sessões de 7 dias |
| `agents` | Cadastro: identificador, tipo, responsável, intervalo esperado, limite de travamento, hash da chave |
| `agent_runs` | Execuções: status, origem, duração, resumo, erro e métricas (tokens, custo, modelo) |
| `ops_centers` | Nome e e-mails de cada centro |
| `ops_runs` | Execuções: origem, status, duração, resumo e erro |
| `ops_run_centers` | Resultado por centro, tickets e status do e-mail |

As tabelas são criadas automaticamente no primeiro acesso. Bancos que vieram da versão planner ainda têm tabelas antigas (`tasks`, `work_*` etc.) e as colunas `can_*` de `app_users`; o app não as usa e elas **não são apagadas** automaticamente.

## Variáveis de ambiente

| Variável | Obrigatória | Uso |
|---|:---:|---|
| `DATABASE_URL` | Sim | Conexão PostgreSQL (Neon) |
| `ADMIN_INITIAL_PASSWORD` | Só no 1º acesso | Cria o administrador inicial se `app_users` estiver vazia |
| `OPS_API_TOKEN` | Para o Power Automate | Token das ações `pesagens-upload`, `report` e `email-status` |
| `OPS_APP_URL` | Não | Link da plataforma no rodapé do e-mail |

## Desenvolvimento e testes

```bash
npm install
npm test
```

Testes de integração usam um PostgreSQL local descartável e só rodam com `AGEND_TEST_DATABASE_URL=postgres://usuario:senha@localhost:5432/agend_test` (o nome do banco precisa ser `agend_test`). O CI (`.github/workflows/work-os-validation.yml`) roda sintaxe, testes, o teste de navegador e `npm audit`.

## Publicação

A Vercel publica apenas a branch `main` (`vercel.json`). Teste mudanças que alteram o banco em um preview antes de mesclar.
