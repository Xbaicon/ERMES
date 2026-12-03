# Especificação complementar de encerramento funcional

Estado: escopo autorizado em 02/12/2026; implementação no working tree, em validação para revisão independente.
Base: `ae1f4657693e377597fdc726a932ceb75a1f67d7` (PR #45).
Branch de trabalho: `feat/encerramento-funcional`.

Este documento complementa as Baselines 0.1, 0.2 e 0.3 e não cria uma
Baseline 0.4. A autorização é o pedido “Incremento final de encerramento
funcional”. Comportamentos históricos não alterados por esse pedido continuam
vigentes. Nenhum item abaixo é declarado implementado apenas por constar aqui.

## Fontes e rastreabilidade

A versão normalizada da Baseline 0.1 não foi localizada no ambiente.
RF-0.1-19 e RN-0.1-12 são referências fornecidas expressamente pelo responsável
no pedido atual; o teor integral dessa versão não foi verificado. Não são
atribuídos novos IDs aos requisitos históricos.

| Requisito complementar | Comportamento autorizado | Origem |
| --- | --- | --- |
| RF-C-001 | Novos cadastros e alterações de veículos aceitam somente motocicletas. | MEL-008 |
| RF-C-002 | RESPONSAVEL edita nome, descrição, preço e peso dos próprios produtos e pode arquivá-los. Arquivar é distinto de indisponibilidade temporária. | MEL-009 |
| RF-C-003 | Uma consulta bem-sucedida de outro CEP atualiza os campos retornados e limpa número/complemento do endereço anterior quando pertinente. | MEL-010 |
| RF-C-004 | Cliente altera destino do próprio Pedido em montagem, preservando destinatário e dados não alterados. | MEL-011 |
| RF-C-005 | Cliente cancela o próprio Pedido em montagem mediante confirmação explícita, preservando registro histórico. | MEL-012 |
| RF-C-006 | Chat textual cliente–motoboy por Entrega e atribuição, com mensagens livres/predefinidas, dentro dos painéis existentes de Entrega. | MEL-013 |
| RF-C-007 | Confirmação geográfica assistida pode admitir informação ausente quando houver evidência suficiente, sem aceitar contradição ou localização insuficientemente verificada. | MEL-016 |
| RF-C-008 | Validar entradas cadastrais no servidor e orientar a interface, incluindo datas reais não futuras, sem idade mínima presumida. | MEL-017 |
| RF-C-009 | Mensagens devem indicar a próxima ação efetivamente disponível conforme edição, cotação, localização e estado operacional. | MEL-018 |
| RF-C-010 | Cliente pode solicitar pontualmente sua localização, conferir/complementar endereço obtido por geocodificação reversa e seguir a confirmação geográfica autoritativa. | RF-0.1-19 / RN-0.1-12, decisão atual |

## Regras complementares

- RN-C-001: veículos legados não serão convertidos silenciosamente; o histórico permanece íntegro.
- RN-C-002: produtos arquivados não entram no catálogo ativo ou em novas inclusões; produtos referenciados não são excluídos. Carrinhos e Pedidos em montagem devem receber orientação explícita sobre indisponibilidade, preservando os valores históricos.
- RN-C-003: consulta postal pendente ou falha não apaga dados; resposta obsoleta não pode sobrescrever o contexto atual. Alteração do formulário não salva endereço persistido automaticamente.
- RN-C-004: mudança relevante de destino invalida cotação e confirmações incompatíveis. Submissão exige nova cotação válida; snapshots confirmados não são editáveis diretamente.
- RN-C-005: cancelamento em montagem não gera pagamento, ledger ou Entrega. Concorrência com submissão e edição deve ter resultado inequívoco.
- RN-C-006: chat inicia após aceite válido; mensagens têm autor e horário imutáveis. Encerramento da atribuição bloqueia escrita. Novo motoboy não acessa conversa anterior; motoboy substituído perde acesso operacional. Cliente conserva consulta ao próprio histórico. Mensagens não alteram estados ou valores.
- RN-C-007: confirmação geográfica mantém vínculo servidor–endereço–candidato–contexto, limites de ajuste, tokens, rota autoritativa e snapshots. Sem evidência de flexibilização segura, preserva-se a restrição e registra-se a limitação.
- RN-C-008: senhas não sofrem normalização silenciosa; validações novas não invalidam indiscriminadamente contas anteriores. Erros não expõem dados pessoais.
- RN-C-009: localização do cliente depende de ação e permissão, não constitui rastreamento contínuo e não define automaticamente valor financeiro. Endereço padrão e manual continuam disponíveis em falhas de GPS, HTTPS ou provedor.
- RN-C-010: preservam-se limite de 12 kg, financeiro, isolamento empresarial, autorização transacional e fluxos excepcionais das baselines.

## Evoluções anteriormente integradas

| Requisito | Evolução | Evidência inicial no commit base |
| --- | --- | --- |
| RF-C-011 | ViaCEP auxilia preenchimento; Geoapify fornece candidatos/rotas; simulador estima e Pedido usa cotação autoritativa preservada. | PR #45; `src/freight-providers.js`, `src/operational-freight.js`, testes de frete |
| RF-C-012 | Histórico operacional próprio do motoboy, independente de online/offline, sem reabrir acesso geográfico encerrado. | MEL-006; `src/delivery-operations.js`, `public/js/delivery-panels.js` |
| RF-C-013 | Composição comercial autorizada usa snapshots e identifica origem histórica, catálogo de referência ou nome indisponível. | MEL-007; detalhe da Entrega e testes correspondentes |
| RNF-C-001 | Preservar resiliência e prazos individuais/compartilhados da geocodificação, sem repetição indefinida, vazamento de segredo ou perda de controle de concorrência. | COR-FRETE-001–012; testes de provedores |
| RNF-C-002 | Usar HTTP/polling no chat, sem infraestrutura externa; preservar identidade visual, navegação e responsividade. | Decisão atual |
| RNF-C-003 | Migrações SQLite devem ser repetíveis, preservar dados e integridade, com testes em bancos isolados. | Decisão atual |
| RNF-C-004 | Evidências distinguem testes simulados, relatos práticos e execução física independente. | Decisão atual |

## Critérios de aceitação

| Critério | Evidência exigida | Dependências |
| --- | --- | --- |
| CA-C-001 | Rejeição de veículo incompatível por API/interface; legado preservado. | RF-C-001 |
| CA-C-002 | Edição/arquivamento somente pelo RESPONSAVEL proprietário; novos pedidos bloqueiam arquivados, snapshots anteriores intactos. | RF-C-002 |
| CA-C-003 | Consultas sucessivas de CEP, erro, resposta atrasada e campos ausentes; confirmação incompatível invalidada. | RF-C-003 |
| CA-C-004 | Destino versionado, isolamento, conflito concorrente e nova cotação obrigatória; confirmado permanece imutável. | RF-C-004 |
| CA-C-005 | Confirmação explícita, histórico e cancelamento sem ledger/Entrega, inclusive concorrência. | RF-C-005 |
| CA-C-006 | Mensagens persistidas imutáveis; isolamento entre atribuições, perda de acesso/escrita e histórico próprio do cliente; UI nos painéis exigidos. | RF-C-006 |
| CA-C-007 | Casos reproduzíveis de informação ausente versus contraditória e preservação das proteções COR-FRETE. | RF-C-007 |
| CA-C-008 | Datas impossíveis/futuras rejeitadas, bissextos corretos, campos vazios e limites de entrada; senha preservada exatamente. | RF-C-008 |
| CA-C-009 | Orientação coerente sem cotação, com edição pendente, falha externa ou ausência de contexto seguro. | RF-C-009 |
| CA-C-010 | Geolocalização acionada pelo cliente, reversa, conferência e cotação; fallback manual e descarte de respostas obsoletas. | RF-C-010 |
| CA-C-011 | `npm run check`, suíte completa, `git diff --check`, migrações repetidas, `foreign_key_check` vazio e `integrity_check` ok. | Todos |

Os critérios têm implementação no working tree. CA-C-007 permanece limitado ao diagnóstico, sem flexibilização sem evidência. A revisão independente e a aceitação física continuam pendentes. Resultados executados são registrados no relatório da tarefa; não se presume cobertura completa apenas pela existência de testes.

### Correções ENC-001 e ENC-002 publicadas

- ENC-001: a lista de montagem exclui o Pedido cancelado, enquanto consultas
  históricas separadas permitem ao cliente proprietário ver o detalhe, o estado
  `CANCELADO` e a evidência terminal em modo somente leitura. A API retorna 404
  a outro cliente; operações de escrita continuam bloqueadas.
- ENC-002: a decisão empresarial verifica, na transação da confirmação, a
  disponibilidade e o arquivamento de todos os itens. A composição rejeitada
  continua intacta para ajuste comercial ou recusa conforme os fluxos existentes.
  Pedidos já confirmados preservam os snapshots históricos.

Testes direcionados cobrem consulta autorizada após cancelamento, isolamento,
persistência após reabertura do banco, produtos arquivados ou indisponíveis entre
envio e confirmação, confirmação disponível, recusa e ausência de financeiro e
Entrega após rejeição. A revisão focada aprovou as duas correções, publicadas no
commit `a8fd44c660acd99b36674845a7a5550a431a16d3`.

### MEL-019 — acabamento final da interface

O acabamento visual reutiliza os componentes dos painéis e permanece limitado
aos campos de endereço, produtos, seleção de destino, veículos e chat da Entrega.
Os formulários de frete e alteração de destino têm campos dimensionados e CEP com
ação alinhada. O cancelamento em montagem aparece junto ao salvamento dos itens.

No painel empresarial, a listagem habitual omite produtos arquivados, mas conserva
os indisponíveis e não altera os registros, snapshots ou a API. O formulário
existente alterna entre cadastro e edição, com cancelamento explícito de edição.
Preços são apresentados em reais; a interface converte exatamente para centavos
antes de enviar os contratos atuais. A regularização de veículo só aparece para
registros legados incompatíveis com motocicleta.

O cliente escolhe uma de três opções circulares de destino. A opção de localização
atual exige ação explícita, oferece conferência do endereço e descarta respostas
obsoletas. O chat da Entrega exibe o nome do autor persistido no servidor, distingue
enviadas e recebidas e converte o horário UTC para `America/Sao_Paulo` sem regravar
o histórico. A revisão independente focada aprovou a MEL-019, publicada na
branch em `e240fcb63246b2c02a1d6484d2fc47d35d3abc14`. A homologação
prática ainda está pendente; a validação em Chromium emulado não a substitui.

O responsável autorizou a preparação da próxima etapa técnica, SQLite → MySQL,
mantendo a homologação pendente. O escopo funcional será congelado após a
integração à main; até lá, este registro não declara o merge realizado nem a
migração iniciada. As limitações cartográficas observadas no SENAI e as
pendências preservadas estão registradas em `TECHNICAL_DEBT.md`.

## Postergações e limites

Administrador global, recuperação de senha, promoções, PWA, push, aplicativo
nativo, pagamento real, MySQL e configuração Vercel ficam fora desta etapa.
MEL-015 está descartada sem nova evidência. MEL-014 exige validação física HTTPS.
DT-006 permanece intermitência histórica sem causa determinada; uma execução
verde não demonstra sua resolução. DT-001–005 foram integradas pela PR #42,
mas suas evidências devem continuar distinguindo estabilização do código de
aceitação física. GPS, permissões móveis e provedores reais não são validados
por simulações. As Baselines históricas permanecem intactas.
