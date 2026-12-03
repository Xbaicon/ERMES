# Dívida técnica do ERMES

## Baseline 0.3 — rastreamento geográfico

A liderança autorizou a integração do incremento 2 com os itens abaixo em aberto para a varredura geral ao término das implementações. A integração antecede a aprovação técnica definitiva e a aceitação final da Baseline 0.3.

| ID | Severidade | Pendência |
| --- | --- | --- |
| DT-001 | MEDIUM | Um recuo no relógio do SQLite pode fazer o fechamento do período violar a ordem dos timestamps e reverter a transição operacional, inclusive sem posições gravadas. |
| DT-002 | MEDIUM | Uma ação pendente em uma Entrega pode fazer o painel ignorar o clique em um botão habilitado de outra Entrega. |
| DT-003 | MEDIUM | Após logout em outra aba, uma resposta geográfica atrasada pode restaurar posição e mapa até a próxima consulta confirmar a revogação. |
| DT-004 | MEDIUM | Dois painéis visíveis da mesma sessão podem capturar e gravar posições distintas no mesmo período. |
| DT-005 | LOW | README, painel e resposta de saúde ainda exibem referências de versão desatualizadas. A divergência antecede a 0.3. |

### Correções propostas na branch `fix/estabilizacao-final-baseline-0.3`

As cinco correções abaixo estão implementadas no working tree e **aguardam
revisão independente**. Este registro mantém os problemas originais acima para
rastreabilidade; a Baseline 0.3 ainda não foi aprovada nem encerrada.

| ID | Correção implementada para revisão |
| --- | --- |
| DT-001 | O fim respeita início e última captura; a retomada usa o horário físico corrente e a ordem lógica é dada pelo ID do período. Após a primeira pausa, o registro exige o ID do período ativo. A projeção preserva a maior captura global e usa separadamente a posição do período ativo para atualidade, texto e marcador. Testes cobrem captura futura válida, recuo de uma hora com e sem posições, retomadas sucessivas e leitura atrasada. A correção residual aguarda revisão independente. |
| DT-002 | Ações pendentes e avisos são isolados por Entrega; respostas tardias não substituem o aviso da Entrega selecionada. Testes cobrem sucesso e falha em ordens distintas, troca e retorno à seleção; correção aguarda revisão independente. |
| DT-003 | Login e logout em outra aba invalidam respostas pendentes, encerram captura/polling e limpam os dados geográficos da interface. |
| DT-004 | Web Locks mantém uma única aba responsável pela captura de cada período e libera a responsabilidade ao pausar, fechar ou falhar. |
| DT-005 | Versão 0.3 em estabilização no README, painel e saúde, derivada de `package.json` na API. |

### Validações pendentes

- Conferir a compatibilidade normativa entre baselines, incluindo os 21 critérios oficiais da seção 15 e a estratégia de testes da seção 15.1 da especificação consolidada da 0.3.
- Executar o smoke com GPS e permissões em celular físico.
- Validar o carregamento com um provedor cartográfico real. O smoke no Chromium usou geolocalização e tiles simulados e verificou o fallback em caso de indisponibilidade.

## Frete operacional — validações externas pendentes

O incremento posterior à Baseline 0.3 usa ViaCEP e Geoapify por decisão
explícita. Os testes automatizados não fazem chamadas reais. Permanecem
pendentes: verificar endereços públicos ambíguos com o Geoapify real, confirmar
cotas e atribuições no plano contratado, testar o mapa e o HTTP 403 no computador
afetado, e testar formulário e confirmação visual em celular físico. A limitação
de quota em memória por instância na Vercel exige observação antes de exposição
pública em escala. Esses itens não são considerados aprovados pelo teste simulado.

## Reconciliação em 02/12/2026

As descrições anteriores de DT-001–005 como correções no working tree são
históricas. A estabilização foi integrada pela PR #42, com revisão reportada
aprovada e cobertura automatizada. Isso não declara aprovação física de GPS,
compatibilidade móvel ou provedor cartográfico real.

DT-006 — intermitência observada nos testes de endereço SISTEMA, incluindo HTTP
409 onde se esperava 200. A causa permanece indeterminada; não se declara resolução
com base em execução verde. Registrar futuras ocorrências sem repetições para
mascarar falhas.

MEL-014 permanece pendente de validação física via HTTPS. MEL-015 está descartada
após o relato de persistência normal do endereço. MEL-016 conserva a proteção
geográfica enquanto não houver evidência para flexibilização segura. O fluxo
principal com provedores reais foi relatado pelo desenvolvedor; essa evidência é
separada dos testes simulados e não comprova todos os endereços residenciais.

MEL-019 trata o acabamento visual identificado na validação prática do incremento
de encerramento funcional. A apresentação de preços em reais, do nome autorizado
do autor do chat e do horário de Brasília não modifica os dados históricos nem
os contratos financeiros. A implementação foi aprovada em revisão independente
focada e publicada na branch; a homologação prática permanece pendente. O
responsável autorizou prosseguir para a migração técnica sem considerar essa
homologação aprovada. MEL-014 e DT-006 conservam suas ressalvas anteriores.

No ambiente institucional do SENAI houve dificuldade de acesso ao provedor
cartográfico, inclusive fora do ERMES. A causa exata não foi determinada; o
relato não comprova defeito da aplicação nem valida o provedor nesse ambiente.
Registrar evidência de rede e navegador em futura homologação, sem inferir causa
ou encerrar a pendência com base em testes simulados.

## MEL-016 — investigação adiada após a entrega acadêmica

MEL-016 permanece **pendente**, sem correção nem descarte. O diagnóstico com
ViaCEP e respostas reais do Geoapify encontrou divergências cadastrais entre
ViaCEP, OpenAddresses e OpenStreetMap, informações administrativas ausentes ou
inconsistentes e referências espaciais insuficientes para comprovar a posição
física de determinados imóveis. `district` repetindo o município não comprova
o bairro. Um nome de região no campo de estado, sem UF reconhecível, não prova
nem contradiz por si só a UF cadastral. Houve também candidatos classificados
como edifício com bounding boxes aparentemente correspondentes a trechos de
logradouro ou incoerentes com a posição retornada; essas caixas não devem ser
presumidas como perímetros dos imóveis. Confiança máxima do provedor e
correspondência textual não constituem prova independente da posição física.

No diagnóstico direto, oito endereços geraram treze consultas Geoapify com HTTP
200: sete tiveram pelo menos um candidato com logradouro e número
correspondentes; a classificação final foi um preciso, quatro aproximados e
três sem candidato aceitável. No diagnóstico reverso, treze pontos geraram
26 consultas com HTTP 200. Os treze primeiros resultados vieram do
OpenAddresses com estado regional não interpretável como UF, sem `state_code`
ou `suburb`, e com `district` igual ao município. Nenhuma das cinco referências
aproximadas passou na validação reversa com `limit=1`. Em dois pontos, `limit=5`
revelou referência de rua individualmente aceitável, mas também números
contraditórios em resultados residenciais mais próximos.

As evidências não demonstram uma correção pequena e segura capaz de recuperar
um dos três endereços incompatíveis sem ocultar contradições ou enfraquecer a
vinculação espacial. Permanecem as validações de número, CEP, território,
proximidade, ajuste do marcador, confirmação visual e cotação autoritativa das
COR-010, COR-011 e COR-012. A investigação só deve ser retomada com respostas
detalhadas e anonimizadas que comprovem, para o mesmo imóvel, a ligação espacial
entre evidências residenciais e territoriais, a semântica dos bounding boxes e
a ausência de contradições em números ou campos cadastrais; também serão
necessários testes de regressão, latência, cotas e impacto financeiro. Não há
aceitação automática baseada apenas em `confidence` ou em resultados adicionais
da consulta reversa. Os relatórios brutos e os endereços não integram o repositório.
