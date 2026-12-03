# agend.a

**Central de automações** — plataforma para gerenciar, executar e acompanhar a saúde de automações de aplicações e atividades.

Aplicação web em português, com tema claro/escuro, funções Node.js serverless (Vercel) e PostgreSQL (Neon). O frontend é JavaScript puro, sem build.

> A versão anterior era um planner de atividades (Meu dia, Kanban, Calendário, Boards, Workflows…). Esse conteúdo foi removido; o histórico está no Git (tag/commit `671c370`).

## Telas

| Tela | Quem acessa | O que faz |
|---|---|---|
| **Automações** | Administradores | Saúde de cada automação, execução manual por upload, resultado por centro, destinatários e histórico |
| **Acessos** | Administradores | Criar usuários, promover/rebaixar, desativar e redefinir senha |
| **Minha conta** | Todos | Trocar a própria senha |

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
api/        Funções HTTP: auth.js, users.js, ops.js (+ _core.js: banco, sessão, senhas)
lib/        ops-pesagens.js (regras), ops-xlsx.js (leitor), ops-email.js (e-mail), ops-db.js (persistência)
dist/       Frontend: index.html, app.css, app.js (shell, acessos, conta), ops.js (Automações)
test/       Testes Node.js, incluindo integração com PostgreSQL descartável
e2e/        Teste de navegador (Playwright) com API simulada
```

Para criar uma nova automação: adicione as regras em `lib/`, uma ação em `api/ops.js`, registre-a em `AUTOMATIONS` (`lib/ops-db.js`) e a tela em `dist/ops.js`.

## Dados

| Tabela | Uso |
|---|---|
| `app_users`, `app_sessions` | Usuários (senha com scrypt) e sessões de 7 dias |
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
