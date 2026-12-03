import {describe,it,expect} from 'vitest';
import {verifySchemaToc,verifyNeutralSql,validateLocalStatus,splitSchemaToc,classifyFailure} from './schema-rehearsal.mjs';
describe('clean schema rehearsal safety',()=>{
  it('rejects empty or data-bearing archives before restore',()=>{
    for(const entry of ['TABLE DATA','MATERIALIZED VIEW DATA','SEQUENCE SET','BLOB','LARGE OBJECT']){
      expect(()=>verifySchemaToc('1; 0 123 '+entry+' public clients postgres')).toThrow();
    }
    expect(()=>verifySchemaToc('')).toThrow();
    expect(verifySchemaToc('1; 0 1 SCHEMA - public postgres\n2; 1259 2 TABLE public clients postgres')).toBe('2; 1259 2 TABLE public clients postgres\n');
  });
  it('rejects legacy identifiers and credential-shaped strings',()=>{
    for(const s of ['arm.shokri@gmail.com','purefunctionfitness@gmail.com','rugwzvztweiffprkxfdc','sb_secret_example','postgresql://user:pass@remote/db']) expect(()=>verifyNeutralSql(s)).toThrow();
    expect(()=>verifyNeutralSql('CREATE TABLE public.clients (id text);')).not.toThrow();
  });
  it('refuses remote targets and missing keys',()=>{
    const s={API_URL:'http://127.0.0.1:54321',DB_URL:'postgresql://postgres:postgres@localhost:54322/postgres',ANON_KEY:'synthetic-anon',SERVICE_ROLE_KEY:'synthetic-service'};
    expect(validateLocalStatus(s).api).toBe(s.API_URL);
    expect(()=>validateLocalStatus({...s,DB_URL:'postgresql://remote.example:5432/postgres'})).toThrow();
    expect(()=>validateLocalStatus({...s,API_URL:'https://remote.example:443'})).toThrow();
    expect(()=>validateLocalStatus({...s,SERVICE_ROLE_KEY:''})).toThrow();
  });
});

describe('restore grant separation and safe diagnosis',()=>{
  it('keeps all regular and default privilege entries separate from app objects',()=>{
    const ddl='2; 1259 2 TABLE public clients postgres',acl='3; 0 0 ACL public TABLE clients postgres',defaults='4; 826 3 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES supabase_admin';
    expect(splitSchemaToc(['1; 0 1 SCHEMA - public postgres',ddl,acl,defaults].join('\n'))).toEqual({ddl:ddl+'\n',acl:acl+'\n',defaultAcl:defaults+'\n'});
    expect(()=>splitSchemaToc(ddl)).toThrow();
  });
  it('reports safe error categories without echoing private SQL',()=>{
    expect(classifyFailure('ERROR: must be member of role "supabase_admin"\nCommand was: ALTER DEFAULT PRIVILEGES ...')).toBe('default privilege role mismatch');
    expect(classifyFailure('ERROR: must be owner of relation users')).toBe('object ownership or permission');
    expect(classifyFailure('ERROR: syntax error at or near "private value"')).toBe('SQL syntax');
    expect(classifyFailure('untrusted secret')).toBe('unclassified SQL or subprocess failure');
  });
});
