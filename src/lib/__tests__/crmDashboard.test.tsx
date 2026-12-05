import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CrmDashboard } from '../../components/crm/CrmDashboard';
import { CRM_DEMO_LEADS } from '../../components/crm/crmDemo';
import { DEFAULT_PIPELINE } from '../crm';

// Guard for the CRM dashboard: the pipeline board, its configured stages and the
// synthetic leads must render from the pure CRM module alone, with no service.
describe('CrmDashboard', () => {
  it('renders the synthetic pipeline, every stage and every lead', () => {
    const html = renderToStaticMarkup(<CrmDashboard />);
    expect(html).toContain('aria-label="CRM dashboard"');
    expect(html).toContain('Synthetic demo data');
    expect(html).toContain('Mindbody not connected');
    expect(html).toContain('Leads in 90 days');
    expect(html).toContain('Follow-ups due');
    expect(html).toContain('aria-pressed="true"');
    for (const stage of DEFAULT_PIPELINE) expect(html).toContain(`data-crm-stage="${stage.id}"`);
    expect(html.split('data-crm-stage=').length - 1).toBe(DEFAULT_PIPELINE.length);
    for (const lead of CRM_DEMO_LEADS) expect(html).toContain(`data-crm-lead="${lead.id}"`);
    expect(html.split('data-crm-lead=').length - 1).toBe(CRM_DEMO_LEADS.length);
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('NaN');
  });
  it('renders an empty board and a custom pipeline without a live service', () => {
    const html = renderToStaticMarkup(
      <CrmDashboard leads={[]} pipeline={[{ id: 'enquiry', label: 'Enquiry', order: 1, kind: 'open' }]} />
    );
    expect(html).toContain('data-crm-stage="enquiry"');
    expect(html).toContain('No leads in this stage.');
    expect(html).not.toContain('data-crm-lead=');
    expect(html).not.toMatch(/supabase|mindbody\.com|api\./i);
    expect(html).not.toMatch(/https?:\/\//);
  });
});
