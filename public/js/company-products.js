import { centsToReais, reaisToCents } from "./product-price.js";

export async function setupCompanyProducts({ api, escapeHtml, money, showMessage, canAdminister }) {
  const form = document.querySelector("[data-product-form]");
  const list = document.querySelector("[data-products-list]");
  const message = document.querySelector("[data-product-message]");
  const title = document.querySelector("[data-product-form-title]");
  const submit = document.querySelector("[data-product-submit]");
  const cancel = document.querySelector("[data-product-cancel-edit]");
  form.hidden = !canAdminister;

  let products = [];
  let editingId = null;
  let baseline = "";
  let busy = false;
  const escapeAttribute = (value) => escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const fields = () => JSON.stringify(Object.fromEntries(new FormData(form)));
  const hasChanges = () => fields() !== baseline;
  const discardChanges = () => !hasChanges() || window.confirm("Descartar as alterações ainda não salvas?");

  function setMode(id = null) {
    editingId = id;
    form.dataset.editingProductId = id === null ? "" : String(id);
    title.textContent = id === null ? "Novo produto" : "Alterar produto";
    submit.textContent = id === null ? "Cadastrar produto" : "Salvar alterações";
    cancel.hidden = id === null;
    baseline = fields();
  }

  function resetForm() {
    form.reset();
    setMode();
  }

  function renderProducts() {
    const visible = products.filter((product) => !product.archivedAt);
    list.innerHTML = visible.length ? visible.map((product) => `
      <article class="list-item product-row" data-product-row="${product.id}">
        <div><strong>${escapeHtml(product.name)}</strong>
          <small>${money(product.priceCents)} · ${Number(product.unitWeightKg).toLocaleString("pt-BR")} kg</small>
          ${product.description ? `<small>${escapeHtml(product.description)}</small>` : ""}</div>
        ${canAdminister ? `<button class="status-pill ${product.isAvailable ? "active" : ""}" type="button"
          data-product-availability="${product.id}" aria-label="Alterar disponibilidade de ${escapeAttribute(product.name)}">
          ${product.isAvailable ? "Disponível" : "Indisponível"}</button>
          <div class="product-row-actions"><button class="button button-outline button-small" type="button" data-product-edit="${product.id}">Editar produto</button>
          <button class="button button-outline button-small" type="button" data-product-archive="${product.id}">Arquivar</button></div>`
          : `<span class="status-pill ${product.isAvailable ? "active" : ""}">${product.isAvailable ? "Disponível" : "Indisponível"}</span>`}
      </article>`).join("") : '<p class="empty-copy">Nenhum produto cadastrado.</p>';
  }

  async function loadProducts() {
    const result = await api("/api/company/products");
    products = result.products;
    renderProducts();
  }

  if (canAdminister) {
    setMode();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      const data = Object.fromEntries(new FormData(form));
      let body;
      try {
        body = { name: data.name, description: data.description,
          priceCents: reaisToCents(data.price), unitWeightKg: Number(data.unitWeightKg) };
        if (!Number.isFinite(body.unitWeightKg) || body.unitWeightKg <= 0) {
          throw new Error("Informe um peso unitário válido.");
        }
      } catch (error) { showMessage(message, error.message); return; }
      busy = true;
      submit.disabled = true;
      cancel.disabled = true;
      form.setAttribute("aria-busy", "true");
      try {
        const path = editingId === null ? "/api/company/products" : `/api/company/products/${editingId}`;
        await api(path, { method: editingId === null ? "POST" : "PATCH", body: JSON.stringify(body) });
        const wasEditing = editingId !== null;
        resetForm();
        showMessage(message, wasEditing ? "Produto alterado." : "Produto cadastrado.", "success");
        await loadProducts();
      } catch (error) { showMessage(message, error.message); }
      finally { busy = false; submit.disabled = false; cancel.disabled = false; form.setAttribute("aria-busy", "false"); }
    });

    cancel.addEventListener("click", () => {
      if (busy || !discardChanges()) return;
      resetForm();
      message.hidden = true;
    });

    list.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-product-edit], [data-product-archive], [data-product-availability]");
      if (!button || busy) return;
      const id = Number(button.dataset.productEdit || button.dataset.productArchive || button.dataset.productAvailability);
      const product = products.find((item) => item.id === id && !item.archivedAt);
      if (!product) return;
      if (button.dataset.productEdit) {
        if (editingId === id) { form.elements.name.focus(); return; }
        if (!discardChanges()) return;
        form.elements.name.value = product.name;
        form.elements.description.value = product.description || "";
        form.elements.price.value = centsToReais(product.priceCents);
        form.elements.unitWeightKg.value = product.unitWeightKg;
        setMode(id);
        message.hidden = true;
        form.elements.name.focus();
        form.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      if (button.dataset.productArchive) {
        const warning = editingId === id && hasChanges() ? " As alterações não salvas serão descartadas." : "";
        if (!window.confirm(`Arquivar este produto? Ele deixará de estar disponível para novos Pedidos.${warning}`)) return;
      }
      busy = true;
      button.disabled = true;
      try {
        await api(`/api/company/products/${id}`, { method: "PATCH", body: JSON.stringify(
          button.dataset.productArchive ? { archived: true } : { isAvailable: !product.isAvailable }) });
        if (button.dataset.productArchive && editingId === id) resetForm();
        await loadProducts();
      } catch (error) { showMessage(message, error.message); button.disabled = false; }
      finally { busy = false; }
    });
  }
  await loadProducts();
}
