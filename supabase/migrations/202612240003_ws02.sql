-- WS-02: explicit workspace selection, editable staff assignments, immutable draft/job scope.
alter table app.sessions add column active_workspace_id uuid references app.workspaces(id);
alter table app.sessions add column active_workspace_selected_at timestamptz;

create function app.current_workspace_id() returns uuid
language sql stable security definer set search_path='' as $$
  select s.active_workspace_id from app.sessions s
    join app.profiles p on p.user_id=s.user_id
    join app.memberships m on m.workspace_id=s.active_workspace_id and m.user_id=s.user_id
    where s.session_id=nullif(current_setting('app.session_id',true),'')::uuid
      and s.user_id=app.actor_id() and s.revoked_at is null and p.suspended_at is null
      and (p.sessions_revoked_after is null or s.first_seen_at>p.sessions_revoked_after)
      and m.active
$$;

create or replace function app.can_create_work(target_workspace uuid,target_plant uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select target_workspace=app.current_workspace_id() and exists(
    select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
      join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and m.user_id=app.actor_id() and m.active and p.suspended_at is null
      and ((w.kind='personal' and w.owner_id=m.user_id and m.role='personal_owner' and target_plant is null)
        or (w.kind='company' and target_plant is not null and m.role in ('company_member','company_admin')
          and app.can_access_plant(target_plant))))
$$;
create or replace function app.can_read_work(target_workspace uuid,target_plant uuid,creator uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select target_workspace=app.current_workspace_id() and exists(
    select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
      join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and m.user_id=app.actor_id() and m.active and p.suspended_at is null
      and ((w.kind='personal' and w.owner_id=m.user_id and target_plant is null)
        or (w.kind='company' and ((target_plant is null and m.role='company_admin')
          or (target_plant is not null and app.can_access_plant(target_plant)
            and (m.role in ('company_admin','plant_lead') or (m.role='company_member' and creator=m.user_id)))))))
$$;
create or replace function app.is_personal_owner(target_workspace uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select target_workspace=app.current_workspace_id() and exists(
    select 1 from app.workspaces w join app.memberships m on m.workspace_id=w.id
      join app.profiles p on p.user_id=m.user_id
    where w.id=target_workspace and w.kind='personal' and w.owner_id=app.actor_id()
      and m.user_id=app.actor_id() and m.role='personal_owner' and m.active and p.suspended_at is null)
$$;
alter policy member_wallet on app.wallets using(
  workspace_id=app.current_workspace_id() and
  (exists(select 1 from app.workspaces w where w.id=workspace_id and w.kind='personal' and w.owner_id=app.actor_id())
   or app.is_company_admin(workspace_id)));
grant execute on function app.current_workspace_id() to authenticated;
grant insert on app.inspections to authenticated;

create table app.jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app.workspaces(id),
  plant_id uuid,
  created_by uuid not null references app.profiles(user_id),
  inspection_id uuid not null,
  state text not null default 'queued' check(state='queued'),
  created_at timestamptz not null default now(),
  unique(workspace_id,id),
  foreign key(workspace_id,plant_id) references app.plants(workspace_id,id),
  foreign key(workspace_id,inspection_id) references app.inspections(workspace_id,id)
);
create index jobs_scope on app.jobs(workspace_id,plant_id,created_at desc);
create trigger jobs_owner before insert or update on app.jobs
  for each row execute function app.validate_work_owner();
create function app.validate_job_inspection() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if not exists(select 1 from app.inspections i where i.id=new.inspection_id
    and i.workspace_id=new.workspace_id and i.plant_id is not distinct from new.plant_id
    and i.created_by=new.created_by) then raise exception 'Job inspection scope mismatch'; end if;
  if tg_op='UPDATE' and new.inspection_id is distinct from old.inspection_id then
    raise exception 'Job inspection is immutable'; end if;
  return new;
end $$;
create trigger job_inspection_scope before insert or update on app.jobs
  for each row execute function app.validate_job_inspection();
alter table app.jobs enable row level security;
create policy read_jobs on app.jobs for select to authenticated
  using(app.can_read_work(workspace_id,plant_id,created_by));
grant select on app.jobs to authenticated;
