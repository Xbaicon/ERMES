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
