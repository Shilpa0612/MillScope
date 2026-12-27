create schema if not exists app;
create or replace function app.actor_id() returns uuid language sql stable as $$
  select nullif(current_setting('app.actor_id',true),'')::uuid
$$;

create table app.registration_reservations (
  email text primary key check(email=lower(email)),
  username text not null unique check(username=lower(username) and username ~ '^[a-z][a-z0-9_]{2,29}$'),
  professional_role text not null,
  language_code text not null,
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  check(username not in ('admin','administrator','support','system','millscope'))
);
create table app.profiles (
  user_id uuid primary key references auth.users(id),
  username text not null unique,
  email text not null unique,
  professional_role text not null,
  language_code text not null,
  suspended_at timestamptz,
  sessions_revoked_after timestamptz,
  created_at timestamptz not null default now()
);
create table app.workspaces (
  id uuid primary key default gen_random_uuid(),
  kind text not null check(kind in ('personal','company')),
  name text not null,
  owner_id uuid references app.profiles(user_id),
  timezone text not null default 'Asia/Kolkata',
  created_at timestamptz not null default now(),
  check((kind='personal')=(owner_id is not null))
);
create unique index one_personal_workspace on app.workspaces(owner_id) where kind='personal';
create table app.companies (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references app.workspaces(id),
  legal_name text not null,
  created_at timestamptz not null default now(),
  unique(id,workspace_id)
);
create table app.branches (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  workspace_id uuid not null,
  name text not null,
  foreign key(company_id,workspace_id) references app.companies(id,workspace_id),
  unique(id,workspace_id), unique(workspace_id,id)
);
create table app.plants (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null,
  workspace_id uuid not null,
  name text not null,
  foreign key(branch_id,workspace_id) references app.branches(id,workspace_id),
  unique(id,workspace_id), unique(workspace_id,id)
);
create table app.memberships (
  workspace_id uuid not null references app.workspaces(id),
  user_id uuid not null references app.profiles(user_id),
  role text not null check(role in ('personal_owner','company_member','plant_lead','company_admin')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key(workspace_id,user_id)
);
create table app.plant_assignments (
  workspace_id uuid not null,
  plant_id uuid not null,
  user_id uuid not null,
  primary key(plant_id,user_id),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id),
  foreign key(workspace_id,user_id) references app.memberships(workspace_id,user_id)
);
create table app.wallets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references app.workspaces(id)
);
create table app.signup_grant_policies (
  revision integer primary key check(revision>0),
  quantity integer not null check(quantity>=0),
  effective_at timestamptz not null,
  recorded_by uuid,
  reason text not null
);
create table app.signup_grants (
  user_id uuid primary key references app.profiles(user_id),
  workspace_id uuid not null references app.workspaces(id),
  policy_revision integer references app.signup_grant_policies(revision),
  quantity integer not null check(quantity>=0),
  recorded_at timestamptz not null default now()
);
create table app.credit_ledger (
  id uuid primary key default gen_random_uuid(),
  wallet_id uuid not null references app.wallets(id),
  event_type text not null check(event_type in ('signup_grant')),
  quantity integer not null check(quantity>0),
  transaction_key text not null unique,
  reference_id uuid not null,
  recorded_at timestamptz not null default now()
);
create table app.sessions (
  session_id uuid primary key,
  user_id uuid not null references auth.users(id),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text
);
create index sessions_user_active on app.sessions(user_id,revoked_at);
create table app.staff_roles (
  user_id uuid primary key references auth.users(id),
  role text not null check(role in ('admin','support')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table app.auth_rate_limits (
  bucket_key text primary key,
  count integer not null,
  reset_at timestamptz not null
);
create table app.auth_limit_policies (
  action text primary key check(action in ('signup','login','verification','reset','reset_complete')),
  allowance integer not null check(allowance between 1 and 1000),
  window_seconds integer not null check(window_seconds between 1 and 86400),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);
insert into app.auth_limit_policies(action,allowance,window_seconds) values
  ('signup',5,900),('login',10,900),('verification',5,900),('reset',5,900),('reset_complete',5,900);
create table app.audit_events (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references auth.users(id),
  action text not null,
  target_id uuid,
  reason text not null,
  details jsonb not null default '{}',
  recorded_at timestamptz not null default now()
);
create table app.invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  recipient_email text not null,
  role text not null check(role in ('company_member','plant_lead','company_admin')),
  plant_ids uuid[] not null,
  secret_hash text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_by uuid not null references app.profiles(user_id)
);
create unique index one_open_invite_per_email_workspace on app.invitations(workspace_id,recipient_email)
  where consumed_at is null;

create function app.is_active_member(target_workspace uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.memberships m join app.profiles p on p.user_id=m.user_id
    where m.workspace_id=target_workspace and m.user_id=app.actor_id() and m.active and p.suspended_at is null)
$$;
create function app.is_company_admin(target_workspace uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.memberships m join app.profiles p on p.user_id=m.user_id
    where m.workspace_id=target_workspace and m.user_id=app.actor_id()
    and m.role='company_admin' and m.active and p.suspended_at is null)
$$;
create function app.can_access_plant(target_plant uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.plants pl join app.memberships m on m.workspace_id=pl.workspace_id
    join app.profiles p on p.user_id=m.user_id
    where pl.id=target_plant and m.user_id=app.actor_id() and m.active and p.suspended_at is null
    and (m.role='company_admin' or exists(select 1 from app.plant_assignments a
      where a.plant_id=pl.id and a.user_id=m.user_id)))
$$;

create function app.provision_verified(target_user uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare target_email text; reservation app.registration_reservations%rowtype;
  workspace uuid; wallet uuid; grant_policy app.signup_grant_policies%rowtype;
begin
  select lower(email) into target_email from auth.users
    where id=target_user and email_confirmed_at is not null;
  if target_email is null then raise exception 'Email not verified'; end if;
  select * into reservation from app.registration_reservations where email=target_email for update;
  if not found then raise exception 'Registration reservation missing'; end if;
  insert into app.profiles(user_id,username,email,professional_role,language_code)
    values(target_user,reservation.username,target_email,reservation.professional_role,reservation.language_code)
    on conflict(user_id) do nothing;
  if not exists(select 1 from app.profiles where user_id=target_user and email=target_email)
    then raise exception 'Identity conflict'; end if;
  insert into app.workspaces(kind,name,owner_id)
    values('personal',reservation.username,target_user) on conflict do nothing;
  select id into workspace from app.workspaces where owner_id=target_user and kind='personal';
  insert into app.memberships(workspace_id,user_id,role) values(workspace,target_user,'personal_owner')
    on conflict(workspace_id,user_id) do nothing;
  insert into app.wallets(workspace_id) values(workspace) on conflict(workspace_id) do nothing;
  select id into wallet from app.wallets where workspace_id=workspace;
  select * into grant_policy from app.signup_grant_policies where effective_at<=now()
    order by effective_at desc,revision desc limit 1;
  insert into app.signup_grants(user_id,workspace_id,policy_revision,quantity)
    values(target_user,workspace,grant_policy.revision,coalesce(grant_policy.quantity,0))
    on conflict(user_id) do nothing;
  if coalesce(grant_policy.quantity,0)>0 then
    insert into app.credit_ledger(wallet_id,event_type,quantity,transaction_key,reference_id)
      select wallet,'signup_grant',quantity,'signup:'||target_user,target_user
      from app.signup_grants where user_id=target_user and quantity>0
      on conflict(transaction_key) do nothing;
  end if;
  update app.registration_reservations set verified_at=coalesce(verified_at,now()) where email=target_email;
  return workspace;
end $$;

create function app.consume_limit(bucket text, allowance integer, window_seconds integer) returns boolean
language plpgsql security definer set search_path='' as $$
declare tally integer;
begin
  insert into app.auth_rate_limits(bucket_key,count,reset_at) values(bucket,1,now()+make_interval(secs=>window_seconds))
    on conflict(bucket_key) do update set
      count=case when app.auth_rate_limits.reset_at<=now() then 1 else app.auth_rate_limits.count+1 end,
      reset_at=case when app.auth_rate_limits.reset_at<=now() then now()+make_interval(secs=>window_seconds)
        else app.auth_rate_limits.reset_at end
    returning count into tally;
  return tally<=allowance;
end $$;

create function app.forbid_mutation() returns trigger language plpgsql as $$
begin raise exception 'Append-only record'; end $$;
create trigger credit_ledger_immutable before update or delete on app.credit_ledger
  for each row execute function app.forbid_mutation();
create trigger audit_events_immutable before update or delete on app.audit_events
  for each row execute function app.forbid_mutation();

alter table app.profiles enable row level security;
alter table app.workspaces enable row level security;
alter table app.companies enable row level security;
alter table app.branches enable row level security;
alter table app.plants enable row level security;
alter table app.memberships enable row level security;
alter table app.plant_assignments enable row level security;
alter table app.wallets enable row level security;
alter table app.sessions enable row level security;
create policy own_profile on app.profiles for select to authenticated using(user_id=app.actor_id() and suspended_at is null);
create policy member_workspace on app.workspaces for select to authenticated using(app.is_active_member(id));
create policy member_company on app.companies for select to authenticated using(app.is_active_member(workspace_id));
create policy member_branch on app.branches for select to authenticated using(
  app.is_company_admin(workspace_id) or exists(select 1 from app.plants p where p.branch_id=app.branches.id and app.can_access_plant(p.id)));
create policy assigned_plant on app.plants for select to authenticated using(app.can_access_plant(id));
create policy member_memberships on app.memberships for select to authenticated
  using(user_id=app.actor_id() or app.is_company_admin(workspace_id));
create policy member_assignments on app.plant_assignments for select to authenticated
  using(user_id=app.actor_id() or app.is_company_admin(workspace_id));
create policy member_wallet on app.wallets for select to authenticated using(
  exists(select 1 from app.workspaces w where w.id=workspace_id and w.kind='personal' and w.owner_id=app.actor_id())
  or app.is_company_admin(workspace_id));
create policy own_sessions on app.sessions for select to authenticated using(user_id=app.actor_id());
revoke all on schema app from public,anon,authenticated;
grant usage on schema app to authenticated;
grant select on app.profiles,app.workspaces,app.companies,app.branches,app.plants,
  app.memberships,app.plant_assignments,app.wallets,app.sessions to authenticated;
grant execute on function app.actor_id(),app.is_active_member(uuid),app.is_company_admin(uuid),
  app.can_access_plant(uuid) to authenticated;
revoke all on function app.provision_verified(uuid),app.consume_limit(text,integer,integer) from public,anon,authenticated;
