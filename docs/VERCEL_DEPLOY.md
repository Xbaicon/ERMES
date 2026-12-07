# ERMES em Vercel com MySQL externo

Esta etapa prepara a publicação acadêmica. Não instala dados fictícios nem altera as regras funcionais. A validação com Vercel e provedor MySQL reais ainda depende de uma execução controlada.

## Pré-requisitos

1. Reserve **um banco novo e exclusivo MySQL 8.4**, InnoDB, `utf8mb4_0900_bin`. Não reutilize o banco SQLite ou o MySQL local. Railway é candidato, mas a disponibilidade de endpoint alcançável pela Vercel, TLS verificado, privilégios e configuração de binary logging deve ser comprovada no plano contratado. Um hostname privado do provedor pode não ser acessível a partir da Vercel.
2. Exija conexão TLS com certificado verificável e hostname correspondente ao certificado. Se a CA não estiver na cadeia pública, obtenha a CA oficial do provedor e configure `ERMES_MYSQL_TLS_CA_BASE64`. O código não usa `rejectUnauthorized:false` e não permite IP como host em modo hospedado.
3. Crie usuário de instalação com privilégios para tabelas, índices, funções e gatilhos (`CREATE`, `ALTER`, `INDEX`, `TRIGGER`, `CREATE ROUTINE`, `ALTER ROUTINE`, além de DML e consulta a metadados). Verifique `@@log_bin` e `@@log_bin_trust_function_creators`; com binary logging ativo, o instalador exige `log_bin_trust_function_creators=1`. Ele falha antes do DDL se a configuração for incompatível. Solicite ajuste ao provedor; não elimine funções ou gatilhos.
4. Crie usuário de execução separado. Ele precisa de `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `EXECUTE` e visibilidade dos metadados de gatilhos (`TRIGGER`) no banco exclusivo. Revogue privilégios de DDL desnecessários após a instalação. Verifique os privilégios efetivos em uma conexão com esse usuário.
5. Gere uma chave estável de 32 bytes em base64url, por exemplo `node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))'`. Guarde-a no gerenciador de segredos, nunca no Git. A perda da chave impede o uso dos códigos cifrados e das evidências protegidas.

## Instalação única

Em ambiente administrativo privado, defina as variáveis abaixo, incluindo `ERMES_MYSQL_INSTALL_USER` e `ERMES_MYSQL_INSTALL_PASSWORD` se o instalador usa conta distinta. Execute `npm ci` e `npm run mysql:install:external`. O comando usa TLS, confere versão, engine, collation e binary logging, instala o esquema retomável e verifica checksum e objetos. Se falhar, investigue o banco antes de repetir; não faça reparo destrutivo. Não execute esse comando como etapa de build da Vercel.

## Variáveis para Vercel

| Variável | Obrigatória | Uso |
| --- | --- | --- |
| `NODE_ENV=production` | sim | Cookies `Secure` e ausência de seed de desenvolvimento. |
| `ERMES_MYSQL_HOST` | sim | Hostname TLS do banco, sem protocolo. |
| `ERMES_MYSQL_PORT` | sim | Porta TCP do banco. |
| `ERMES_MYSQL_USER` | sim | Conta de execução. |
| `ERMES_MYSQL_DATABASE` | sim | Banco exclusivo. |
| `MYSQL_PASSWORD` | sim | Senha da conta de execução. |
| `ERMES_CONFIRMATION_CODE_KEY` | sim | Mesma chave base64url de 32 bytes em todas as instâncias e publicações. |
| `ERMES_MYSQL_TLS_CA_BASE64` | condicional | CA PEM codificada em base64 quando a cadeia pública não valida o certificado. |
| `GEOAPIFY_API_KEY` | para frete real | Chave do servidor para geocodificação e rotas. |

O instalador aceita ainda `ERMES_MYSQL_INSTALL_USER` e `ERMES_MYSQL_INSTALL_PASSWORD`, somente no ambiente administrativo. Não defina `ERMES_CONFIRMATION_KEY_PATH` na Vercel. `api/index.js` fixa MySQL e modo hospedado; valores `ERMES_DB_ENGINE` externos não criam fallback SQLite. Não configure senhas conhecidas de demonstração nem copie bancos locais.

## Publicação controlada

1. Crie um projeto Vercel Node.js ligado à branch aprovada. Use a raiz do repositório e Node 22 ou versão suportada compatível. `vercel.json` encaminha as rotas existentes à função `api/index.js`; o servidor não abre listener na Vercel. A função lê os arquivos públicos e o Worker e SQL incluídos no pacote. O SQLite e o Docker permanecem disponíveis localmente.
2. Registre as variáveis no ambiente de destino. Configure proteção de acesso do deployment para a banca/equipe antes de compartilhar a URL; confirme em testes que rotas públicas e privadas também ficam protegidas pelo controle da plataforma. Não use credenciais demonstrativas conhecidas.
3. Faça uma implantação de teste. Confirme `GET /api/health`, arquivos HTML/CSS/JS, login e logout, persistência após nova instância, cotação real, pagamento simulado, operação de Entrega, rastreamento, ledger e acesso móvel por HTTPS. Confirme `Secure; HttpOnly; SameSite=Lax` nos cookies. Nunca registre URLs Geoapify com chave ou endereços pessoais em logs.
4. Monitore cold start, tempos e conexões. Cada instância mantém um Worker e uma conexão; ajuste o limite de instâncias e de conexões do provedor. O timeout de comando hospedado é 50 s e o limite da função é 60 s. Uma operação longa com múltiplos comandos pode atingir o limite da função; resultado de COMMIT interrompido deve ser conferido por leitura antes de repetir. Uma conexão ociosa encerrada é reaberta na próxima operação, sem repetir automaticamente um comando que falhou. A instalação de esquema ocorre fora da função.

`npm run test:vercel` verifica configuração e modo de leitura sem provedor externo. Os testes locais não comprovam TLS, privilégios nem limites reais do provedor. Preservam-se DT-006, MEL-014, MEL-016 e a homologação prática pendente da MEL-019.
