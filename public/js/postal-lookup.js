export function bindPostalLookup(form, { api, fields = (name) => form.elements[name] } = {}) {
  if (!form || typeof document.createElement !== "function") return;
  const postal = fields("postalCode");
  if (!postal) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button button-outline button-small";
  button.textContent = "Consultar CEP";
  const status = document.createElement("span");
  status.className = "form-copy";
  status.setAttribute("role", "status");
  postal.after(button, status);
  let revision = 0;
  const labels = { street: "logradouro", neighborhood: "bairro", city: "município", state: "UF" };
  const digits = () => postal.value.replace(/\D/g, "");
  postal.addEventListener("input", () => { revision++; status.textContent = ""; });
  button.addEventListener("click", async () => {
    const current = ++revision;
    const cep = digits();
    if (!/^\d{8}$/.test(cep)) { status.textContent = "Informe um CEP com oito dígitos."; return; }
    button.disabled = true;
    status.textContent = "Consultando CEP…";
    try {
      const { address } = await api(`/api/addresses/postal/${cep}`);
      if (current !== revision || digits() !== cep) return;
      const conflicts = [];
      for (const name of ["street", "neighborhood", "city", "state"]) {
        const input = fields(name);
        if (input?.readOnly) continue;
        const incoming = address[name];
        if (!input || !incoming) continue;
        if (!input.value.trim()) {
          input.value = incoming;
          input.dispatchEvent?.(new Event("input", { bubbles: true }));
        }
        else if (input.value.trim().toLocaleLowerCase("pt-BR") !== incoming.toLocaleLowerCase("pt-BR")) conflicts.push(labels[name]);
      }
      status.textContent = conflicts.length
        ? `Dados existentes preservados. Confira divergências em: ${conflicts.join(", ")}.`
        : "Dados do CEP carregados. Confira o endereço e informe o número manualmente.";
    } catch (error) {
      if (current === revision) status.textContent = error.message.includes("manualmente") ? error.message : `${error.message} Preencha manualmente, se necessário.`;
    } finally { button.disabled = false; }
  });
}
