-- WS-01: workspace ownership and role-specific record visibility.
alter table app.wallets add column created_by uuid references app.profiles(user_id);
update app.wallets wa set created_by=w.owner_id from app.workspaces w
  where wa.workspace_id=w.id and w.kind='personal';
update app.wallets wa set created_by=a.actor_id from app.audit_events a
  where a.target_id=wa.workspace_id and a.action='create_company' and wa.created_by is null;
do $$ begin
  if exists(select 1 from app.wallets where created_by is null) then
    raise exception 'Wallet creator backfill needed before WS-01 migration';
  end if;
end $$;
alter table app.wallets alter column created_by set not null;
alter table app.wallets add constraint wallet_workspace_pair unique(id,workspace_id);

create function app.wallet_creator() returns trigger language plpgsql security definer set search_path='' as $$
declare owner uuid; workspace_kind text;
begin
  select kind,owner_id into workspace_kind,owner from app.workspaces where id=new.workspace_id;
  if workspace_kind='personal' then
    if new.created_by is not null and new.created_by<>owner then raise exception 'Invalid personal wallet creator'; end if;
    new.created_by:=owner;
  elsif workspace_kind='company' then
    if new.created_by is null or not exists(select 1 from app.staff_roles
      where user_id=new.created_by and role='admin' and active) then
      raise exception 'Company wallet requires active internal admin creator';
    end if;
  else raise exception 'Invalid wallet workspace'; end if;
  return new;
end $$;
create trigger wallet_creator_before_insert before insert on app.wallets
  for each row execute function app.wallet_creator();
create function app.wallet_scope_immutable() returns trigger language plpgsql as $$
begin
  if new.id is distinct from old.id or new.workspace_id is distinct from old.workspace_id
    or new.created_by is distinct from old.created_by then raise exception 'Wallet ownership is immutable'; end if;
  return new;
end $$;
create trigger wallet_scope_before_update before update on app.wallets
  for each row execute function app.wallet_scope_immutable();

alter table app.credit_ledger add column workspace_id uuid;
alter table app.credit_ledger add column created_by uuid references app.profiles(user_id);
alter table app.credit_ledger disable trigger credit_ledger_immutable;
update app.credit_ledger l set workspace_id=w.workspace_id,created_by=l.reference_id
  from app.wallets w where l.wallet_id=w.id and l.event_type='signup_grant';
alter table app.credit_ledger enable trigger credit_ledger_immutable;
alter table app.credit_ledger alter column workspace_id set not null;
alter table app.credit_ledger alter column created_by set not null;
alter table app.credit_ledger add constraint ledger_wallet_workspace
  foreign key(wallet_id,workspace_id) references app.wallets(id,workspace_id);
create function app.ledger_owner() returns trigger language plpgsql security definer set search_path='' as $$
declare wallet_workspace uuid;
begin
  select workspace_id into wallet_workspace from app.wallets where id=new.wallet_id;
  if wallet_workspace is null then raise exception 'Invalid wallet'; end if;
  if new.workspace_id is null then new.workspace_id:=wallet_workspace; end if;
  if new.workspace_id<>wallet_workspace then raise exception 'Wallet workspace mismatch'; end if;
  if new.event_type='signup_grant' then
    if new.created_by is not null and new.created_by<>new.reference_id then raise exception 'Invalid grant creator'; end if;
    new.created_by:=new.reference_id;
  end if;
  if new.created_by is null then raise exception 'Ledger creator required'; end if;
  return new;
end $$;
create trigger ledger_owner_before_insert before insert on app.credit_ledger
  for each row execute function app.ledger_owner();

create function app.can_create_work(target_workspace uuid,target_plant uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
    join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and m.user_id=app.actor_id() and m.active and p.suspended_at is null
    and ((w.kind='personal' and w.owner_id=m.user_id and m.role='personal_owner' and target_plant is null)
      or (w.kind='company' and target_plant is not null and m.role in ('company_member','company_admin')
        and app.can_access_plant(target_plant))))
$$;
create function app.can_read_work(target_workspace uuid,target_plant uuid,creator uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
    join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and m.user_id=app.actor_id() and m.active and p.suspended_at is null
    and ((w.kind='personal' and w.owner_id=m.user_id and target_plant is null)
      or (w.kind='company' and ((target_plant is null and m.role='company_admin')
        or (target_plant is not null and app.can_access_plant(target_plant)
          and (m.role in ('company_admin','plant_lead') or (m.role='company_member' and creator=m.user_id)))))))
$$;
create function app.validate_work_owner() returns trigger language plpgsql security definer set search_path='' as $$
declare workspace_kind text; owner uuid;
begin
  if tg_op='UPDATE' then
    if new.workspace_id is distinct from old.workspace_id or new.plant_id is distinct from old.plant_id
      or new.created_by is distinct from old.created_by then raise exception 'Work ownership is immutable'; end if;
  end if;
  select kind,owner_id into workspace_kind,owner from app.workspaces where id=new.workspace_id;
  if workspace_kind='personal' then
    if new.plant_id is not null or new.created_by<>owner then raise exception 'Invalid personal scope'; end if;
  elsif workspace_kind='company' then
    if new.plant_id is null then
      if tg_table_name<>'workspace_activity' then raise exception 'Invalid company plant scope'; end if;
    elsif not exists(select 1 from app.plants
      where id=new.plant_id and workspace_id=new.workspace_id) then raise exception 'Invalid company plant scope'; end if;
  else raise exception 'Invalid workspace'; end if;
  if tg_op='INSERT' and not exists(select 1 from app.memberships m join app.profiles p on p.user_id=m.user_id
    where m.workspace_id=new.workspace_id and m.user_id=new.created_by and m.active and p.suspended_at is null
    and (workspace_kind='personal' or m.role='company_admin' or
      exists(select 1 from app.plant_assignments a where a.workspace_id=new.workspace_id
        and a.plant_id=new.plant_id and a.user_id=new.created_by)))
    and not exists(select 1 from app.staff_roles s where s.user_id=new.created_by and s.role='admin' and s.active)
  then raise exception 'Creator has no scope'; end if;
  return new;
end $$;

create table app.inspections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  plant_id uuid,
  created_by uuid not null references app.profiles(user_id),
  state text not null default 'draft' check(state='draft'),
  created_at timestamptz not null default now(),
  unique(workspace_id,id),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id)
);
create table app.uploads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  plant_id uuid,
  created_by uuid not null references app.profiles(user_id),
  inspection_id uuid,
  state text not null default 'pending' check(state='pending'),
  created_at timestamptz not null default now(),
  unique(workspace_id,id),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id),
  foreign key(workspace_id,inspection_id) references app.inspections(workspace_id,id)
);
create table app.saved_calculations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  plant_id uuid,
  created_by uuid not null references app.profiles(user_id),
  title text not null check(length(title) between 1 and 120),
  calculator_key text not null check(calculator_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  result_source text not null default 'client_supplied' check(result_source='client_supplied'),
  inputs jsonb not null check(jsonb_typeof(inputs)='object'),
  result jsonb not null check(jsonb_typeof(result)='object'),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique(workspace_id,id),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id)
);
create table app.workspace_activity (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  plant_id uuid,
  created_by uuid not null references app.profiles(user_id),
  action text not null check(action ~ '^[a-z][a-z0-9_]{1,63}$'),
  record_type text not null check(record_type in ('workspace','inspection','upload','saved_calculation','wallet','deletion_request')),
  record_id uuid not null,
  details jsonb not null default '{}' check(jsonb_typeof(details)='object'),
  created_at timestamptz not null default now(),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id)
);
create index inspections_scope on app.inspections(workspace_id,plant_id,created_at desc);
create index uploads_scope on app.uploads(workspace_id,plant_id,created_at desc);
create index calculations_scope on app.saved_calculations(workspace_id,plant_id,created_at desc);
create index activity_scope on app.workspace_activity(workspace_id,plant_id,created_at desc);

create trigger inspections_owner before insert or update on app.inspections
  for each row execute function app.validate_work_owner();
create trigger uploads_owner before insert or update on app.uploads
  for each row execute function app.validate_work_owner();
create function app.validate_upload_inspection() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.inspection_id is not null and not exists(select 1 from app.inspections i
    where i.id=new.inspection_id and i.workspace_id=new.workspace_id
      and i.plant_id is not distinct from new.plant_id and i.created_by=new.created_by) then
    raise exception 'Upload inspection scope mismatch';
  end if;
  return new;
end $$;
create trigger upload_inspection_scope before insert or update on app.uploads
  for each row execute function app.validate_upload_inspection();
create trigger calculations_owner before insert or update on app.saved_calculations
  for each row execute function app.validate_work_owner();
create trigger activity_owner before insert or update on app.workspace_activity
  for each row execute function app.validate_work_owner();
create trigger activity_immutable before update or delete on app.workspace_activity
  for each row execute function app.forbid_mutation();

alter table app.inspections enable row level security;
alter table app.uploads enable row level security;
alter table app.saved_calculations enable row level security;
alter table app.workspace_activity enable row level security;
create policy read_inspections on app.inspections for select to authenticated
  using(app.can_read_work(workspace_id,plant_id,created_by));
create policy create_inspections on app.inspections for insert to authenticated
  with check(created_by=app.actor_id() and app.can_create_work(workspace_id,plant_id));
create policy read_uploads on app.uploads for select to authenticated
  using(app.can_read_work(workspace_id,plant_id,created_by));
create policy create_uploads on app.uploads for insert to authenticated
  with check(created_by=app.actor_id() and app.can_create_work(workspace_id,plant_id));
create policy read_calculations on app.saved_calculations for select to authenticated
  using((deleted_at is null or created_by=app.actor_id()) and app.can_read_work(workspace_id,plant_id,created_by));
create policy create_calculations on app.saved_calculations for insert to authenticated
  with check(created_by=app.actor_id() and deleted_at is null and app.can_create_work(workspace_id,plant_id));
create policy delete_calculations on app.saved_calculations for update to authenticated
  using(created_by=app.actor_id() and deleted_at is null and app.can_create_work(workspace_id,plant_id))
  with check(created_by=app.actor_id() and app.can_create_work(workspace_id,plant_id));
create policy read_activity on app.workspace_activity for select to authenticated
  using(app.can_read_work(workspace_id,plant_id,created_by));
create policy create_activity on app.workspace_activity for insert to authenticated
  with check(created_by=app.actor_id() and app.can_create_work(workspace_id,plant_id));

grant select on app.inspections,app.uploads,app.saved_calculations,app.workspace_activity to authenticated;
grant insert on app.saved_calculations,app.workspace_activity to authenticated;
grant update(deleted_at) on app.saved_calculations to authenticated;
grant execute on function app.can_create_work(uuid,uuid),app.can_read_work(uuid,uuid,uuid) to authenticated;

create function app.is_personal_owner(target_workspace uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
    join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and w.kind='personal' and w.owner_id=app.actor_id()
      and m.user_id=app.actor_id() and m.role='personal_owner' and m.active and p.suspended_at is null)
$$;
create table app.personal_research_permissions (
  workspace_id uuid primary key references app.workspaces(id),
  allowed boolean not null default false,
  changed_by uuid not null references app.profiles(user_id),
  changed_at timestamptz not null default now()
);
create function app.validate_research_permission() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and new.workspace_id is distinct from old.workspace_id then
    raise exception 'Permission workspace is immutable';
  end if;
  if not exists(select 1 from app.workspaces w where w.id=new.workspace_id and w.kind='personal'
    and w.owner_id=new.changed_by) then raise exception 'Personal owner required'; end if;
  return new;
end $$;
create trigger research_permission_owner before insert or update on app.personal_research_permissions
  for each row execute function app.validate_research_permission();
alter table app.personal_research_permissions enable row level security;
create policy personal_permission_read on app.personal_research_permissions for select to authenticated
  using(app.is_personal_owner(workspace_id));
create policy personal_permission_insert on app.personal_research_permissions for insert to authenticated
  with check(app.is_personal_owner(workspace_id) and changed_by=app.actor_id());
create policy personal_permission_update on app.personal_research_permissions for update to authenticated
  using(app.is_personal_owner(workspace_id))
  with check(app.is_personal_owner(workspace_id) and changed_by=app.actor_id());

create table app.deletion_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  created_by uuid not null references app.profiles(user_id),
  reason text not null check(length(reason) between 1 and 500),
  state text not null default 'requested' check(state='requested'),
  created_at timestamptz not null default now()
);
create function app.validate_deletion_request() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if not exists(select 1 from app.workspaces w where w.id=new.workspace_id and w.kind='personal'
    and w.owner_id=new.created_by) then raise exception 'Personal owner required'; end if;
  return new;
end $$;
create trigger deletion_request_owner before insert on app.deletion_requests
  for each row execute function app.validate_deletion_request();
alter table app.deletion_requests enable row level security;
create policy personal_deletion_read on app.deletion_requests for select to authenticated
  using(app.is_personal_owner(workspace_id));
create policy personal_deletion_create on app.deletion_requests for insert to authenticated
  with check(app.is_personal_owner(workspace_id) and created_by=app.actor_id());
grant select,insert on app.personal_research_permissions,app.deletion_requests to authenticated;
grant update(allowed,changed_by,changed_at) on app.personal_research_permissions to authenticated;
grant execute on function app.is_personal_owner(uuid) to authenticated;
