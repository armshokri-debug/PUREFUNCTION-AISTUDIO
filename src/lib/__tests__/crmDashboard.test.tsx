import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CrmDashboard } from '../../components/crm/CrmDashboard';
import { CRM_DEMO_LEADS, CRM_DEMO_SOURCES } from '../../components/crm/crmDemo';
import { DEFAULT_PIPELINE } from '../crm';

// Guard for the CRM dashboard: it must render on synthetic data alone, with the
// pipeline, leads, contacts and rules all coming from the pure CRM module.
describe('CrmDashboard', () => {
  it('renders the synthetic pipeline, every lead and the lead profile', () => {
    const html = renderToStaticMarkup(<CrmDashboard />);
    expect(html).toContain('aria-label="CRM dashboard"');
    expect(html).toContain('Synthetic demo data');
    expect(html).toContain('Mindbody not connected');
    for (const stage of DEFAULT_PIPELINE) expect(html).toContain(`data-crm-stage="${stage.id}"`);
    expect(html.split('data-crm-stage=').length - 1).toBe(DEFAULT_PIPELINE.length);
    for (const lead of CRM_DEMO_LEADS) expect(html).toContain(`data-crm-lead="${lead.id}"`);
    expect(html).toContain(CRM_DEMO_LEADS[0].contact.email);
    expect(html).toContain('Follow-ups');
    expect(html).toContain('Communication history');
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('NaN');
  });
  it('renders an empty board and a custom pipeline without a live service', () => {
    const html = renderToStaticMarkup(
      <CrmDashboard
        leads={[]}
        sources={CRM_DEMO_SOURCES}
        pipeline={[{ id: 'enquiry', label: 'Enquiry', order: 1, kind: 'open' }]}
      />
    );
    expect(html).toContain('data-crm-stage="enquiry"');
    expect(html).toContain('No leads in this stage.');
    expect(html).toContain('Select a lead to see its profile.');
    expect(html).not.toContain('data-crm-lead=');
    expect(html).not.toMatch(/supabase|mindbody\.com|api\./i);
    expect(html).not.toMatch(/https?:\/\//);
  });
});
