# ERMES — Baseline 0.3 integrada e evolução funcional

A **Baseline 0.2** foi concluída. Os incrementos funcionais e a estabilização da
**Baseline 0.3** foram integrados. A validação física do GPS, dos navegadores móveis
e do provedor cartográfico real permanece pendente. SQLite permanece em uso.

O objetivo deste repositório é oferecer uma base segura para a equipe continuar o desenvolvimento com o Codex sem transformar especificações ainda não implementadas ou pendências de negócio em decisões automáticas.

## Requisitos

- Node.js 22.13 ou superior.
- VS Code recomendado.
- Extensão do Codex opcional para desenvolvimento em equipe.

O projeto não possui dependências externas. Não é necessário executar `npm install`.

## Frete operacional (incremento posterior às baselines)

Configure `GEOAPIFY_API_KEY` **somente no ambiente do servidor**. Exemplo local:

```bash
export GEOAPIFY_API_KEY="<chave configurada localmente>"
export ERMES_DB_PATH="/caminho/isolado/ermes.sqlite"
npm start
```

Na Vercel, configure a mesma variável como segredo no ambiente do servidor.
Não inclua a chave em arquivos versionados, URLs do navegador ou capturas de tela.
Sem a chave, a aplicação inicia e os fluxos independentes continuam disponíveis;
novos Pedidos não podem concluir a confirmação comercial sem cotação confiável.
Empresas antigas precisam confirmar a localização do estabelecimento no painel
do RESPONSAVEL antes de aparecer no simulador. O formulário permite consultar o
ViaCEP e também preencher manualmente o endereço.

A suíte `npm test` usa respostas simuladas e não consome créditos. Validação com
Geoapify/ViaCEP reais, cotas, CEPs de teste públicos e mapa em dispositivos físicos
deve ser executada separadamente pela equipe, sem expor dados pessoais.

## Executar

Abra o terminal na pasta do projeto e execute:

```bash
npm start
```

Depois acesse:

```text
http://localhost:3000
```

Para reinício automático durante o desenvolvimento:

```bash
npm run dev
```

## Acesso demonstrativo

Ao executar em modo de desenvolvimento, o banco recebe uma empresa de demonstração:

```text
E-mail: empresa@ermes.local
Senha: Ermes123!
```

## Verificação

```bash
npm run check
npm test
```

## Estrutura

```text
ERMES/
├── AGENTS.md
├── docs/
│   ├── ERMES_Baseline_0.1.md
│   ├── ERMES_Especificacao_Consolidada_Baseline_0.1.docx
│   ├── ERMES_Baseline_0.2.md
│   ├── ERMES_Changelog_0.1_para_0.2.md
│   ├── ERMES_Especificacao_Consolidada_Baseline_0.2.docx
│   ├── ARCHITECTURE.md
│   ├── API.md
│   └── IMPLEMENTATION_STATUS.md
├── public/
│   ├── assets/
│   ├── css/
│   ├── js/
│   ├── pages/
│   └── index.html
├── src/
│   ├── database.js
│   ├── freight.js
│   ├── security.js
│   ├── server.js
│   └── validation.js
├── tests/
└── data/
```

## Uso com o Codex

1. Abra esta pasta inteira no VS Code.
2. Instale e abra a extensão do Codex.
3. Inicie uma nova conversa dentro do repositório.
4. Peça: `Resuma as instruções e o estado atual do ERMES antes de alterar qualquer arquivo.`

O Codex localizará `AGENTS.md`; consulte também `docs/IMPLEMENTATION_STATUS.md`
e `docs/TECHNICAL_DEBT.md` para o estado efetivo da 0.3.

## Importante

Esta versão é uma **fundação de desenvolvimento**, não um sistema pronto para
produção. O estado efetivo do código está em `docs/IMPLEMENTATION_STATUS.md`.
Use a especificação consolidada da Baseline 0.3 como referência para o
rastreamento. As baselines anteriores permanecem como referência dos
comportamentos que a 0.3 não alterou.
