import test from "node:test";
import assert from "node:assert/strict";
import { reaisToCents, centsToReais } from "../public/js/product-price.js";

test("preço em reais conserva exatamente os centavos no cadastro e na edição", () => {
  for (const [input, cents, display] of [
    ["19,80", 1980, "19,80"], ["0,01", 1, "0,01"], ["45,90", 4590, "45,90"],
    ["19.80", 1980, "19,80"], ["0", 0, "0,00"],
  ]) {
    assert.equal(reaisToCents(input), cents);
    assert.equal(centsToReais(cents), display);
  }
});

test("preço inválido não é arredondado silenciosamente", () => {
  for (const input of ["", "-1", "1,234", "1.234", "abc", "1e3", "1.000,00", "90071992547409,92"])
    assert.throws(() => reaisToCents(input));
  assert.throws(() => centsToReais(1.5));
});
