-- Run after ID-01 and WS-01 fixtures and migrations, then WS-02 migration.
insert into app.companies(id,workspace_id,legal_name) values
 ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000002','New Co');
insert into app.branches(id,company_id,workspace_id,name) values
 ('30000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000002','East');
insert into app.plants(id,branch_id,workspace_id,name) values
 ('40000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000002','Plant C');
insert into app.memberships(workspace_id,user_id,role) values
 ('10000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003','company_member');
insert into app.plant_assignments(workspace_id,plant_id,user_id) values
 ('10000000-0000-4000-8000-000000000002','40000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000003');
insert into app.inspections(id,workspace_id,plant_id,created_by) values
 ('50000000-0000-4000-8000-000000000004','10000000-0000-4000-8000-000000000002',
  '40000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000003');
insert into app.sessions(session_id,user_id,active_workspace_id,active_workspace_selected_at) values
 ('90000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',now()),
 ('90000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',now()),
 ('90000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001',now()),
 ('90000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000003',null,null);
insert into app.jobs(id,workspace_id,plant_id,created_by,inspection_id) values
 ('80000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003',
  '50000000-0000-4000-8000-000000000002');
do $$ begin
  begin
    update app.jobs set workspace_id=(select id from app.workspaces where kind='personal'
      and owner_id='00000000-0000-4000-8000-000000000003')
      where id='80000000-0000-4000-8000-000000000001';
    raise exception 'job workspace reassigned';
  exception when others then
    if sqlerrm='job workspace reassigned' then raise; end if;
  end;
  begin
    update app.jobs set inspection_id='50000000-0000-4000-8000-000000000001'
      where id='80000000-0000-4000-8000-000000000001';
    raise exception 'job inspection reassigned';
  exception when others then
    if sqlerrm='job inspection reassigned' then raise; end if;
  end;
end $$;

set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
do $$ begin
  if app.current_workspace_id()<>'10000000-0000-4000-8000-000000000001'
    then raise exception 'company selection missing'; end if;
  if (select count(*) from app.inspections)<>1 then raise exception 'company history scope wrong'; end if;
  if (select count(*) from app.jobs)<>1 then raise exception 'company job scope wrong'; end if;
  if (select count(*) from app.wallets)<>0 then raise exception 'company member can read wallet'; end if;
end $$;
select set_config('app.session_id','90000000-0000-4000-8000-000000000004',false);
do $$ begin
  if app.current_workspace_id() is not null then raise exception 'unselected session has workspace'; end if;
  if (select count(*) from app.inspections)<>0 then raise exception 'unselected session sees work'; end if;
end $$;
reset role;

update app.sessions set active_workspace_id=(select id from app.workspaces where kind='personal'
  and owner_id='00000000-0000-4000-8000-000000000003'),active_workspace_selected_at=now()
  where session_id='90000000-0000-4000-8000-000000000003';
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
do $$ begin
  if (select count(*) from app.inspections)<>0 then raise exception 'company history leaked into personal selection'; end if;
  if (select count(*) from app.jobs)<>0 then raise exception 'company job leaked into personal selection'; end if;
  if (select count(*) from app.wallets)<>1 then raise exception 'personal wallet unavailable'; end if;
  if (select count(*) from app.personal_research_permissions)<>0 then
    raise exception 'unexpected research permission'; end if;
end $$;
reset role;
do $$ begin
  if (select workspace_id from app.jobs where id='80000000-0000-4000-8000-000000000001')
    <>'10000000-0000-4000-8000-000000000001' then raise exception 'switch reassigned queued job'; end if;
end $$;

update app.sessions set active_workspace_id='10000000-0000-4000-8000-000000000002',
  active_workspace_selected_at=now() where session_id='90000000-0000-4000-8000-000000000003';
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
do $$ begin
  if (select count(*) from app.inspections)<>1 then raise exception 'other company history selection wrong'; end if;
  if (select id from app.inspections limit 1)<>'50000000-0000-4000-8000-000000000004'
    then raise exception 'first company record leaked into second company'; end if;
  if (select count(*) from app.jobs)<>0 then raise exception 'first company job leaked into second company'; end if;
end $$;
reset role;
update app.sessions set active_workspace_id=(select id from app.workspaces where kind='personal'
  and owner_id='00000000-0000-4000-8000-000000000003'),active_workspace_selected_at=now()
  where session_id='90000000-0000-4000-8000-000000000003';

set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000001',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000001',false);
do $$ begin
  if app.current_workspace_id() is not null then raise exception 'removed member retained active company access'; end if;
  if (select count(*) from app.jobs)<>0 then raise exception 'removed member sees company job'; end if;
  if (select count(*) from app.wallets)<>0 then raise exception 'personal wallet fallback occurred'; end if;
end $$;
reset role;
