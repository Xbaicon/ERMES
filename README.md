# ERMES Delivery

O ERMES conecta clientes, empresas e motoboys vinculados a essas empresas. O cliente monta um pedido, confere o frete e acompanha a entrega. A empresa gerencia o catálogo e confirma o pedido. O motoboy aceita a entrega e registra a coleta e a conclusão. O pagamento é simulado.

Esta versão permite executar o projeto localmente com **MySQL 8.4**. Como o SQLite continha apenas dados de demonstração, cada integrante da equipe pode começar com um banco MySQL novo. A aplicação cria a empresa e dois produtos de exemplo no primeiro início em modo de desenvolvimento.

## Primeira execução com MySQL

1. Instale **Node.js 22.13 ou superior**, com npm, e **Docker com Compose v2**. No Windows ou macOS, abra o Docker Desktop. No Linux, inicie o serviço do Docker.
2. Extraia o ZIP do projeto ou abra sua cópia da branch `infra/mysql-local`. Abra um terminal na pasta que contém o `package.json` e este README.
3. Confira as ferramentas e execute os comandos abaixo, na ordem.

```sh
node --version
npm --version
docker compose version

npm ci
npm run mysql:up
npm run start:mysql
```

| Comando | O que acontece |
| --- | --- |
| `npm ci` | Instala as versões das dependências registradas em `package-lock.json`, incluindo o driver `mysql2`. |
| `npm run mysql:up` | Gera as senhas locais no primeiro uso, inicia o contêiner MySQL e aguarda o banco aceitar conexões. Na primeira execução, o Docker também baixa a imagem. |
| `npm run start:mysql` | Inicia o servidor Node.js conectado ao banco `ermes_demo`. O próprio servidor instala as tabelas e as regras do banco. |

Mantenha o último comando rodando, abra [http://localhost:3000](http://localhost:3000) e clique em **Entrar**. Os dados de acesso da empresa demonstrativa estão abaixo.

| E-mail | Senha da demonstração |
| --- | --- |
| `empresa@ermes.local` | `Ermes123!` |

No painel da empresa, abra **Catálogo** e procure **Produto demonstrativo** e **Kit demonstrativo**. Esse é um primeiro teste de ponta a ponta do login e da leitura do MySQL. O site e o painel funcionam no navegador. O único serviço que roda no Docker é o banco.

## Parar, voltar e localizar os dados

- **Parar.** Pressione Ctrl+C no terminal do Node. Para parar também o MySQL, execute `docker compose -f infra/mysql/compose.yaml stop` na raiz do projeto.
- **Voltar.** Execute `npm run mysql:up` e depois `npm run start:mysql`. O Compose reutiliza o volume com os dados, e o servidor reconhece o esquema já instalado.
- **Credenciais.** O arquivo local `infra/mysql/.env` contém as senhas de acesso ao banco. A chave dos códigos de entrega fica em `data/mysql.confirmation-key` quando o servidor precisa dela. Ambos ficam fora do Git. Cada integrante gera as próprias credenciais. Para restaurar uma demonstração já em uso, conserve o volume e uma cópia protegida desses arquivos.
- **Portas.** O navegador usa a porta `3000`. O MySQL fica em `127.0.0.1:3307` no computador e usa `3306` dentro do contêiner. Se a porta `3307` estiver ocupada, adicione, por exemplo, `ERMES_MYSQL_PORT=3308` ao `infra/mysql/.env` e repita os dois comandos de início.
- **Conferir o serviço.** Em outro terminal, execute `docker compose -f infra/mysql/compose.yaml ps`. A coluna de estado deve indicar `healthy`. Com o Node em execução, a API também responde em [http://localhost:3000/api/health](http://localhost:3000/api/health).

### Executar com SQLite

Para reproduzir o ambiente anterior, execute `npm start`. Use `npm run dev` se quiser reinício automático ao editar o código. Por padrão, o SQLite grava em `data/ermes.sqlite`. Para usar outro arquivo, defina a variável `ERMES_DB_PATH`. SQLite e MySQL têm dados independentes. Trocar o comando de início seleciona o banco e mantém os dados de cada um em seu próprio armazenamento.

## Como a migração foi feita

A API e os painéis continuam chamando os mesmos serviços de pedidos, entregas e financeiro. A escolha do banco acontece em `src/database.js`. No modo MySQL, o driver `mysql2` executa as consultas em uma conexão dedicada por processo. O adaptador mantém cada transação na mesma conexão até confirmar todas as operações ou desfazê-las em caso de erro.

| Regra do ERMES | Como o MySQL a preserva |
| --- | --- |
| Só um motoboy pode aceitar uma entrega disponível. | A transação bloqueia uma linha de controle no InnoDB. O aceite só atualiza a entrega se ela continuar disponível e sem motoboy atribuído. |
| Um motoboy pode ter no máximo uma entrega ativa. | Um índice único considera o identificador do motoboy enquanto a entrega está ativa. Quando ela termina, o motoboy pode aceitar a próxima. |
| Repetir um pagamento deve preservar o saldo. | Cada lançamento tem uma chave única de idempotência. Produtos e frete são registrados em centavos, e uma falha durante a operação desfaz os lançamentos daquela transação. |
| Pedidos confirmados precisam conservar seu histórico. | O pedido guarda cópias dos valores e endereços usados na confirmação. Chaves estrangeiras e gatilhos protegem os vínculos, as evidências e o histórico financeiro. |

O esquema nativo está em `src/mysql/`. Os arquivos `tables.sql`, `indexes.sql`, `functions.sql` e `triggers.sql` definem os objetos. Na primeira inicialização, `schema.js` instala esses objetos e registra uma assinatura da versão em `ermes_schema`. Se duas instâncias iniciarem juntas, uma aguarda a outra concluir a instalação. Uma alteração posterior nessa assinatura exige uma migração explícita do esquema existente. [Detalhes da arquitetura](docs/ARCHITECTURE.md#persistência-local-em-mysql-84)

## Como verificar as regras

Com o MySQL em execução, abra outro terminal na raiz do projeto. Execute as três verificações a seguir.

```sh
npm run check
npm test
npm run test:mysql
```

A suíte de referência reúne 620 testes de interface, serviços e migrações históricas do SQLite. A suíte MySQL exercita a API e a persistência em bancos descartáveis, um por arquivo de teste. Seus 449 testes passaram na preparação do commit. O banco `ermes_demo` continua disponível para uso manual.

Na primeira verificação pré-commit do SQLite, 605 de 620 testes passaram. A primeira das 15 falhas ocorreu no cenário de reembolso acima do valor dos produtos. A API respondeu HTTP 409 e o teste esperava 500. Em seguida, o arquivo de operações de entrega passou nos 69 testes isolados e a execução completa de `npm test` passou nos 620. A causa da falha inicial segue indeterminada. [Histórico de intermitência nos testes de endereço](docs/TECHNICAL_DEBT.md)

Entre os cenários testados estão dois motoboys disputando a mesma entrega em instâncias independentes da API, repetição de pagamento, cancelamento com reembolso e recuperação de dados após reabrir a conexão.

## Frete, mapas e validação prática

Para experimentar uma cotação real, configure `GEOAPIFY_API_KEY` no ambiente do **servidor**. No fluxo MySQL local, você também pode adicionar essa variável a `infra/mysql/.env` e reiniciar `npm run start:mysql`. No painel da empresa, o responsável precisa cadastrar e confirmar o endereço de origem para habilitar a empresa no simulador.

O ViaCEP preenche o endereço pelo CEP. O Geoapify ajuda a confirmar a localização e fornece a distância e o tempo da rota de motocicleta para o cálculo do frete. A chave é opcional para iniciar o projeto e explorar o catálogo. A suíte usa respostas simuladas dos provedores. A homologação do GPS e dos mapas em aparelhos físicos, das cotas e dos provedores reais continua pendente.

## Onde continuar

- Para preparar a hospedagem acadêmica com MySQL externo e Vercel, siga o [roteiro de publicação](docs/VERCEL_DEPLOY.md). A instalação do esquema externo é uma etapa separada do runtime hospedado.
- Para entender as rotas, permissões e contratos da API, consulte a [documentação da API](docs/API.md).
- Para saber o que já foi integrado nas baselines 0.2 e 0.3 e o que ainda exige homologação, consulte o [estado da implementação](docs/IMPLEMENTATION_STATUS.md) e as [pendências técnicas](docs/TECHNICAL_DEBT.md).
- Para trabalhar com o Codex, abra a pasta inteira do projeto no editor. As instruções da equipe e as referências das baselines estão em [AGENTS.md](AGENTS.md).
