-- Run after ID-01 fixtures and the WS-01 migration in a disposable database.
do $$ begin
  if (select count(*) from app.wallets where created_by is null)<>0 then raise exception 'wallet creator missing'; end if;
  if (select count(*) from app.credit_ledger where workspace_id is null or created_by is null)<>0
    then raise exception 'ledger scope missing'; end if;
end $$;
update auth.users set email_confirmed_at=now() where id='00000000-0000-4000-8000-000000000003';
select app.provision_verified('00000000-0000-4000-8000-000000000003');
do $$ begin
  if (select count(*) from app.wallets where created_by='00000000-0000-4000-8000-000000000003')<>1
    then raise exception 'new personal wallet creator missing'; end if;
end $$;
insert into app.staff_roles(user_id,role) values('00000000-0000-4000-8000-000000000002','admin');
insert into app.workspaces(id,kind,name) values('10000000-0000-4000-8000-000000000002','company','New Co');
insert into app.wallets(workspace_id,created_by) values
 ('10000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002');
insert into app.workspace_activity(workspace_id,created_by,action,record_type,record_id) values
 ('10000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002',
  'company_created','workspace','10000000-0000-4000-8000-000000000002');

insert into app.memberships(workspace_id,user_id,role) values
 ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003','company_member');
insert into app.plant_assignments(workspace_id,plant_id,user_id) values
 ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003');
insert into app.inspections(id,workspace_id,plant_id,created_by) values
 ('50000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001'),
 ('50000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003'),
 ('50000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002');
insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id) values
 ('60000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001');
do $$ begin
  begin
    insert into app.uploads(workspace_id,plant_id,created_by,inspection_id) values
      ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002',
       '00000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001');
    raise exception 'cross-plant upload accepted';
  exception when others then
    if sqlerrm='cross-plant upload accepted' then raise; end if;
  end;
end $$;
insert into app.saved_calculations(id,workspace_id,plant_id,created_by,title,calculator_key,inputs,result) values
 ('70000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','First','weight','{}','{}'),
 ('70000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003','Second','weight','{}','{}'),
 ('70000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','Third','weight','{}','{}');
insert into app.workspace_activity(workspace_id,plant_id,created_by,action,record_type,record_id) values
 ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001','calculation_saved','saved_calculation','70000000-0000-4000-8000-000000000001');

set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000001',false);
do $$ begin
  if (select count(*) from app.inspections)<>1 then raise exception 'member inspection visibility wrong'; end if;
  if (select count(*) from app.uploads)<>1 then raise exception 'member upload visibility wrong'; end if;
  if (select count(*) from app.saved_calculations)<>1 then raise exception 'member calculation visibility wrong'; end if;
  if (select count(*) from app.workspace_activity)<>1 then raise exception 'member activity visibility wrong'; end if;
  if not app.can_create_work('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001')
    then raise exception 'assigned member cannot create work'; end if;
  if app.can_create_work('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002')
    then raise exception 'unassigned member can create work'; end if;
end $$;
do $$ begin
  begin
    insert into app.saved_calculations(workspace_id,plant_id,created_by,title,calculator_key,inputs,result) values
      ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002',
       '00000000-0000-4000-8000-000000000001','Wrong plant','weight','{}','{}');
    raise exception 'cross-plant calculation accepted';
  exception when others then
    if sqlerrm='cross-plant calculation accepted' then raise; end if;
  end;
end $$;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000002',false);
do $$ begin
  if (select count(*) from app.inspections)<>3 then raise exception 'company admin visibility wrong'; end if;
end $$;
reset role;

set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000001',false);
insert into app.personal_research_permissions(workspace_id,allowed,changed_by)
  select id,true,owner_id from app.workspaces where kind='personal' and owner_id=app.actor_id();
update app.personal_research_permissions set allowed=false,changed_by=app.actor_id(),changed_at=now();
insert into app.deletion_requests(workspace_id,created_by,reason)
  select id,owner_id,'test request' from app.workspaces where kind='personal' and owner_id=app.actor_id();
do $$ begin
  if (select count(*) from app.personal_research_permissions where allowed=false)<>1
    then raise exception 'personal permission was not updated'; end if;
  if (select count(*) from app.deletion_requests)<>1 then raise exception 'deletion request missing'; end if;
end $$;
reset role;

update app.memberships set role='plant_lead' where workspace_id='10000000-0000-4000-8000-000000000001'
  and user_id='00000000-0000-4000-8000-000000000002';
insert into app.plant_assignments(workspace_id,plant_id,user_id) values
 ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002');
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000002',false);
do $$ begin
  if (select count(*) from app.inspections)<>2 then raise exception 'plant lead visibility wrong'; end if;
  if app.can_create_work('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001')
    then raise exception 'plant lead can create work'; end if;
end $$;
reset role;

update app.memberships set active=false where workspace_id='10000000-0000-4000-8000-000000000001'
  and user_id='00000000-0000-4000-8000-000000000001';
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000001',false);
do $$ begin
  if (select count(*) from app.inspections where workspace_id='10000000-0000-4000-8000-000000000001')<>0
    then raise exception 'removed member still sees company records'; end if;
  if (select count(*) from app.saved_calculations where workspace_id<>'10000000-0000-4000-8000-000000000001')<>0
    then raise exception 'unexpected personal calculation'; end if;
end $$;
reset role;
