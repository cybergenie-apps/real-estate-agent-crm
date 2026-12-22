-- Consent and proof ordering follow the actual writes under the workspace lock.
alter table crm.consent_history alter column recorded_at set default clock_timestamp();

alter table crm.inquiries
  add column property_evidence text check (property_evidence in ('reported','email','member','manager')),
  add column property_verified_at timestamptz,
  add column property_email_verified_at timestamptz,
  add column property_verified_by uuid references crm.members on delete set null,
  add check (property_evidence is null or listing_id is not null),
  add check ((property_verified_at is not null) = coalesce(property_evidence in ('email','member','manager'),false)),
  add check (property_verified_by is null or coalesce(property_evidence in ('member','manager'),false)),
  add check (property_email_verified_at is null or coalesce(property_evidence in ('email','manager'),false)),
  add check (property_evidence is distinct from 'email' or property_email_verified_at is not distinct from property_verified_at);

-- Keep prior records unknown and use the same evidence rule for all new property targeting.
create view crm.verified_property_inquiries with (security_invoker = true) as
  select i.id,i.contact_id,i.listing_id,i.open_house_id,i.property_evidence,i.property_verified_at
  from crm.inquiries i join crm.contacts c on c.id=i.contact_id
  where i.listing_id is not null and (i.property_evidence in ('member','manager')
    or (i.property_evidence='email' and i.original_email=c.email));

grant select on crm.verified_property_inquiries to sales_crm_access;
