# Crontab UI v0.9.0 — PostgreSQL

## 1. Objectivo

Permitir que o Crontab UI use SQLite ou PostgreSQL como motor persistente.
SQLite continua a ser o motor por omissão. PostgreSQL é uma escolha explicita
para instalação central, partilhada e monitorizada.

A configuração determina o motor activo antes do arranque. A lógica da aplicação
não conhece directamente SQL de SQLite ou PostgreSQL.

## 2. Princípios

- Uma única camada de dados.
- SQLite por omissão.
- PostgreSQL opt-in.
- Arranque fail-closed para motor configurado mas indisponível.
- Configuração nova testada antes de entrar em vigor.
- Migração explícita, repetível e auditada.
- Alteração de esquema apenas por migrações aditivas.
- Nunca tocar em tabelas PostgreSQL que não pertençam ao Crontab UI.
- Prefixo/schema isolado configurável no PostgreSQL.
- Password nunca devolvida por APIs.
- SQLite e PostgreSQL devolvem o mesmo formato JavaScript.

## 3. Configuração

Adicionar variáveis ao ambiente do servidor:

| Variável | Default | Finalidade |
| --- | --- | --- |
| `DATABASE_ENGINE` | `sqlite` | `sqlite` ou `postgresql` |
| `SQLITE_DATABASE_PATH` | `CRON_DB_PATH/crontab.db` | Ficheiro SQLite legado |
| `POSTGRES_HOST` | vazio | Servidor PostgreSQL |
| `POSTGRES_PORT` | `5432` | Porta |
| `POSTGRES_DATABASE` | vazio | Base PostgreSQL |
| `POSTGRES_USER` | vazio | Utilizador da aplicação |
| `POSTGRES_PASSWORD` | vazio | Password; não expor pela API |
| `POSTGRES_SSL_MODE` | `prefer` | Política TLS |
| `POSTGRES_SCHEMA` | `crontab_ui` | Schema dedicado |
| `DATABASE_CONFIG_PATH` | `CRON_DB_PATH/database.json` | Configuração pendente/guardada |

Manter `CRON_DB_PATH` para logs, backups, staging cron e ficheiro SQLite.
Variáveis novas devem ter prefixo específico do projecto.

## 4. Configuração gravada e activa

Existem duas configurações:

- activa: usada pelo processo actualmente em execução;
- gravada: próxima configuração a aplicar após reinício.

Os endpoints Definições:

- testam ligação;
- mostram configuração sem password;
- guardam apenas uma configuração testada;
- indicam que um reinício é necessário;
- nunca activam PostgreSQL antes do reinício.

## 5. Arranque

1. Ler configuração activa.
2. Validar valores.
3. Abrir ligação/testar PostgreSQL ou SQLite.
4. Para PostgreSQL, usar apenas o schema configurado.
5. Executar migrações aditivas.
6. Falhar o arranque se o motor configurado estiver indisponível.
7. Iniciar Express, scheduler e auxiliares.

Não fazer fallback silencioso de PostgreSQL para SQLite.

## 6. Camada de dados

Criar adaptadores:

```text
lib/data/
  database-adapter.js
  sqlite-adapter.js
  postgresql-adapter.js
  migration-store.js
```

Cada adaptador implementa operações idênticas:

- jobs;
- manual_runs;
- executions;
- job_alerts;
- sessions;
- users;
- execution_targets;
- execution_environments;
- environment_validation_history;
- schema migrations;
- snapshots/importações/exportações;

O restante código não deve usar `better-sqlite3`, SQL SQLite ou `json_extract`.

## 7. Modelo PostgreSQL

Usar schema dedicado e tabelas semelhantes a:

```sql
CREATE TABLE crontab_ui.jobs (
  id text primary key,
  document jsonb not null,
  created_at bigint not null
);

CREATE TABLE crontab_ui.executions (
  id bigserial primary key,
  operation_id text not null unique,
  job_id text not null,
  trigger text not null,
  actor text,
  status text not null,
  exit_code integer,
  signal text,
  duration_ms integer,
  termination_reason text,
  output_exceeded boolean not null default false,
  started_at bigint not null,
  completed_at bigint not null,
  runtime_metadata jsonb,
  run_parameters jsonb,
  dependency_origin text,
  dependency_reason jsonb,
  dependency_source_job_id text,
  forced_note text,
  process_code text
);
```

Adicionar índices em `job_id`, `started_at`, `completed_at`, `process_code`
e outras colunas usadas por filtros.

## 8. Migração SQLite -> PostgreSQL

### Procedimento

1. Abrir SQLite só para leitura.
2. Testar PostgreSQL.
3. Criar/verificar schema PostgreSQL.
4. Copiar utilizadores, ambientes, tarefas e histórico.
5. Copiar runs manuais, alertas e validações.
6. Ignorar duplicados em migrações repetidas.
7. Acertar sequências PostgreSQL.
8. Verificar contagens por tabela.
9. Guardar a configuração.
10. Reiniciar.
11. Comparar amostra de dados antes de retirar SQLite.

### Ordem

1. targets;
2. environments;
3. validation history;
4. users;
5. sessions;
6. jobs;
7. manual runs;
8. executions;
9. job alerts.

## 9. Migrações

Criar `lib/data/postgresql-migrations/`.

Cada migração:

- tem nome versão;
- é transaccional;
- cria apenas objetos próprios;
- usa `IF NOT EXISTS`;
- é idempotente;
- fica registada em `schema_migrations`.

Exemplo de migração:

```sql
CREATE SCHEMA IF NOT EXISTS crontab_ui;
CREATE TABLE IF NOT EXISTS crontab_ui.schema_migrations (
  version text primary key,
  applied_at bigint not null
);
```

## 10. API administrativa

Adicionar:

| Método | Rota | Finalidade |
| --- | --- | --- |
| GET | `/api/settings/database` | Configuração activa/pendente sem password |
| POST | `/api/settings/database/test` | Testar ligação |
| POST | `/api/settings/database/migrate` | Migrar dados |
| POST | `/api/settings/database/save` | Guardar configuração pendente |

Todas as rotas são admin-only e auditadas.

Respostas:

- 200: sucesso;
- 409: revisão/motor activo em conflito;
- 422: configuração inválida;
- 502: ligação PostgreSQL falhou.

## 11. Backups

No SQLite:

- manter snapshots SQLite actuais.

No PostgreSQL:

- usar `pg_dump` para backup completo;
- usar `pg_restore` no restauro;
- não escrever/restaurar SQLite no motor activo PostgreSQL;
- guardar metadados do motor na cópia;
- guardar o identificador da versão da aplicação.

Exportação da configuração continua a ser independente do motor.

## 12. Segurança

- utilizador PostgreSQL dedicado;
- permissões apenas no schema da aplicação;
- SSL por configuração;
- password fora de repositório;
- password nunca devolvida;
- pool com limite de ligações;
- timeout de ligação curto;
- erros PostgreSQL sanitizados;
- nomes de schema e tabelas validados;
- auditoria das operações.

## 13. Testes

### Unitários

- validação da configuração;
- prefixo/schema;
- password omitted;
- equivalência SQLite/PostgreSQL;
- tratamento de datas;
- JSON;
- sequências.

### Integração

- PostgreSQL real no CI;
- ligações boas e falhadas;
- transacções;
- concorrência;
- migração completa;
- migração repetida;
- contagens;
- rollback;
- backups;
- restauro.

### Regressão

- os 476 testes actuais continuam a passar no SQLite;
- os novos testes PostgreSQL passam no mesmo contrato;
- utilzadores, sessões, tarefas, execuções e dependências são validados.

## 14. Commits por fase

1. `docs: add PostgreSQL SDD`.
2. `feat: add database configuration module`.
3. `feat: add PostgreSQL migration contract`.
4. `feat: add PostgreSQL adapter`.
5. `feat: add PostgreSQL migration service`.
6. `feat: add database settings API and UI`.
7. `feat: switch runtime to selected database engine`.
8. `feat: adapt backups and exports`.
9. `test: add PostgreSQL integration coverage`.
10. `docs: add PostgreSQL operations guide`.

## 15. Critérios de aceitação

- PostgreSQL pode ser testado sem alterar o motor activo.
- PostgreSQL pode ser migrado sem perder dados.
- A migração pode ser repetida sem duplicados.
- SQLite continua a funcionar por omissão.
- O arranque falha fechado com PostgreSQL indisponível.
- A password nunca é devolvida pela API.
- Os resultados são iguais nos dois motores.
- As sessões, tarefas, execuções e utilizadores são migrados.
- As sequências PostgreSQL ficam acertadas.
- O backup/restauro respeita o motor activo.
