import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {assertBirthDate} from '../src/validation.js';

test('datas reais sem idade mínima e sem datas futuras',()=>{
  for(const value of ['2026-02-30','1900-02-29','0000-01-01','9999-99-99','2027-01-01',null]) assert.throws(()=>assertBirthDate(value,new Date('2026-12-02T12:00:00Z')));
  for(const value of ['2000-02-29','0001-01-01','2026-12-02']) assert.equal(assertBirthDate(value,new Date('2026-12-02T12:00:00Z')),value);
});
test('encerramento: snapshots, destino, cancelamento e produtos isolados',async t=>{
  process.env.ERMES_DB_PATH=join(mkdtempSync(join(tmpdir(),'ermes-closure-')),'test.sqlite');process.env.NODE_ENV='development';
  const {db,seedDevelopmentData}=await import('./fixtures/database.js');seedDevelopmentData();
  const {createDraftOrder,changeDraftDestination,cancelDraft,getDraftOrder,submitClientOrder,
    getCancelledDraftOrder,listCancelledDraftOrders,listDraftOrders,confirmCompanyDraftOrder,rejectCompanyOrder}=await import('../src/orders.js');
  const {editProduct}=await import('../src/products.js');
  const {evolveClosureSchema}=await import('../src/closure-schema.js');
  const client=Number(db.prepare("INSERT INTO users(role,full_name,email,password_hash) VALUES('client','Fictício','closure@example.invalid','hash')").run().lastInsertRowid);
  const company=db.prepare('SELECT id FROM companies LIMIT 1').get().id;
  const actor=db.prepare("SELECT id FROM users WHERE role='company' LIMIT 1").get().id;
  const product=db.prepare('SELECT id FROM products LIMIT 1').get().id;
  const address={postalCode:'01001000',state:'SP',city:'São Paulo',neighborhood:'Sé',street:'Praça da Sé',number:'1',complement:''};
  const create=()=>getDraftOrder(client,createDraftOrder(client,{companyId:company,items:[{productId:product,quantity:1}],destination:{type:'manual',address}}).id);
  await t.test('destino exige proprietário e versão; invalida cotação sem mudar destinatário',()=>{
    const order=create();
    assert.throws(()=>changeDraftDestination(client+100,order.id,{version:order.version,address}),{statusCode:404});
    const updated=changeDraftDestination(client,order.id,{version:order.version,address:{...address,number:'2'}});
    assert.equal(updated.version,order.version+1);assert.equal(updated.freightTotalCents,null);assert.deepEqual(updated.recipientSnapshot,order.recipientSnapshot);
    assert.throws(()=>changeDraftDestination(client,order.id,{version:order.version,address}),{statusCode:409});
  });
  await t.test('cancelamento explícito conserva histórico e bloqueia efeitos',()=>{
    const order=create();assert.throws(()=>cancelDraft(client,order.id,{version:order.version,confirm:false}));
    assert.equal(cancelDraft(client,order.id,{version:order.version,confirm:true}).officialStatus,'CANCELADO');
    const historical = getCancelledDraftOrder(client, order.id);
    assert.equal(historical.officialStatus, 'CANCELADO');
    assert.equal(historical.readOnly, true);
    assert.equal(historical.cancellation.version, order.version);
    assert.deepEqual(historical.items, order.items);
    assert.ok(listCancelledDraftOrders(client).some(({id}) => id === order.id));
    assert.ok(!listDraftOrders(client).some(({id}) => id === order.id));
    assert.throws(() => getCancelledDraftOrder(client+100, order.id), {statusCode:404});
    assert.throws(() => getDraftOrder(client, order.id), {statusCode:409});
    assert.throws(() => changeDraftDestination(client, order.id, {version:order.version,address}), {statusCode:409});
    assert.throws(()=>submitClientOrder(client,order.id,{version:order.version}),{statusCode:409});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM financial_entries WHERE order_id=?').get(order.id).n,0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE order_id=?').get(order.id).n,0);
    assert.throws(()=>db.prepare('DELETE FROM draft_cancellations WHERE order_id=?').run(order.id));
  });
  await t.test('edição comercial e arquivo preservam snapshot e isolamento',()=>{
    const order=create();assert.throws(()=>editProduct(company+100,product,{name:'Outro'},actor),{statusCode:404});
    editProduct(company,product,{name:'Nome novo',priceCents:999,unitWeightKg:0.3},actor);
    assert.deepEqual(getDraftOrder(client,order.id).items,order.items);
    editProduct(company,product,{archived:true},actor);assert.throws(create,{statusCode:409});
    assert.equal(db.prepare('SELECT is_available FROM products WHERE id=?').get(product).is_available,0);
    assert.throws(()=>editProduct(company,product,{isAvailable:true},actor),{statusCode:409});
  });
  await t.test('confirmação comercial revalida produto arquivado ou indisponível',()=>{
    const makeProduct = () => Number(db.prepare(`INSERT INTO products
      (company_id,name,price_cents,unit_weight_kg,is_available)
      VALUES (?,'Produto de revisão',1500,0.5,1)`).run(company).lastInsertRowid);
    const submitted = (productId) => {
      const id = Number(db.prepare(`INSERT INTO orders
        (client_id,company_id,status,destination_snapshot_json,recipient_snapshot_json,items_total_cents)
        VALUES (?,?,'draft',?,?,1500)`).run(client,company,JSON.stringify(address),
        JSON.stringify({type:'self',name:'Fictício'})).lastInsertRowid);
      db.prepare(`INSERT INTO order_items(order_id,product_id,quantity,unit_price_cents,unit_weight_kg,name_snapshot)
        VALUES (?,?,1,1500,0.5,'Produto de revisão')`).run(id,productId);
      db.prepare('INSERT INTO order_submissions(order_id,version,submitted_by_user_id) VALUES (?,1,?)').run(id,client);
      return id;
    };
    for (const change of [{archived:true},{isAvailable:false}]) {
      const productId=makeProduct(), id=submitted(productId);
      const snapshot=db.prepare('SELECT * FROM order_items WHERE order_id=?').all(id);
      editProduct(company,productId,change,actor);
      assert.throws(() => confirmCompanyDraftOrder(company,id,actor,{version:1}), {statusCode:409});
      assert.deepEqual(db.prepare('SELECT * FROM order_items WHERE order_id=?').all(id),snapshot);
      assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(id).status,'draft');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM financial_entries WHERE order_id=?').get(id).n,0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE order_id=?').get(id).n,0);
      assert.equal(rejectCompanyOrder(company,id,actor,{version:1,reason:'Produto indisponível'}).officialStatus,'RECUSADO');
    }
    const productId=makeProduct(),id=submitted(productId);
    assert.equal(confirmCompanyDraftOrder(company,id,actor,{version:1}).status,'confirmed');
    editProduct(company,productId,{archived:true},actor);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(id).status,'confirmed');
  });
  await t.test('chat por atribuição: troca, histórico e imutabilidade',async()=>{
    const {deliveryChat}=await import('../src/delivery-chat.js');
    const courier=Number(db.prepare("INSERT INTO users(company_id,role,full_name,email,password_hash) VALUES(?,'courier','Moto','chat1@example.invalid','hash')").run(company).lastInsertRowid);
    const second=Number(db.prepare("INSERT INTO users(company_id,role,full_name,email,password_hash) VALUES(?,'courier','Moto 2','chat2@example.invalid','hash')").run(company).lastInsertRowid);
    for(const id of [courier,second])db.prepare("INSERT INTO couriers(user_id,vehicle_type) VALUES(?,'motorcycle')").run(id);
    const oid=Number(db.prepare("INSERT INTO orders(client_id,company_id,status,confirmed_at) VALUES(?,?,'confirmed',CURRENT_TIMESTAMP)").run(client,company).lastInsertRowid);
    const id=Number(db.prepare("INSERT INTO deliveries(order_id,status,courier_id) VALUES(?,'heading_to_pickup',?)").run(oid,courier).lastInsertRowid);
    const assignment=Number(db.prepare("INSERT INTO delivery_events(delivery_id,event_type,actor_user_id) VALUES(?,'delivery_accepted',?)").run(id,courier).lastInsertRowid);
    deliveryChat({id:client,role:'client'},id,{assignmentId:assignment,message:'Estou aguardando.'});
    const courierView=deliveryChat({id:courier,role:'courier'},id);
    assert.equal(courierView.messages.length,1);
    assert.equal(courierView.messages[0].senderName,'Fictício');
    assert.equal(courierView.messages[0].senderRole,'client');
    deliveryChat({id:courier,role:'courier'},id,{assignmentId:assignment,message:'Cheguei.'});
    const clientView=deliveryChat({id:client,role:'client'},id);
    assert.equal(clientView.messages[1].senderName,'Moto');
    assert.equal(clientView.messages[1].senderRole,'courier');
    assert.throws(()=>db.exec("UPDATE delivery_chat_messages SET content='alterada'"));
    db.prepare('UPDATE deliveries SET courier_id=? WHERE id=?').run(second,id);
    db.prepare("INSERT INTO delivery_events(delivery_id,event_type,actor_user_id) VALUES(?,'delivery_accepted',?)").run(id,second);
    assert.equal(deliveryChat({id:second,role:'courier'},id).messages.length,0);
    assert.equal(deliveryChat({id:client,role:'client'},id).messages.length,2);
    assert.throws(()=>deliveryChat({id:courier,role:'courier'},id),{statusCode:404});
    assert.throws(()=>deliveryChat({id:client,role:'client'},id,{assignmentId:assignment,message:'atrasada'}),{statusCode:409});
  });
  await t.test('migração repetida e integridade',async()=>{
    const rows=db.prepare('SELECT * FROM products').all();
    if (process.env.ERMES_DB_ENGINE === "mysql") {
      for (let pass=0; pass<2; pass++) {
        const { db: reopened } = await import(`../src/database.js?closure-reopen=${pass}`);
        try { assert.deepEqual(reopened.prepare('SELECT * FROM products').all(), rows); }
        finally { reopened.close(); }
      }
    } else {
      evolveClosureSchema(db);evolveClosureSchema(db);
    }
    assert.deepEqual(db.prepare('SELECT * FROM products').all(),rows);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    if (process.env.ERMES_DB_ENGINE === "mysql") return;
    const reopened = new DatabaseSync(process.env.ERMES_DB_PATH);
    try {
      assert.ok(reopened.prepare('SELECT 1 FROM draft_cancellations LIMIT 1').get());
      assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(),[]);
      assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    } finally { reopened.close(); }
  });
  await t.test('API de histórico cancelado isola proprietário e não expõe ações',async()=>{
    const other = Number(db.prepare("INSERT INTO users(role,full_name,email,password_hash) VALUES('client','Outro','other-closure@example.invalid','hash')").run().lastInsertRowid);
    const secondProduct = db.prepare('SELECT id FROM products WHERE archived_at IS NULL LIMIT 1').get().id;
    const created = createDraftOrder(client,{companyId:company,items:[{productId:secondProduct,quantity:1}],destination:{type:'manual',address}});
    const order = getDraftOrder(client,created.id);
    cancelDraft(client,created.id,{version:order.version,confirm:true});
    const {hashToken}=await import('../src/security.js');
    const cookie=(id)=>{const token=`closure-${id}`;
      db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+1 day'))").run(hashToken(token),id);
      return `ermes_session=${token}`;};
    const ownerCookie=cookie(client),otherCookie=cookie(other);
    const {server,startServer}=await import('../src/server.js');await startServer(0);
    try {
      const base=`http://127.0.0.1:${server.address().port}`;
      const get=(path,value)=>fetch(base+path,{headers:{Cookie:value}});
      const listing=await get('/api/client/orders/cancelled',ownerCookie);
      assert.equal(listing.status,200);
      assert.ok((await listing.json()).orders.some(({id})=>id===created.id));
      const detail=await get(`/api/client/orders/cancelled/${created.id}`,ownerCookie);
      assert.equal(detail.status,200);
      const {order:historical}=await detail.json();
      assert.equal(historical.officialStatus,'CANCELADO');assert.equal(historical.readOnly,true);
      assert.equal(historical.cancellation.version,order.version);
      assert.equal((await get(`/api/client/orders/cancelled/${created.id}`,otherCookie)).status,404);
      assert.equal((await get(`/api/client/orders/${created.id}`,ownerCookie)).status,409);
      const drafts=await get('/api/client/orders/drafts',ownerCookie);
      assert.ok(!(await drafts.json()).drafts.some(({id})=>id===created.id));
    }finally{await new Promise(resolve=>server.close(resolve));}
  });
  await t.test('arquivamento e confirmação concorrentes têm resultado serializável', async()=>{
    const productId=Number(db.prepare(`INSERT INTO products
      (company_id,name,price_cents,unit_weight_kg,is_available) VALUES (?,'Produto concorrente',1500,0.5,1)`)
      .run(company).lastInsertRowid);
    const orderId=Number(db.prepare(`INSERT INTO orders
      (client_id,company_id,status,destination_snapshot_json,recipient_snapshot_json,items_total_cents)
      VALUES (?,?,'draft',?,?,1500)`).run(client,company,JSON.stringify(address),
      JSON.stringify({type:'self',name:'Fictício'})).lastInsertRowid);
    db.prepare(`INSERT INTO order_items(order_id,product_id,quantity,unit_price_cents,unit_weight_kg,name_snapshot)
      VALUES (?,?,1,1500,0.5,'Produto concorrente')`).run(orderId,productId);
    db.prepare('INSERT INTO order_submissions(order_id,version,submitted_by_user_id) VALUES (?,1,?)')
      .run(orderId,client);
    const {hashToken}=await import('../src/security.js');
    const token='closure-company-race';
    db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+1 day'))")
      .run(hashToken(token),actor);
    const {server,startServer}=await import('../src/server.js');await startServer(0);
    try {
      const base=`http://127.0.0.1:${server.address().port}`;
      const headers={'Content-Type':'application/json',Cookie:`ermes_session=${token}`};
      const [archive,confirmation]=await Promise.all([
        fetch(`${base}/api/company/products/${productId}`,{method:'PATCH',headers,body:JSON.stringify({archived:true})}),
        fetch(`${base}/api/company/orders/${orderId}/confirm`,{method:'POST',headers,body:JSON.stringify({version:1})}),
      ]);
      assert.equal(archive.status,200);
      assert.ok([200,409].includes(confirmation.status));
      const status=db.prepare('SELECT status FROM orders WHERE id=?').get(orderId).status;
      assert.equal(status,confirmation.status===200?'confirmed':'draft');
      assert.ok(db.prepare('SELECT archived_at FROM products WHERE id=?').get(productId).archived_at);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM financial_entries WHERE order_id=?').get(orderId).n,0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE order_id=?').get(orderId).n,0);
      assert.equal((await fetch(`${base}/api/company/orders/${orderId}/confirm`,{
        method:'POST',headers,body:JSON.stringify({version:1}),
      })).status,confirmation.status===200?200:409);
    }finally{await new Promise(resolve=>server.close(resolve));}
  });
  await t.test('API rejeita datas impossíveis e veículo incompatível; acesso protegido',async()=>{
    const {server,startServer}=await import('../src/server.js');await startServer(0);
    try {
      const base=`http://127.0.0.1:${server.address().port}`;
      const send=(path,body,cookie)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
      for(const birthDate of ['2026-02-30','9999-99-99']) assert.equal((await send('/api/auth/register/client',{fullName:'Fictício',email:'invalid-date@example.invalid',birthDate,password:'Example123!'})).status,400);
      const login=await send('/api/auth/login',{email:'empresa@ermes.local',password:'Ermes123!'});const cookie=login.headers.get('set-cookie').split(';')[0];
      assert.equal((await send('/api/company/couriers',{fullName:'Fictício',email:'moto@example.invalid',cpf:'52998224725',phone:'11999999999',vehicleType:'car',password:'Example123!'},cookie)).status,400);
      assert.equal((await send('/api/client/location-address',{latitude:1,longitude:1})).status,401);
      assert.equal((await send('/api/client/location-address',{latitude:1,longitude:1},cookie)).status,403);
    }finally{await new Promise(resolve=>server.close(resolve));}
  });
  db.close();
});
