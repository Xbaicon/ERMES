import { db, transaction, recordCompanyAuditInTransaction } from './database.js';
export function editProduct(companyId, id, body, actorId) {
  const error = (message, statusCode=400) => { throw Object.assign(new Error(message),{statusCode}); };
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length
    || Object.keys(body).some(k => !['name','description','priceCents','unitWeightKg','archived','isAvailable'].includes(k))) error('Informe os campos do produto.');
  if ('name' in body && (typeof body.name !== 'string' || !body.name.trim() || body.name.length>200)) error('Nome inválido.');
  if ('description' in body && (typeof body.description !== 'string' || body.description.length>2000)) error('Descrição inválida.');
  if ('priceCents' in body && (!Number.isSafeInteger(body.priceCents) || body.priceCents<0)) error('Preço inválido.');
  if ('unitWeightKg' in body && (typeof body.unitWeightKg !== 'number' || !Number.isFinite(body.unitWeightKg) || body.unitWeightKg<=0)) error('Peso inválido.');
  if ('archived' in body && body.archived !== true) error('Arquivamento exige confirmação.');
  if ('isAvailable' in body && typeof body.isAvailable !== 'boolean') error('Disponibilidade inválida.');
  return transaction(() => {
    const product=db.prepare('SELECT * FROM products WHERE id=? AND company_id=?').get(id,companyId);
    if (!product) error('Produto não encontrado.',404);
    if (product.archived_at) error('Produto arquivado é somente leitura.',409);
    db.prepare(`UPDATE products SET name=?,description=?,price_cents=?,unit_weight_kg=?,
      is_available=?,archived_at=? WHERE id=? AND company_id=?`).run(body.name?.trim()??product.name,
      body.description?.trim()??product.description,body.priceCents??product.price_cents,
      body.unitWeightKg??product.unit_weight_kg,body.archived?0:('isAvailable' in body?Number(body.isAvailable):product.is_available),
      body.archived?new Date().toISOString():null,id,companyId);
    db.prepare('INSERT INTO product_changes(product_id,actor_id,before_json,after_json) VALUES(?,?,?,?)').run(id,actorId,JSON.stringify(product),JSON.stringify(db.prepare('SELECT * FROM products WHERE id=?').get(id)));
    if ('isAvailable' in body) recordCompanyAuditInTransaction(companyId,actorId,'product_availability_changed','product',id,{isAvailable:body.isAvailable});
    return {id,message:body.archived?'Produto arquivado.':'Produto atualizado.'};
  });
}
