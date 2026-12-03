import test from 'node:test';import assert from 'node:assert/strict';
import {bindPostalLookup} from '../public/js/postal-lookup.js';
test('CEP sucessivo: preserva durante falha e descarta resposta antiga',async()=>{
  class Element {value='';listeners={};readOnly=false;addEventListener(name,fn){this.listeners[name]=fn;}dispatchEvent(event){this.listeners[event.type]?.(event);}after(...nodes){this.nodes=nodes;}setAttribute(){}}
  const previous=globalThis.document;globalThis.document={createElement:()=>new Element()};
  try {
    const fields=Object.fromEntries(['postalCode','street','number','complement','neighborhood','city','state'].map(n=>[n,new Element()]));
    Object.assign(fields.postalCode,{value:'01001000'});fields.street.value='Antiga';fields.number.value='8';fields.complement.value='Apto';
    let resolve;const api=()=>new Promise(r=>{resolve=r;});bindPostalLookup({elements:fields},{api});
    const button=fields.postalCode.nodes[0];
    fields.postalCode.value='02002000';const pending=button.listeners.click();
    assert.equal(fields.number.value,'8');
    resolve({address:{street:'Nova',city:'Cidade',state:'SP',neighborhood:'Bairro'}});await pending;
    assert.equal(fields.street.value,'Nova');assert.equal(fields.number.value,'');assert.equal(fields.complement.value,'');
    const stale=button.listeners.click();fields.postalCode.value='03003000';fields.postalCode.dispatchEvent(new Event('input'));
    resolve({address:{street:'Obsoleta'}});await stale;assert.equal(fields.street.value,'Nova');
  } finally {globalThis.document=previous;}
});
