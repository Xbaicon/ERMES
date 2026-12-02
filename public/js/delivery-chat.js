export function mountDeliveryChat(container,{api,role,deliveryId,escapeHtml}) {
  let disposed=false,chat,timer;
  container.innerHTML='<h4>Conversa da Entrega</h4><div data-messages></div><form><label>Mensagem<textarea name="message" maxlength="2000" required></textarea></label><button>Enviar</button><button type="button" data-preset>Estou no local.</button></form><p role="status"></p>';
  const form=container.querySelector('form'),status=container.querySelector('[role="status"]');
  const path=`/api/${role}/deliveries/${deliveryId}/chat`;
  const render=result=>{
    if(disposed)return; chat=result.chat;
    container.querySelector('[data-messages]').innerHTML=chat.messages.map(m=>`<p><small>Atribuição #${m.assignmentId} · ${escapeHtml(m.sentAt)}</small><br>${escapeHtml(m.message)}</p>`).join('');
    form.hidden=chat.readOnly;
  };
  async function poll(){try{render(await api(path));}catch(error){if(!disposed){container.querySelector('[data-messages]').replaceChildren();form.hidden=true;status.textContent=error.message;}}finally{if(!disposed)timer=setTimeout(poll,5000);}}
  form.addEventListener('submit',async event=>{event.preventDefault();if(!chat||chat.readOnly)return;const button=form.querySelector('button');button.disabled=true;try{render(await api(path,{method:'POST',body:JSON.stringify({message:form.elements.message.value,assignmentId:chat.assignmentId})}));if(!disposed)form.reset();}catch(error){if(!disposed)status.textContent=error.message;}finally{button.disabled=false;}});
  container.querySelector('[data-preset]').addEventListener('click',()=>{form.elements.message.value='Estou no local.';});
  const dispose=()=>{disposed=true;clearTimeout(timer);container.replaceChildren();document.removeEventListener('ermes:logout',dispose);};
  document.addEventListener('ermes:logout',dispose);poll();return dispose;
}
