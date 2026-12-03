import { describe, it, expect } from 'vitest';
import { validateTenantConfig } from './validate-config.mjs';

const sample = {tenantId:'demo-gym',brandName:'Demo Gym',appOrigin:'https://app.demo.example',backendOrigin:'https://api.demo.example',supportEmail:'support@demo.example',ownerApprovalRef:'approved-example'};
describe('independent tenant metadata preflight', () => {
  it('accepts independent configuration without secrets', () => {
    expect(validateTenantConfig(sample)).toEqual(sample);
  });
  it('rejects the existing Production and QA infrastructure', () => {
    for (const url of ['https://rugwzvztweiffprkxfdc.supabase.co','https://nsshdxxdvzzxlmdomixf.supabase.co','https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/','https://purefunction-live.pages.dev']) {
      expect(() => validateTenantConfig({...sample,backendOrigin:url})).toThrow();
    }
  });
  it('rejects shared or duplicated origins and IDs', () => {
    expect(() => validateTenantConfig({...sample,backendOrigin:sample.appOrigin})).toThrow();
    expect(() => validateTenantConfig(sample,[sample])).toThrow();
    expect(() => validateTenantConfig(sample,[{...sample,tenantId:'other-gym',appOrigin:sample.backendOrigin,backendOrigin:'https://other.example'}])).toThrow();
  });
  it('rejects unsafe URLs, owner email reuse and secret fields', () => {
    for (const url of ['http://app.demo.example','https://user:pass@app.demo.example','https://app.demo.example/path','https://app.demo.example?x=1','https://localhost']) expect(() => validateTenantConfig({...sample,appOrigin:url})).toThrow();
    expect(() => validateTenantConfig({...sample,supportEmail:'purefunctionfitness@gmail.com'})).toThrow();
    expect(() => validateTenantConfig({...sample,serviceRoleKey:'secret'})).toThrow();
  });
  it('requires a recorded owner approval reference', () => {
    expect(() => validateTenantConfig({...sample,ownerApprovalRef:''})).toThrow();
  });
});
