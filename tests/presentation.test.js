import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { formatDateTime, operationalEventLabel, vehicleLabel } from "../public/js/presentation.js";
import { DELIVERY_EVENT_TYPES } from "../src/deliveries.js";

test("horário de Brasília para timestamps UTC do SQLite e ISO, inclusive na mudança de dia", () => {
  assert.equal(formatDateTime("2026-11-29 20:02:54"), "29/11/2026 às 17:02:54");
  assert.equal(formatDateTime("2026-11-30T01:02:54.123Z"), "29/11/2026 às 22:02:54");
  assert.equal(formatDateTime("2026-11-29T12:34:56-03:00"), "29/11/2026 às 12:34:56");
  assert.equal(formatDateTime("inválido"), "Horário indisponível");
});

test("horário de Brasília aceita datas bissextas e timestamps com offsets explícitos", () => {
  for (const [timestamp, expected] of [
    ["2000-02-29 15:30:00", "29/02/2000 às 12:30:00"],
    ["2024-02-29T15:30:00Z", "29/02/2024 às 12:30:00"],
    ["2026-11-29T20:02:54.123456+05:30", "29/11/2026 às 11:32:54"],
    ["2026-11-29T20:02:54+0530", "29/11/2026 às 11:32:54"],
    ["2026-11-30T00:01:00+00:00", "29/11/2026 às 21:01:00"],
  ]) {
    assert.equal(formatDateTime(timestamp), expected, timestamp);
  }
});

test("horário de Brasília rejeita calendário, horário, offsets e formatos inválidos", () => {
  for (const timestamp of [
    "2026-02-30 15:30:00", "2026-02-29T15:30:00Z", "2100-02-29 15:30:00",
    "2026-04-31T15:30:00Z", "2026-00-01 15:30:00", "2026-13-01 15:30:00",
    "2026-07-00 15:30:00", "2026-11-29 24:00:00", "2026-11-29 20:60:00",
    "2026-11-29T20:02:60Z", "2026-11-29T20:02:54+24:00", "2026-11-29T20:02:54-03:60",
    "11/29/2026 20:02:54", "29/11/2026 20:02:54", "2026-11-29", "2026-11-29T20:02:54",
    "2026-11-29 20:02:54-03:00", "2026-11-29 20:02:54\n", "", " ", null, undefined, 0,
  ]) {
    assert.equal(formatDateTime(timestamp), "Horário indisponível", String(timestamp));
  }
});

test("a apresentação é igual em ambientes com fusos diferentes", () => {
  const moduleUrl = new URL("../public/js/presentation.js", import.meta.url).href;
  const samples = ["2026-11-29 20:02:54", "2026-11-30T01:02:54.123Z", "2026-11-29T12:34:56-03:00", "11/29/2026 20:02:54"];
  const source = `import { formatDateTime } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(${JSON.stringify(samples)}.map(formatDateTime)));`;
  for (const TZ of ["UTC", "Pacific/Honolulu", "Asia/Tokyo"]) {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", source], {
      env: { ...process.env, TZ }, encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(output), [
      "29/11/2026 às 17:02:54", "29/11/2026 às 22:02:54", "29/11/2026 às 12:34:56", "Horário indisponível",
    ], TZ);
  }
});

test("eventos operacionais e veículos têm rótulos compreensíveis", () => {
  for (const event of Object.values(DELIVERY_EVENT_TYPES)) {
    assert.notEqual(operationalEventLabel(event), "Evento operacional registrado", event);
  }
  assert.equal(operationalEventLabel("delivery_accepted"), "Entrega aceita pelo motoboy");
  assert.equal(operationalEventLabel("não definido"), "Evento operacional registrado");
  assert.equal(vehicleLabel("motorcycle"), "Motocicleta");
  assert.equal(vehicleLabel("bicycle"), "Bicicleta");
  assert.equal(vehicleLabel("car"), "Carro");
  assert.equal(vehicleLabel("walking"), "A pé");
});
