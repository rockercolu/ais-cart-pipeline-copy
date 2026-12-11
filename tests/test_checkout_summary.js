'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
// Run the actual pure rendering helpers without booting the account page.
const script = fs.readFileSync('pilot.js','utf8');
const context = vm.createContext({});
vm.runInContext(script.slice(script.indexOf('const esc='),script.indexOf('let setup=')) +
  script.slice(script.indexOf('function readableFact('),script.indexOf('function render(result)')),context);
const f = value => ({status:'observed',value,evidence:value});
const full = {verdict:{decision:'WAIT'},facts:{line_items:[{name:f('Starter'),line_total:f('$40'),term:f('per month, billed annually')}],total_due_now:{status:'unknown',value:null}}};
context.result=full;
let html=vm.runInContext('checkoutSummary(result)',context);
assert.match(html,/What we could read/);
assert.match(html,/\$40/);
assert.match(html,/per month, billed annually/);
assert.match(html,/not a confirmed checkout total/);
assert.match(html,/final checkout total/);
assert.doesNotMatch(html,/\$480/,'UI never manufactures annual totals');
context.result={verdict:{decision:'WAIT'},facts:{line_items:[],uncertainty_flags:['text_cut_off']}};
html=vm.runInContext('checkoutSummary(result)',context);
assert.match(html,/Capture the price and billing terms together/);
assert.match(html,/small print is readable/);
assert.doesNotMatch(html,/What we could read|\$40/,'no previous image price leaks into a cropped result');
context.result={...full,facts:{line_items:[{name:f('<img src=x onerror=alert(1)>'),line_total:f('$40'),term:f('<script>bad</script>')} ]}};
html=vm.runInContext('checkoutSummary(result)',context);
assert.doesNotMatch(html,/<img|<script>/,'model text is escaped');
context.result={...full,facts:{line_items:[{name:f('Hidden'),line_total:{status:'unknown',value:'$999'},term:{status:'unknown',value:null}}]}};
assert.doesNotMatch(vm.runInContext('checkoutSummary(result)',context),/999/,'unknown values never presented as readable facts');
const page=fs.readFileSync('pilot.html','utf8');
assert.match(page,/including WAIT/);
assert.match(page,/aria-describedby="checkCreditPolicy"/);
assert.match(page,/A new photo uses another credit/);

assert.equal(vm.runInContext("purchaseInstruction('total_due_now')",context),'Show the final checkout total, including any taxes and fees.');
assert.equal(vm.runInContext("purchaseInstruction('Ask the seller about the discount')",context),'Ask the seller about the discount');
context.result={...full,facts:{...full.facts,renewal_terms:f('billed annually')},checks:{math:[{check:'renewal price stated for a recurring or multi-year charge',ok:false}]}};
assert.match(vm.runInContext('checkoutSummary(result)',context),/show the renewal price/,'known cadence without a renewal amount still needs renewal-price guidance');

console.log('Checkout summary: readable evidence, missing-price guidance, escaping and credit policy passed');
