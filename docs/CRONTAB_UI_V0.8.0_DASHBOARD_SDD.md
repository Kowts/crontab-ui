# Crontab UI v0.8.0 — Painel operacional

**Estado:** implementado no ramo `main`; por publicar em release
**Base:** Crontab UI v0.7.0

## 1. Objectivo

Transformar a página inicial numa vista operacional que permita responder rapidamente a cinco perguntas:

- o agendador está saudável;
- quantas tarefas estão activas;
- que execuções ocorreram nas últimas 24 horas;
- que tarefas exigem atenção;
- o que vai executar a seguir.
- que tarefas agendadas para hoje ainda não iniciaram.

A lista detalhada de tarefas fica na rota `/tasks` e preserva criação, edição, filtros, publicação, execução e histórico.

## 2. Fora do âmbito

- Gráficos históricos de longo prazo;
- armazenamento adicional ou migração de esquema;
- exposição de comandos, output, parâmetros ou caminhos de execução;
- alteração das regras de agendamento, RBAC, execução ou retenção.

## 3. Decisões

| Decisão | Justificação |
| --- | --- |
| O painel e a tabela usam rotas e templates distintos | O menu navega entre páginas completas, sem âncoras, condicionais partilhados ou scroll entre secções |
| A janela principal é de 24 horas | Distingue saúde operacional recente de estatísticas históricas sem nova retenção |
| As métricas usam apenas tarefas visíveis pelo utilizador | O painel respeita a autorização existente e não cria uma fuga administrativa |
| O servidor calcula as agregações | Evita transferir histórico completo e mantém IDs, runtime e parâmetros no backend |
| Actividade recente mostra apenas metadados | Estado, duração, origem e data são suficientes; output e argumentos ficam fora |
| Saúde desconhecida não é apresentada como falha | Em instalações nativas, o agendador pode não ser observável pelo processo web |
| O painel não introduz dependências gráficas | CSS, HTML e consultas SQLite existentes mantêm o custo de runtime baixo |

## 4. Dados e cálculo

`lib/database.js` agrega execuções por IDs de tarefas visíveis num intervalo iniciado há 24 horas e devolve:

- total, sucessos e falhas;
- duração média;
- até oito execuções recentes;
- número de falhas consecutivas por tarefa.

`app.js` acrescenta:

- total de tarefas, activas e pausadas;
- próximas cinco execuções através de `cron-parser`;
- até cinco tarefas que exigem atenção;
- estado observado do scheduler;
- estado do agente Ubuntu;
- tarefas activas com ocorrência hoje e sem execução agendada iniciada hoje;
- resumo dos ambientes, apenas para administradores.

## 5. Interface

A página do dashboard apresenta, por esta ordem:

1. cabeçalho e acções rápidas;
2. faixa de saúde;
3. métricas operacionais;
4. tarefas que requerem atenção e próximas execuções;
5. tarefas agendadas sem execução hoje, separando atrasos de ocorrências futuras;
6. actividade recente;
7. ligação à página `/tasks`, onde continuam a configuração global e a tabela.

As tarefas da secção “agendadas sem execução hoje” expõem uma acção **Executar** apenas aos
utilizadores autorizados. A acção reutiliza confirmação, dependências, parâmetros tipados,
auditoria e estado activo usados na página de tarefas, sem duplicar lógica de execução.

Uma tentativa bloqueada por dependências continua na secção porque o comando não arrancou, mas
é apresentada com a razão exacta do bloqueio. Isto distingue um horário realmente perdido de uma
execução que o agendador tentou e recusou antes de criar logs do processo.

Os templates `dashboard.ejs` e `index.ejs` não partilham as secções de gestão de tarefas. A
rota `/` serializa apenas os dados já autorizados das tarefas necessários ao dashboard e reutiliza
os modais de execução, sem apresentar o editor ou os controlos administrativos de `/tasks`.

Uma tarefa conta como executada hoje quando tem uma execução que chegou a arrancar desde o início do dia local, independentemente da origem (`scheduled`, `manual` ou `dependency`) e do resultado. Execuções bloqueadas, que não arrancaram, não contam. `@reboot`, tarefas pausadas e horários sem ocorrência no dia são excluídos.

O layout adapta-se de cinco colunas a uma coluna. Estados positivos, negativos e desconhecidos usam cor, texto e ícone, sem depender apenas da cor. A animação do indicador respeita `prefers-reduced-motion`.

## 6. Segurança e autorização

- Nenhum comando, output, path de script, runtime ou parâmetro é serializado no bloco do painel.
- As consultas SQL recebem IDs autorizados num parâmetro JSON, evitando interpolação e limites baixos de parâmetros SQLite.
- Ambientes de execução são apresentados apenas a administradores.
- O estado do agente não adiciona configuração ou segredos à página.

## 7. Validação

- Paridade das traduções EN/PT.
- Renderização do painel na página principal.
- Agregação por janela temporal e IDs pedidos.
- Isolamento das métricas para utilizadores sem acesso global.
- Lint, suite automatizada e `git diff --check`.
