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

### Validações pendentes

- Conferir a compatibilidade normativa entre baselines, incluindo os 21 critérios oficiais da seção 15 e a estratégia de testes da seção 15.1 da especificação consolidada da 0.3.
- Executar o smoke com GPS e permissões em celular físico.
- Validar o carregamento com um provedor cartográfico real. O smoke no Chromium usou geolocalização e tiles simulados e verificou o fallback em caso de indisponibilidade.
