import {readFileSync} from 'node:fs';
export type DocumentType='invoice'|'lease'|'market_report';
export type FieldType='string'|'date'|'money'|'percent'|'number';
export type Field={field:string,type:FieldType};
export const fields=JSON.parse(readFileSync(new URL('../../fixtures/expected-fields.json',import.meta.url),'utf8')) as Record<DocumentType,Field[]>;
// Values remain strings: decimal money is never represented by floating point.
export function normalizeValue(type:FieldType, input:string):string|null {
  const v=input.trim();
  if(!v || v.length>500) return null;
  if(type==='string') return v;
  if(type==='date') {
    if(!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    const d=new Date(v+'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10)===v?v:null;
  }
  if(type==='money') return /^[A-Z]{3} -?\d+\.\d{2}$/.test(v)?v:null;
  if(type==='number') return /^-?\d+(\.\d+)?$/.test(v)?v:null;
  return /^-?\d+(\.\d+)?%$/.test(v)?v:null;
}
export type LlmOutput={fields:{field:string,value:string|null,evidence:string|null,reason:string|null}[]};
export type Candidate={field:string,field_type:FieldType,extracted_value:string|null,evidence:string|null,gap_reason:string|null};
export function validateFields(expected:Field[], output:LlmOutput, text:string):Candidate[]{
  return expected.map(({field,type})=>{
    const gap=(reason:string):Candidate=>({field,field_type:type,extracted_value:null,evidence:null,gap_reason:reason});
    const matches=output.fields.filter(x=>x.field===field);
    if(matches.length!==1) return gap(matches.length?'Duplicate field in response':'Field omitted by model');
    const item=matches[0];
    if(item.value===null) return gap(item.reason?.trim().slice(0,500)||'Field not found');
    if(!item.evidence?.trim()||!text.includes(item.evidence)) return gap('Evidence not found verbatim in this version');
    const value=normalizeValue(type,item.value);
    if(value===null) return gap('Value does not match expected type');
    return {field,field_type:type,extracted_value:value,evidence:item.evidence,gap_reason:null};
  });
}
export function normalizeEvidence(s:string){return s.normalize('NFC').replace(/\s+/gu,' ').trim();}
export function sameEvidence(a:string|null,b:string|null){return Boolean(a&&b&&normalizeEvidence(a)===normalizeEvidence(b));}
