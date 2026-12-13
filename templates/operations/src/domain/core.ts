import { commandTypes } from './contract.ts';
import type { OperationsState, User, Role, Condition, StockLine, StateSnapshot, Mutation, Document, ReturnRecord } from './contract.ts';
export class DomainError extends Error { status: number; code: string; details?: unknown; constructor(status: number, code: string, message: string, details?: unknown) { super(message); this.status=status;this.code=code;this.details=details; } }
export function fail(code: string, message: string, details?: unknown): never { throw new DomainError(code === 'FORBIDDEN' ? 403 : code === 'UNAUTHENTICATED' ? 401 : code === 'RATE_LIMIT' ? 429 : code === 'NOT_FOUND' || code === 'COMMAND_UNKNOWN' ? 404 : 409, code, message, details); }
export function check(value: unknown, code: string, message: string, details?: unknown): asserts value { if (!value) fail(code, message, details); }
export function safeKeys(value: unknown): void {
 if (!value || typeof value !== 'object') return;
 for (const key of Object.keys(value)) { check(!['__proto__','prototype','constructor'].includes(key)&&!key.includes('\u0000'),'INVALID_ID','Reserved object key'); safeKeys((value as Record<string,unknown>)[key]); }
}
export function record(value: unknown): Record<string, unknown> { check(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_INPUT','Expected an object'); return value as Record<string, unknown>; }
export function str(value: unknown, label = 'value'): string { check(typeof value === 'string' && value.trim().length > 0 && value.length <= 1000,'INVALID_INPUT',`${label} is required`); return value.trim(); }
export function num(value: unknown, min = 0, integer = true): number { check(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12 && value >= min && (!integer || Number.isSafeInteger(value)), 'INVALID_NUMBER','Invalid numeric value'); return value; }
export function list(value: unknown): Record<string, unknown>[] { check(Array.isArray(value) && value.length > 0 && value.length <= 500,'INVALID_LINES','Provide 1–500 rows'); return value.map(record); }
export function instant(value: unknown): string { const t = str(value); check(Number.isFinite(Date.parse(t)), 'INVALID_DATE','Invalid date'); return new Date(t).toISOString(); }
export function canonical(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`; return JSON.stringify(value) ?? 'null'; }
export function owner(u: User): boolean { return u.active && u.assignments.some(a => a.role === 'owner' && a.locationIds.includes('*')); }
export function can(u: User, role: Role, locationId: string): boolean { return owner(u) || u.active && u.assignments.some(a => a.role === role && (a.locationIds.includes('*') || locationId !== '*' && a.locationIds.includes(locationId))); }
export function requireRole(u: User, role: Role, locationId: string) { check(can(u,role,locationId),'FORBIDDEN',`Requires ${role} permission at this location`); }
export function currentUser(s: OperationsState, id: string): User { const u = s.users.find(x => x.id === id && x.businessId === s.businessId && x.active); check(u,'UNAUTHENTICATED','Active account required'); return u; }
export function location(s: OperationsState, id: string) { const l = s.locations.find(x => x.id === id && x.active); check(l,'LOCATION_UNAVAILABLE','Active location required'); return l; }
export function product(s: OperationsState, id: string) { const p = s.products.find(x => x.id === id && x.active); check(p,'PRODUCT_UNAVAILABLE','Active SKU required'); return p; }
export function stock(s: OperationsState, locationId: string, productId: string, condition: Condition | 'transit' = 'sellable', cutoff?: string) { return s.mutations.filter(m => m.locationId === locationId && m.productId === productId && m.condition === condition && (!cutoff || m.recordedAt <= cutoff)).reduce((a,m) => a+m.quantity,0); }
/** Ephemeral aggregate for one immutable snapshot; never cache across commands. */
export function stockLookup(mutations: readonly Mutation[]) {
 const totals=new Map<string,Map<string,Map<string,number>>>();
 for(const m of mutations){
  let byProduct=totals.get(m.locationId);
  if(!byProduct){byProduct=new Map();totals.set(m.locationId,byProduct);}
  let byCond=byProduct.get(m.productId);
  if(!byCond){byCond=new Map();byProduct.set(m.productId,byCond);}
  byCond.set(m.condition,(byCond.get(m.condition)??0)+m.quantity);
 }
 return (locationId:string,productId:string,condition:Condition|'transit'='sellable')=>totals.get(locationId)?.get(productId)?.get(condition)??0;
}
export function normalizeLine(s: OperationsState, raw: Record<string, unknown>): StockLine & {unit: string; factor: number; baseQuantity: number; condition: Condition} { const p = product(s,str(raw.productId)); const unit = raw.unit ? str(raw.unit) : p.baseUnit; const factor = Object.hasOwn(p.units,unit) ? p.units[unit] : undefined; check(typeof factor === 'number' && Number.isFinite(factor) && factor > 0,'UNIT_INVALID','Missing positive unit conversion'); const quantity = num(raw.quantity,Number.MIN_VALUE,false); const baseQuantity = quantity*factor; check(Number.isFinite(baseQuantity) && (p.fractional || Number.isSafeInteger(baseQuantity)), 'FRACTION_INVALID','Quantity violates base unit precision'); const condition = raw.condition ?? 'sellable'; check(condition === 'sellable' || condition === 'held','CONDITION_INVALID','Invalid stock condition'); return {productId:p.id,quantity,unit,factor,baseQuantity,condition}; }
export function assertIntegrity(s: OperationsState) {
 safeKeys(s);
 const quantityAt=stockLookup(s.mutations);
 const collections=['locations','products','users','transfers','mutations','documents','audit','prices','promotions','profiles','sales','payments','returns','shifts','cashEntries','counts'] as const;
 for(const key of collections){check(Array.isArray(s[key]),'STATE_INVALID',`Missing ${key}`);const ids=s[key].map(x=>str(x.id));check(new Set(ids).size===ids.length,'DUPLICATE_ENTITY',`Duplicate ${key} identity`);}
 check(s.schemaVersion===1&&Number.isSafeInteger(s.revision)&&s.revision>=0&&typeof s.modules.pos==='boolean'&&typeof s.modules.commercial==='boolean'&&(!s.modules.commercial||s.modules.pos),'STATE_INVALID','Invalid state metadata');
 const locationIds=new Set(s.locations.map(x=>x.id));
 const productById=new Map(s.products.map(x=>[x.id,x]));
 const userIds=new Set(s.users.map(x=>x.id));
 const docById=new Map(s.documents.map(x=>[x.id,x]));
 const transferProducts=new Map(s.transfers.map(t=>[t.id,new Set(t.lines.map(l=>l.productId))]));
 const paymentById=new Map(s.payments.map(x=>[x.id,x]));
 const saleById=new Map(s.sales.map(x=>[x.id,x]));
 const mutationIds=new Set(s.mutations.map(x=>x.id));
 const shiftById=new Map(s.shifts.map(x=>[x.id,x]));
 const countIds=new Set(s.counts.map(x=>x.id));
 const mutationsByDoc=new Map<string,Mutation[]>();
 for(const m of s.mutations){let list=mutationsByDoc.get(m.documentId);if(!list){list=[];mutationsByDoc.set(m.documentId,list);}list.push(m);}
 const returnsBySale=new Map<string,ReturnRecord[]>();
 const refundAmountByPayment=new Map<string,number>();
 for(const r of s.returns){if(r.saleId){let list=returnsBySale.get(r.saleId);if(!list){list=[];returnsBySale.set(r.saleId,list);}list.push(r);}refundAmountByPayment.set(r.paymentId,(refundAmountByPayment.get(r.paymentId)??0)+r.amount);}
 const doc=(id:string)=>{const d=docById.get(id);check(d,'SOURCE_INVALID','Missing source document');return d;};
 for(const d of s.documents){check(userIds.has(d.actorId)&&Array.isArray(d.locationIds)&&d.locationIds.every(l=>locationIds.has(l)),'SOURCE_INVALID','Document actor or scope missing');instant(d.recordedAt);instant(d.occurredAt);if(d.sourceId){const sp=paymentById.get(d.sourceId);check(docById.has(d.sourceId)||(!!sp&&(docById.has(sp.id)||!!sp.saleId&&docById.has(sp.saleId))),'SOURCE_INVALID','Missing source evidence');}}
 for(const u of s.users){check(Array.isArray(u.assignments),'STATE_INVALID','Missing role assignments');for(const a of u.assignments)check(['owner','inventory','receiver','cashier','pricing','auditor'].includes(a.role)&&Array.isArray(a.locationIds)&&a.locationIds.length&&a.locationIds.every(l=>l==='*'||locationIds.has(l))&&(a.role!=='owner'||a.locationIds.includes('*')),'STATE_INVALID','Invalid role or scope');}
 for(const profile of s.profiles){check(profile.locationId==='*'||locationIds.has(profile.locationId),'SOURCE_INVALID','Profile location missing');check(!s.profiles.some(p=>p.id!==profile.id&&p.locationId===profile.locationId&&(p.startsAt??'0000')<(profile.endsAt??'9999')&&(profile.startsAt??'0000')<(p.endsAt??'9999')),'PROFILE_DUPLICATE','Conflicting profiles');}
 for(const p of s.products){const units=record(p.units);check(Object.hasOwn(units,p.baseUnit)&&units[p.baseUnit]===1,'UNIT_INVALID','Invalid base conversion');for(const v of Object.values(units))num(v,Number.MIN_VALUE,false);}
 for(const m of s.mutations){const d=doc(m.documentId),pr=productById.get(m.productId);check(pr&&userIds.has(m.actorId)&&d.actorId===m.actorId&&d.recordedAt===m.recordedAt,'SOURCE_INVALID','Mutation source mismatch');check(['sellable','held','transit'].includes(m.condition),'CONDITION_INVALID','Invalid mutation condition');check(m.condition==='transit'?(transferProducts.get(m.locationId)?.has(m.productId)??false):locationIds.has(m.locationId),'SOURCE_INVALID','Mutation stock container missing');num(m.quantity,-1e12,false);num(m.factor,Number.MIN_VALUE,false);check(pr.fractional||Number.isSafeInteger(m.quantity),'FRACTION_INVALID','Invalid base quantity');if(m.correctionOf)check(mutationIds.has(m.correctionOf)||countIds.has(m.correctionOf),'SOURCE_INVALID','Missing correction source');}
 for(const t of s.transfers){doc(t.id);check(locationIds.has(t.fromId)&&locationIds.has(t.toId)&&t.fromId!==t.toId,'SOURCE_INVALID','Invalid shipment endpoints');check(new Set(t.lines.map(l=>l.productId)).size===t.lines.length,'DUPLICATE_SKU','Duplicate shipment SKU');for(const l of t.lines){check(productById.has(l.productId),'SOURCE_INVALID','Shipment SKU missing');for(const k of ['sent','received','held','returned','lost'] as const)num(l[k],0,false);}}
 for(const pay of s.payments){num(pay.amount);const sh=shiftById.get(pay.shiftId);check(locationIds.has(pay.locationId)&&!!sh&&sh.locationId===pay.locationId,'SOURCE_INVALID','Payment shift missing');if(pay.saleId){const sale=saleById.get(pay.saleId);check(!!sale&&sale.paymentId===pay.id,'SOURCE_INVALID','Payment sale missing');}}
 for(const sale of s.sales){check(canonical(doc(sale.id).data.quote)===canonical(sale.quote),'SOURCE_INVALID','Sale quote differs from immutable receipt');
 const keys=['gross','discount','net','taxBase','tax','service','serviceTax','total'] as const;
 for(const key of keys){num(sale.quote[key]);check(sale.quote.lines.reduce((n,l)=>n+l[key],0)===sale.quote[key],'MONEY_INVALID','Sale component totals mismatch');}
 const saleQtyByProduct=new Map<string,number>();
 for(const line of sale.quote.lines){check(productById.has(line.productId)&&line.quantity>0&&line.factor>0&&line.baseQuantity===line.quantity*line.factor,'SOURCE_INVALID','Invalid sale SKU or conversion');for(const key of keys)num(line[key]);check(line.gross-line.discount===line.net&&line.total===line.net+line.service+line.serviceTax+(sale.quote.profile.taxInclusive?0:line.tax),'MONEY_INVALID','Sale allocation does not reconcile');saleQtyByProduct.set(line.productId,(saleQtyByProduct.get(line.productId)??0)+line.baseQuantity);}
 const saleMutations=mutationsByDoc.get(sale.id)??[];
 for(const [productId,expectedQty] of saleQtyByProduct)check(saleMutations.filter(m=>m.productId===productId&&m.locationId===sale.locationId&&m.condition==='sellable').reduce((n,m)=>n+m.quantity,0)===-expectedQty,'SOURCE_INVALID','Sale ledger quantity mismatch');
 const pay=paymentById.get(sale.paymentId);check(pay&&pay.saleId===sale.id&&pay.locationId===sale.locationId&&pay.shiftId===sale.shiftId,'SOURCE_INVALID','Sale payment mismatch');check(pay.status==='confirmed'||pay.status==='not_required'&&sale.quote.total===0,'PAYMENT_UNCONFIRMED','Sale lacks confirmed payment');check(Number.isSafeInteger(sale.quote.total)&&sale.quote.total>=0&&sale.quote.lines.reduce((n,l)=>n+l.total,0)===sale.quote.total,'MONEY_INVALID','Sale line totals mismatch');check(sale.tendered===pay.amount&&sale.change===pay.amount-sale.quote.total&&sale.change>=0,'MONEY_INVALID','Sale money mismatch');}
 for(const r of s.returns){doc(r.id);num(r.amount);const pay=paymentById.get(r.paymentId);check(pay&&pay.locationId===r.locationId,'SOURCE_INVALID','Refund payment missing');if(r.saleId){const sale=saleById.get(r.saleId);check(!!sale&&sale.paymentId===pay.id,'SOURCE_INVALID','Return sale mismatch');}check(!r.lines.length||!!r.saleId,'SOURCE_INVALID','Goods return requires a sale');}
 for(const sale of s.sales){const saleReturns=returnsBySale.get(sale.id)??[];const returnedByLine=new Map<number,number>();for(const r of saleReturns)for(const l of r.lines)returnedByLine.set(l.lineIndex,(returnedByLine.get(l.lineIndex)??0)+l.quantity);for(const [i,line] of sale.quote.lines.entries())check((returnedByLine.get(i)??0)<=line.quantity,'RETURN_EXCESS','Returned quantity exceeds sale');check((refundAmountByPayment.get(sale.paymentId)??0)<=sale.quote.total,'REFUND_EXCESS','Refund exceeds bill');}
 for(const sh of s.shifts){check(locationIds.has(sh.locationId)&&userIds.has(sh.actorId),'SOURCE_INVALID','Shift scope missing');num(sh.openingCash);if(sh.closedAt)check(Number.isSafeInteger(sh.expectedCash)&&Number.isSafeInteger(sh.countedCash)&&sh.variance===sh.countedCash!-sh.expectedCash!,'MONEY_INVALID','Invalid frozen shift totals');}
 for(const entry of s.cashEntries){doc(entry.id);check(shiftById.has(entry.shiftId),'SOURCE_INVALID','Cash shift missing');num(entry.amount,-1e12);}
 for(const c of s.counts)check(locationIds.has(c.locationId)&&productById.has(c.productId),'SOURCE_INVALID','Count source missing');
 for(const a of s.audit)check(userIds.has(a.actorId)&&(a.type.startsWith('session.')||a.type==='backup.restore'||docById.has(a.documentId)),'SOURCE_INVALID','Audit source missing');

 for(const m of s.mutations){if(m.condition!=='sellable')check(quantityAt(m.locationId,m.productId,m.condition)>=0,'NEGATIVE_PROTECTED_STOCK','Held or transit cannot be negative');}
 for(const t of s.transfers) for(const l of t.lines) check(l.sent === l.received+l.held+l.returned+l.lost+quantityAt(t.id,l.productId,'transit'),'TRANSFER_IMBALANCE','Shipment does not reconcile');
 for(const p of s.payments) check((refundAmountByPayment.get(p.id)??0) <= p.amount,'REFUND_EXCESS','Refund exceeds actual payment');
 check(s.users.every(u=>u.businessId===s.businessId),'BUSINESS_MISMATCH','Cross-business account in installation');
 check(s.users.some(owner),'LAST_OWNER','At least one active business owner required');
}
function isDocumentVisible(u: User, d: Document): boolean {
 if(owner(u))return true;
 const visible=(l:string)=>u.assignments.some(a=>a.locationIds.includes('*')||a.locationIds.includes(l));
 const report=(l:string)=>can(u,'auditor',l)||can(u,'inventory',l)||can(u,'receiver',l);
 const own=(actorId:string,l:string)=>visible(l)&&(can(u,'auditor',l)||actorId===u.id);
 const financial=/^(sale\.|payment\.|shift\.|return\.|cart\.)/.test(d.type);
 return d.locationIds.some(l=>visible(l)&&(financial?own(d.actorId,l):(report(l)||d.actorId===u.id)));
}
export function visibleDocuments(s: OperationsState, userId: string): Document[] {
 const u=currentUser(s,userId);
 return s.documents.filter(d=>isDocumentVisible(u,d));
}
export function visibleDocument(s: OperationsState, userId: string, id: string): Document | undefined {
 const u=currentUser(s,userId);
 const d=s.documents.find(x=>x.id===id);
 return d&&isDocumentVisible(u,d)?d:undefined;
}
export function snapshot(s: OperationsState, userId: string): StateSnapshot {
 const quantityAt=stockLookup(s.mutations);
 const u = currentUser(s,userId); const isOwner=owner(u);
 const visible = (l: string) => isOwner || u.assignments.some(a=>a.locationIds.includes('*') || a.locationIds.includes(l));
 const report = (l: string) => isOwner || can(u,'auditor',l) || can(u,'inventory',l) || can(u,'receiver',l);
 const transfers = s.transfers.filter(t=>visible(t.fromId)||visible(t.toId)); const transferIds = new Set(transfers.map(t=>t.id));
 const own = (actorId: string, l: string)=>visible(l) && (isOwner||can(u,'auditor',l)||actorId===u.id);
 const documents = s.documents.filter(d=>isDocumentVisible(u,d));
 const balances = s.locations.filter(l=>visible(l.id)).flatMap(l=>s.products.map(p=>{const sellable=quantityAt(l.id,p.id);return {locationId:l.id,productId:p.id,sellable,held:quantityAt(l.id,p.id,'held'),transit:0,negative:sellable<0};}));
 const exceptions: StateSnapshot['exceptions'] = balances.filter(b=>b.negative).map(b=>({type:'negative',documentId:'',locationId:b.locationId,productId:b.productId,quantity:b.sellable}));
 for(const t of transfers)for(const f of t.findings??[])if(!f.resolvedBy)exceptions.push({type:'finding',documentId:f.id,locationId:t.toId,productId:f.productId,quantity:f.quantity});
 for(const t of transfers) for(const l of t.lines) { const q=quantityAt(t.id,l.productId,'transit'); if(q>0) exceptions.push({type:t.status==='discrepancy'?'discrepancy':t.status==='arrived'?'awaiting_receipt':'in_transit',documentId:t.id,locationId:t.toId,productId:l.productId,quantity:q}); }
 const resolvedRequests = new Set<string>();
 const referencedSources = new Set<string>();
 for(const d of s.documents){if(d.sourceId){if(d.type==='sale.return')resolvedRequests.add(d.sourceId);if(d.sourceId!==d.id)referencedSources.add(d.sourceId);}}
 const maxReturnBySale = new Map<string,string>();
 for(const r of s.returns){if(r.saleId){const prev=maxReturnBySale.get(r.saleId);if(!prev||r.recordedAt>prev)maxReturnBySale.set(r.saleId,r.recordedAt);}}
 for(const d of documents){if((d.type==='return.request'||d.type==='stock.propose'||d.type==='master.propose')&&!resolvedRequests.has(d.id)&&!referencedSources.has(d.id)&&!(d.type==='return.request'&&d.sourceId&&(maxReturnBySale.get(d.sourceId)??'')>=d.recordedAt)) exceptions.push({type:'approval',documentId:d.id,locationId:d.locationIds[0]});}
 const saleActorById=new Map(s.sales.map(sale=>[sale.id,sale.actorId]));
 const shiftActorById=new Map(s.shifts.map(sh=>[sh.id,sh.actorId]));
 const ownShiftIds=new Set(s.shifts.filter(sh=>own(sh.actorId,sh.locationId)).map(sh=>sh.id));
 return structuredClone({...s,viewerId:u.id,transferDestinations:isOwner||u.assignments.some(a=>a.role==='inventory')?s.locations.filter(l=>l.active).map(({id,name,city,kind,active})=>({id,name,city,kind,active})):[], locations:s.locations.filter(l=>visible(l.id)), users:isOwner?s.users:[u], transfers, balances, exceptions,
 mutations:s.mutations.filter(m=>visible(m.locationId) || m.condition==='transit' && transferIds.has(m.locationId)), documents,
 audit:s.audit.filter(a=>isOwner||a.locationIds.some(l=>visible(l)&&(can(u,'auditor',l)||a.actorId===u.id))),
 sales:s.sales.filter(x=>own(x.actorId,x.locationId)), payments:s.payments.filter(x=>own(x.actorId,x.locationId)), returns:s.returns.filter(x=>own(x.actorId,x.locationId)||visible(x.locationId)&&((x.saleId&&saleActorById.get(x.saleId)===u.id)||(x.shiftId&&shiftActorById.get(x.shiftId)===u.id))), shifts:s.shifts.filter(x=>own(x.actorId,x.locationId)), cashEntries:s.cashEntries.filter(x=>ownShiftIds.has(x.shiftId)), counts:s.counts.filter(x=>report(x.locationId)), prices:s.prices.filter(x=>x.locationId==='*'||visible(x.locationId)), promotions:s.promotions.filter(x=>x.locationIds.includes('*')||x.locationIds.some(visible)), profiles:s.profiles.filter(x=>x.locationId==='*'||visible(x.locationId))});
}

/** A signed envelope is not sufficient: journal results must refer to committed evidence. */
export function validateJournal(s: OperationsState, rows: unknown[]): void {
 const seen=new Set<string>(),docById=new Map(s.documents.map(d=>[d.id,d])),journalDocIds=new Set<string>();
 const parseJson=(text:unknown)=>{try{return JSON.parse(String(text));}catch{check(false,'BACKUP_INVALID','Invalid journal JSON');}};
 for(const raw of rows){const row=record(raw),id=str(row.id);check(!seen.has(id),'BACKUP_INVALID','Duplicate journal identity');seen.add(id);const command=record(parseJson(row.fingerprint)),result=record(parseJson(row.result_json));safeKeys(command);check(command.id===id&&commandTypes.includes(command.type as typeof commandTypes[number])&&canonical(command)===row.fingerprint,'BACKUP_INVALID','Invalid command fingerprint');const d=docById.get(String(result.documentId));check(d&&d.actorId===row.actor_id&&d.type===command.type&&result.commandId===id&&Number.isSafeInteger(result.revision)&&Number(result.revision)<=s.revision,'BACKUP_INVALID','Journal result does not match evidence');journalDocIds.add(d.id);const resultData=record(result.data);for(const key of Object.keys(resultData))check(canonical(resultData[key])===canonical(d.data[key]),'BACKUP_INVALID','Journal output does not match evidence');const payload=record(command.payload);for(const key of Object.keys(payload))check(canonical((d.input??d.data)[key])===canonical(payload[key]),'BACKUP_INVALID','Journal payload does not match evidence');}
 for(const d of s.documents)if(commandTypes.includes(d.type as typeof commandTypes[number])&&!d.id.startsWith('seed-'))check(journalDocIds.has(d.id),'BACKUP_INVALID','Committed document missing journal');
}
