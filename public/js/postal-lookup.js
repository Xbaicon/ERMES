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
  let editedPostal = false;
  let appliedPostal = postal.value.replace(/\D/g, "");
  const digits = () => postal.value.replace(/\D/g, "");
  postal.addEventListener("input", () => { editedPostal = true; revision++; status.textContent = ""; });
  button.addEventListener("click", async () => {
    const current = ++revision;
    const cep = digits();
    if (!/^\d{8}$/.test(cep)) { status.textContent = "Informe um CEP com oito dígitos."; return; }
    button.disabled = true;
    status.textContent = "Consultando CEP…";
    try {
      const { address } = await api(`/api/addresses/postal/${cep}`);
      if (current !== revision || digits() !== cep) return;
      const changed = cep !== appliedPostal && (Boolean(appliedPostal) || editedPostal);
      for (const name of ["street", "neighborhood", "city", "state", ...(changed ? ["number", "complement"] : [])]) {
        const input = fields(name);
        if (!input || input.readOnly) continue;
        const incoming = name === "number" || name === "complement" ? "" : address[name] || "";
        if (changed || !input.value.trim()) {
          input.value = incoming;
          input.dispatchEvent?.(new Event("input", { bubbles: true }));
        }
      }
      appliedPostal = cep;
      status.textContent = "Dados do CEP carregados. Confira o endereço e complete as informações ausentes.";
    } catch (error) {
      if (current === revision) status.textContent = error.message.includes("manualmente") ? error.message : `${error.message} Preencha manualmente, se necessário.`;
    } finally { button.disabled = false; }
  });
}
