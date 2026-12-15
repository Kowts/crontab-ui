# Calendário semanal

## Objectivo e âmbito

Apresentar uma previsão semanal, de segunda a domingo, para tarefas visíveis ao utilizador, activas e com a configuração actual publicada. A navegação permite avançar e recuar semanas ou regressar à actual. As ocorrências de uma tarefa no mesmo dia são agrupadas com o primeiro e último horário e a contagem.

## Decisões

- O cálculo decorre no servidor, usando `cron-parser` e o fuso horário local do serviço web; este fuso deve coincidir com o do agendador.
- A autorização de leitura é a mesma da lista de tarefas. Apenas nomes e horários são apresentados.
- A previsão não é histórico nem garantia de execução. Alterações por publicar, tarefas pausadas e `@reboot` são excluídos. A base de dados não guarda a configuração anteriormente publicada de tarefas alteradas ou eliminadas, que podem continuar instaladas.
- O cálculo está limitado a 20 000 ocorrências por pedido; a interface identifica explicitamente resultados incompletos. Expressões inválidas são registadas e assinaladas.
- Não há migração, nova dependência nem alteração da publicação ou execução.

## Etapas e validação

1. Implementar cálculo e navegação semanal acessíveis, com temas claro e escuro.
2. Cobrir limites da semana, agrupamento, exclusões, autorização e erro de data.
3. Executar os testes aplicáveis, lint e verificação do diff; assinalar as limitações de Windows e de validação visual.
