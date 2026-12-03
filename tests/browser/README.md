# Smoke do Catálogo no Chromium

Na raiz do ERMES, instale o Playwright Core em um diretório temporário e execute o script com um Chromium já instalado. O teste usa SQLite temporário, dados de teste e uma porta local livre.

```sh
browser_deps=$(mktemp -d)
npm install --prefix "$browser_deps" --no-save playwright-core
PLAYWRIGHT_MODULE="$browser_deps/node_modules/playwright-core/index.mjs" \
  CHROMIUM_BIN=/usr/bin/chromium node tests/browser/catalog-feedback.mjs
```

O script mede cada linha do feedback e verifica se ela está na área visível e livre da barra fixa. Ele cobre 320, 390 e 430 px de largura e desktop, adições consecutivas, rejeição de outra empresa, foco e ajuste de rolagem junto às bordas do viewport. O retorno do script é diferente de zero se uma asserção falhar.

As corridas de sessão entre abas têm cobertura determinística em `node --test tests/home-navigation.test.js`.

## Smoke do mapa de frete

Com o mesmo Playwright Core e Chromium, execute:

```sh
PLAYWRIGHT_MODULE="$browser_deps/node_modules/playwright-core/index.mjs" \
  CHROMIUM_BIN=/usr/bin/chromium node tests/browser/freight-map.mjs
```

O smoke usa Leaflet no Chromium com viewports de celular e desktop e respostas
cartográficas controladas. Verifica bloqueio de confirmação sob HTTP 403,
liberação após carregamento, invalidação da opção anterior e envio do ponto
ajustado. Retém respostas de geocodificação reversa para testar perda do mapa,
marcador fora da vista, alteração de coordenadas, troca de candidato e de geração.
Verifica a recuperação com novo clique e a chegada de erro de uma tentativa
antiga durante uma confirmação mais recente. A validação dos tiles de produção exige acesso ao provedor real.

## Smoke da MEL-019

Com as mesmas dependências temporárias, execute:

```sh
PLAYWRIGHT_MODULE="$browser_deps/node_modules/playwright-core/index.mjs" \
  CHROMIUM_BIN=/usr/bin/chromium node tests/browser/mel019.mjs
```

O smoke usa banco SQLite fictício e viewports de 1366 e 390 px. Confere cadastro,
edição sem duplicação, conversão do preço, descarte explícito, ocultação de
produto arquivado, três destinos, descarte de resposta de localização obsoleta,
largura dos formulários e apresentação do chat. Capturas ficam em `/tmp/ermes-mel019-*.png`.
O endereço obtido da localização e as mensagens do chat são simulados; o teste
não substitui a validação física do GPS nem dos provedores externos.
