const brasilia = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit", month: "2-digit", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

const timestampPattern = /^(\d{4})-(\d{2})-(\d{2})([ T])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):?(\d{2}))?$/;

export function formatDateTime(value) {
  const match = typeof value === "string" && timestampPattern.exec(value);
  if (!match || match[0] !== value) return "Horário indisponível";
  const [, year, month, day, separator, hour, minute, second, fraction = "", zone,
    sign, offsetHour, offsetMinute] = match;
  // SQLite uses UTC without a zone. ISO timestamps must identify their zone.
  if ((separator === "T") !== Boolean(zone)) return "Horário indisponível";

  const calendarYear = Number(year);
  const leap = calendarYear % 4 === 0 && (calendarYear % 100 !== 0 || calendarYear % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const monthLength = daysInMonth[Number(month) - 1];
  if (!calendarYear || !monthLength || Number(day) < 1 || Number(day) > monthLength
    || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59
    || (sign && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))) {
    return "Horário indisponível";
  }

  const offset = sign ? `${sign}${offsetHour}:${offsetMinute}` : "Z";
  const milliseconds = fraction.slice(0, 3).padEnd(3, "0");
  const instant = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.${milliseconds}${offset}`);
  if (!Number.isFinite(instant.getTime())) return "Horário indisponível";
  const parts = Object.fromEntries(brasilia.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.day}/${parts.month}/${parts.year} às ${parts.hour}:${parts.minute}:${parts.second}`;
}

const vehicles = {
  motorcycle: "Motocicleta", bicycle: "Bicicleta", car: "Carro", walking: "A pé",
};

export function vehicleLabel(value) {
  return Object.hasOwn(vehicles, value) ? vehicles[value] : "Veículo não informado";
}

const events = {
  delivery_created: "Entrega criada",
  delivery_accepted: "Entrega aceita pelo motoboy",
  courier_arrived_at_pickup: "Motoboy chegou ao local de coleta",
  order_collected: "Pedido coletado",
  courier_arrived_at_destination: "Motoboy chegou ao destino",
  delivery_completed: "Entrega concluída",
  confirmation_code_invalid: "Código de confirmação inválido",
  confirmation_failed: "Confirmação da Entrega não realizada",
  courier_failed_before_pickup: "Falha do motoboy antes da coleta",
  courier_failed_after_pickup: "Falha do motoboy após a coleta",
  courier_failure_after_pickup: "Falha do motoboy após a coleta",
  client_cancelled_before_pickup: "Cliente cancelou antes da coleta",
  client_cancelled_after_pickup: "Cliente cancelou após a coleta",
  client_cancelled_after_external_obstruction: "Cliente cancelou após impedimento externo",
  recipient_absent: "Destinatário ausente",
  recipient_refused: "Destinatário recusou o pedido",
  address_problem: "Problema no endereço de entrega",
  product_unavailable: "Produto indisponível",
  return_reported: "Devolução registrada pelo motoboy",
  return_confirmed: "Empresa confirmou o recebimento da devolução",
  delivery_reavailable: "Entrega disponibilizada novamente",
  occurrence_classified: "Empresa classificou a ocorrência",
  temporary_external_obstruction: "Impedimento externo temporário",
  delivery_awaiting_revalidation: "Entrega aguardando revalidação",
  delivery_revalidated: "Empresa revalidou a Entrega",
  system_address_return_started: "Retorno iniciado por erro de endereço do ERMES",
  system_address_awaiting_resolution: "Aguardando resolução do erro de endereço",
  system_address_corrected: "Erro de endereço corrigido",
  system_address_persistent: "Erro de endereço persistente",
  order_adjustment_proposed: "Empresa propôs ajuste no pedido",
  order_adjustment_accepted: "Cliente aceitou o ajuste",
  order_adjustment_paid: "Diferença do ajuste paga",
  order_adjustment_applied: "Ajuste aplicado ao pedido",
  order_adjustment_cancelled: "Ajuste do pedido cancelado",
  order_adjustment_rejected: "Cliente recusou o ajuste",
};

export function operationalEventLabel(value, fallback = "Evento operacional registrado") {
  return Object.hasOwn(events, value) ? events[value] : fallback;
}

const deliveryStatuses = {
  available: "Disponível", heading_to_pickup: "A caminho da coleta",
  awaiting_pickup: "Aguardando coleta", in_transit: "Em transporte",
  awaiting_confirmation: "Aguardando confirmação", returning: "Em retorno",
  awaiting_return_confirmation: "Aguardando confirmação do retorno",
  completed: "Finalizada", cancelled: "Cancelada", returned: "Retornada",
  awaiting_revalidation: "Aguardando revalidação pela empresa",
};

export function deliveryStatusLabel(value, officialStatus) {
  if (officialStatus === "NAO_REALIZADA") return "Não realizada";
  return Object.hasOwn(deliveryStatuses, value) ? deliveryStatuses[value] : "Etapa indisponível";
}

const orderStatuses = {
  EM_MONTAGEM: "Em montagem", AGUARDANDO_CONFIRMACAO: "Aguardando confirmação",
  CONFIRMADO: "Confirmado", RECUSADO: "Recusado", CONCLUIDO: "Concluído",
  ENCERRADO: "Encerrado", CANCELADO: "Cancelado",
  draft: "Em rascunho", confirmed: "Confirmado", rejected: "Recusado",
};

export function orderStatusLabel(value) {
  return Object.hasOwn(orderStatuses, value) ? orderStatuses[value] : "Situação indisponível";
}
