import test from 'node:test';import assert from 'node:assert/strict';
import {reverseClientAddress} from '../src/freight-providers.js';
test('reversa assistiva não confirma coordenadas e valida entrada sem rede real',async()=>{
  const old=process.env.GEOAPIFY_API_KEY;process.env.GEOAPIFY_API_KEY='simulated-only';
  try {
    const result=await reverseClientAddress(-23.55,-46.63,{fetchImpl:async()=>({ok:true,json:async()=>({results:[{country_code:'br',postcode:'01001-000',street:'Praça da Sé',city:'São Paulo',state_code:'SP'}]})})});
    assert.equal(result.postalCode,'01001000');assert.equal(result.number,'');assert.equal('latitude' in result,false);assert.equal('token' in result,false);
    await assert.rejects(reverseClientAddress(100,0),/Coordenadas/);
    await assert.rejects(reverseClientAddress(1,2,{fetchImpl:async()=>({ok:true,json:async()=>({results:[]})})}),/Preencha manualmente/);
  }finally{if(old===undefined)delete process.env.GEOAPIFY_API_KEY;else process.env.GEOAPIFY_API_KEY=old;}
});
