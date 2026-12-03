import {db,transaction} from './database.js';
const fail=(message,statusCode=400)=>{throw Object.assign(new Error(message),{statusCode});};
const terminal=new Set(['completed','cancelled','returned']);
function context(actor,deliveryId) {
  const d=db.prepare(`SELECT d.*,o.client_id FROM deliveries d JOIN orders o ON o.id=d.order_id WHERE d.id=?`).get(deliveryId);
  if (!d || !['client','courier'].includes(actor.role) || (actor.role==='client'?d.client_id!==actor.id:d.courier_id!==actor.id || terminal.has(d.status))) fail('Conversa não encontrada.',404);
  const assignment=db.prepare("SELECT id,actor_user_id AS courierId FROM delivery_events WHERE delivery_id=? AND event_type='delivery_accepted' ORDER BY id DESC LIMIT 1").get(deliveryId);
  return {d,assignment,writable:Boolean(assignment && assignment.courierId===d.courier_id && !terminal.has(d.status))};
}
export function deliveryChat(actor,id,body) {
  return transaction(()=>{
    const {d,assignment,writable}=context(actor,id);
    if (body!==undefined) {
      if (!writable) fail('Esta atribuição não permite novas mensagens.',409);
      if (!body || typeof body.message!=='string' || !body.message.trim() || body.message.trim().length>2000 || Object.keys(body).some(k=>k!=='message'&&k!=='assignmentId') || body.assignmentId!==assignment.id) fail('Mensagem ou atribuição inválida.',409);
      db.prepare('INSERT INTO delivery_chat_messages(delivery_id,assignment_id,sender_id,content) VALUES(?,?,?,?)').run(id,assignment.id,actor.id,body.message.trim());
    }
    const messages=db.prepare(`SELECT m.id,m.assignment_id AS assignmentId,m.sender_id AS senderId,
      u.full_name AS senderName,u.role AS senderRole,m.content AS message,m.created_at AS sentAt
      FROM delivery_chat_messages m JOIN users u ON u.id=m.sender_id
      WHERE m.delivery_id=? ${actor.role==='courier'?'AND m.assignment_id=?':''} ORDER BY m.id`).all(...(actor.role==='courier'?[id,assignment?.id??0]:[id]));
    return {deliveryId:id,assignmentId:assignment?.id??null,readOnly:!writable,messages};
  });
}
