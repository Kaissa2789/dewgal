-- Appels conseil 20 min (13/12)
create table if not exists creneaux (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  debut          timestamptz not null unique,
  statut         text not null default 'libre' check (statut in ('libre', 'attente', 'reserve', 'annule')),
  hold_until     timestamptz,
  prenom         text,
  email          text,
  telephone      text,
  objet          text,
  stripe_session text,
  payment_intent text,
  paid_at        timestamptz
);
alter table creneaux enable row level security;
revoke all on table creneaux from anon, authenticated;
grant all on table creneaux to service_role;
