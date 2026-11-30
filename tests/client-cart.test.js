import test from "node:test";
import assert from "node:assert/strict";
import { createCart, createCartSubmitter, setupClientCatalog } from "../public/js/client-cart.js";

const company = { id: 1, name: "Empresa A" };
const product = { id: 10, name: "Produto", priceCents: 1990, unitWeightKg: 0.5 };

test("carrinho agrega o mesmo produto e atualiza subtotal e peso ao alterar quantidade", () => {
  const cart = createCart();
  cart.add(company, product);
  cart.add(company, product);
  assert.deepEqual(cart.lines().map(({ productId, quantity }) => ({ productId, quantity })), [{ productId: 10, quantity: 2 }]);
  assert.deepEqual(cart.totals(), { subtotalCents: 3980, weightKg: 1 });
  cart.setQuantity(10, 3);
  assert.deepEqual(cart.totals(), { subtotalCents: 5970, weightKg: 1.5 });
  cart.remove(10);
  assert.deepEqual(cart.lines(), []);
  assert.equal(cart.company, null);
});

test("carrinho recusa mistura de empresas até ser esvaziado", () => {
  const cart = createCart();
  cart.add(company, product);
  assert.throws(() => cart.add({ id: 2, name: "Empresa B" }, { ...product, id: 20 }), /Esvazie o carrinho/);
  assert.equal(cart.company.id, 1);
  cart.clear();
  cart.add({ id: 2, name: "Empresa B" }, { ...product, id: 20 });
  assert.equal(cart.company.id, 2);
});

test("carrinho rejeita quantidade insegura sem perder o estado anterior", () => {
  const cart = createCart();
  cart.add(company, product);
  for (const quantity of [0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => cart.setQuantity(10, quantity), /inteiro positivo/);
  }
  assert.throws(() => cart.setQuantity(10, Number.MAX_SAFE_INTEGER), /limites seguros/);
  assert.equal(cart.lines()[0].quantity, 1);
  assert.deepEqual(cart.totals(), { subtotalCents: 1990, weightKg: 0.5 });
});

test("envio simultâneo faz uma requisição e limpa o carrinho só após confirmação", async () => {
  const cart = createCart();
  cart.add(company, product);
  let complete;
  const calls = [];
  const submitter = createCartSubmitter(cart, (path, options) => {
    calls.push({ path, options });
    return new Promise((resolve) => { complete = resolve; });
  });
  const first = submitter.submit();
  const duplicate = submitter.submit();
  assert.equal(submitter.pending, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.body), { companyId: 1, items: [{ productId: 10, quantity: 1 }] });
  assert.deepEqual(cart.lines().map(({ quantity }) => quantity), [1]);
  assert.equal(await duplicate, null);
  complete({ order: { id: 42, status: "draft" } });
  assert.deepEqual(await first, { id: 42, status: "draft" });
  assert.equal(submitter.pending, false);
  assert.deepEqual(cart.lines(), []);
});

test("erro de envio preserva itens para correção ou nova tentativa", async () => {
  const cart = createCart();
  cart.add(company, product);
  let calls = 0;
  const submitter = createCartSubmitter(cart, async () => {
    calls += 1;
    if (calls === 1) throw new Error("Produto indisponível");
    return { order: { id: 43, status: "draft" } };
  });
  await assert.rejects(submitter.submit(), /Produto indisponível/);
  assert.equal(submitter.pending, false);
  assert.equal(cart.lines().length, 1);
  assert.deepEqual(await submitter.submit(), { id: 43, status: "draft" });
  assert.deepEqual(cart.lines(), []);
});

test("envio inclui somente a escolha explícita de destino e destinatário", async () => {
  const cart = createCart();
  cart.add(company, product);
  let sent;
  const submitter = createCartSubmitter(cart, async (_path, options) => {
    sent = JSON.parse(options.body);
    return { order: { id: 44, status: "draft" } };
  });
  const destination = { type: "manual", address: {
    postalCode: "20040002", state: "RJ", city: "Rio de Janeiro", neighborhood: "Centro",
    street: "Rua da Assembleia", number: "25", complement: "",
  } };
  const recipient = { type: "other", name: "Pessoa Autorizada" };
  await submitter.submit({ destination, recipient });
  assert.deepEqual(sent, {
    companyId: company.id,
    items: [{ productId: product.id, quantity: 1 }],
    destination,
    recipient,
  });
  assert.equal(Object.hasOwn(sent.recipient, "phone"), false);
});

test("Catálogo mostra o resultado de cada adição e mantém o total de itens no menu e no Carrinho", async (t) => {
  const elements = new Map();
  const attributes = new Map();
  const navigation = { setAttribute: (key, value) => attributes.set(key, value), removeAttribute: (key) => attributes.delete(key) };
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
      querySelectorAll: () => [],
      setAttribute() {},
      closest: () => navigation,
    });
    return elements.get(selector);
  };
  const doc = Object.assign(element("document"), {
    querySelector: element,
    querySelectorAll: () => [],
    defaultView: {
      visualViewport: { offsetTop: 0, height: 844 },
      scrollBy: () => assert.fail("Feedback já visível não deve mover o viewport"),
    },
  });
  element(".dashboard-sidebar").getBoundingClientRect = () => ({ top: 0, bottom: 64, left: 0, right: 390 });
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const secondProduct = { ...product, id: 11, name: "Segundo produto" };
  const otherCompany = { id: 2, name: "Empresa B" };
  const otherProduct = { ...product, id: 20, name: "Produto de outra empresa" };
  const responses = {
    "/api/client/default-address": { defaultAddress: null },
    "/api/client/companies": { companies: [company, otherCompany] },
    "/api/client/companies/1/products": { products: [product, secondProduct] },
    "/api/client/companies/2/products": { products: [otherProduct] },
  };
  await setupClientCatalog({
    api: async (path) => responses[path],
    money: (value) => `${value} centavos`,
    escapeHtml: String,
    showMessage: () => assert.fail("Adicionar produto deve apresentar o resultado no Catálogo"),
  });

  const click = (selector, button) => element(selector).handlers.click({ target: { closest: () => button } });
  const chooseCompany = async (id) => {
    click("[data-client-companies-list]", { dataset: { clientCompanyId: id } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const add = (id, feedback) => click("[data-client-products-list]", {
    dataset: { addProduct: id },
    closest: () => ({ querySelector: () => feedback }),
  });
  const badge = element("[data-dashboard-cart-count]");
  const status = element("[data-client-cart-status]");
  const subtotal = element("[data-client-cart-subtotal]");
  const feedback = () => ({ getBoundingClientRect: () => ({ top: 150, bottom: 200, left: 20, right: 370 }) });
  const firstFeedback = feedback();
  const secondFeedback = feedback();
  const rejection = feedback();

  await chooseCompany(1);
  assert.match(element("[data-client-products-list]").innerHTML, /data-client-product-feedback role="status" aria-atomic="true"/);
  add(product.id, firstFeedback);
  assert.equal(firstFeedback.textContent, "Produto adicionado ao carrinho. 1 item no carrinho.");
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "1");

  add(product.id, firstFeedback);
  add(secondProduct.id, secondFeedback);
  assert.equal(firstFeedback.textContent, "");
  assert.equal(secondFeedback.textContent, "Produto adicionado ao carrinho. 3 itens no carrinho.");
  assert.equal(badge.textContent, "3");
  assert.equal(attributes.get("aria-label"), "Carrinho, 3 itens no carrinho");
  assert.equal(status.textContent, "3 itens no carrinho.");
  assert.equal(subtotal.textContent, "5970 centavos");

  await chooseCompany(2);
  assert.equal(secondFeedback.textContent, "");
  add(otherProduct.id, rejection);
  assert.equal(rejection.className, "catalog-status error");
  assert.match(rejection.textContent, /Esvazie o carrinho/);
  assert.equal(badge.textContent, "3");
  assert.equal(subtotal.textContent, "5970 centavos");
  assert.equal(element("[data-client-cart-company]").textContent, "Empresa: Empresa A");

  click("[data-client-cart-items]", { dataset: { cartAction: "decrease", productId: product.id } });
  assert.equal(rejection.textContent, "");
  assert.equal(badge.textContent, "2");
  assert.equal(subtotal.textContent, "3980 centavos");
  element("[data-client-cart-clear]").handlers.click();
  assert.equal(badge.hidden, true);
  assert.equal(attributes.has("aria-label"), false);

  add(otherProduct.id, rejection);
  assert.equal(rejection.className, "catalog-status success");
  doc.handlers["ermes:logout"]();
  assert.equal(rejection.textContent, "");
  assert.equal(badge.hidden, true);
  add(otherProduct.id, rejection);
  assert.equal(rejection.textContent, "");
  assert.equal(status.textContent, "Carrinho vazio.");
});
