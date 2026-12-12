'use strict';
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const script=fs.readFileSync('pilot.js','utf8');
const ctx=vm.createContext({});
vm.runInContext(script.slice(script.indexOf('const esc='),script.indexOf('let setup='))+script.slice(script.indexOf('function decisionThreadHtml('),script.indexOf('function renderDecisionThread(')),ctx);
const draw=value=>{ctx.j=value;return vm.runInContext('decisionThreadHtml(j)',ctx);};
const header={verdict:'WAIT',created_at:'2026-12-11T12:00:00Z'};
const untouched=draw({header,current:{intention_silent:true,action_silent:true,task_result_silent:true},entries:[]});
assert.match(untouched,/Intention not recorded/);assert.match(untouched,/Action not recorded/);assert.match(untouched,/Task result not recorded/);assert.doesNotMatch(untouched,/Took no action/);
const journal={header,current:{intention_silent:false,action_silent:false,task_result_silent:true},entries:[
 {id:'i',kind:'intention',value:'plan_to_buy',created_at:'2026-12-11T12:01:00Z'},
 {id:'a',kind:'action',value:'used_owned',created_at:'2026-12-12T12:00:00Z'},
 {id:'b',kind:'action',value:'bought_other',created_at:'2026-12-12T12:05:00Z'},
]};
const snapshot=JSON.stringify(journal),html=draw(journal);
assert.match(html,/Planned to buy/);assert.match(html,/Used an owned tool/);assert.match(html,/Bought something else/);assert.match(html,/Task result not recorded/);assert.doesNotMatch(html,/Task done/);assert.ok(html.indexOf('Used an owned tool')<html.indexOf('Bought something else'));assert.equal(JSON.stringify(journal),snapshot);
const revised=draw({...journal,entries:[...journal.entries,{id:'c',kind:'action',value:'no_action',supersedes:'b',created_at:'2026-12-12T13:00:00Z'}]});
assert.match(revised,/Later revised; original kept/);assert.match(revised,/Took no action/);assert.match(revised,/Reported by you/);
const unsafe=draw({header:{verdict:'<script>bad</script>'},entries:[{id:'x',kind:'action',value:'<img onerror=x>',created_at:'invalid'}]});
assert.doesNotMatch(unsafe,/<script>|<img/);assert.match(unsafe,/&lt;script&gt;/);assert.match(unsafe,/Date not recorded/);
console.log('PASS readable thread: silence vs no action, plan vs purchase, action sequence, unknown task, corrections, dates and escaping');
