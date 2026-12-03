const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

export function reaisToCents(value) {
  const match = typeof value === "string" && /^(0|[1-9]\d*)(?:[,.](\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error("Informe o preço em reais, com até duas casas decimais.");
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0") || "0");
  if (cents > MAX_SAFE_CENTS) throw new Error("O preço excede o limite permitido.");
  return Number(cents);
}

export function centsToReais(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("O preço do produto é inválido.");
  return `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")}`;
}
