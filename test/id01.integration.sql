insert into auth.users(id,email,email_confirmed_at) values
  ('00000000-0000-4000-8000-000000000001','one@example.com',now()),
  ('00000000-0000-4000-8000-000000000002','two@example.com',now());
insert into app.registration_reservations(email,username,professional_role,language_code) values
  ('one@example.com','worker_one','engineer','en'),
  ('two@example.com','worker_two','operator','en');
insert into auth.users(id,email) values('00000000-0000-4000-8000-000000000003','unverified@example.com');
insert into app.registration_reservations(email,username,professional_role,language_code) values
  ('unverified@example.com','worker_three','engineer','en');
do $$ begin
  begin perform app.provision_verified('00000000-0000-4000-8000-000000000003');
    raise exception 'unverified identity was provisioned';
  exception when others then
    if sqlerrm='unverified identity was provisioned' then raise; end if;
  end;
end $$;
insert into app.signup_grant_policies(revision,quantity,effective_at,reason) values
  (1,7,now()-interval '1 day','test grant');
select app.provision_verified('00000000-0000-4000-8000-000000000001');
select app.provision_verified('00000000-0000-4000-8000-000000000001');
select app.provision_verified('00000000-0000-4000-8000-000000000002');
do $$ begin
  if (select count(*) from app.profiles)<>2 or (select count(*) from app.signup_grants)<>2
    or (select count(*) from app.credit_ledger)<>2 then raise exception 'provisioning was not idempotent'; end if;
  if (select count(*) from app.workspaces where kind='personal')<>2 then raise exception 'personal workspace duplicated'; end if;
end $$;

insert into app.workspaces(id,kind,name) values('10000000-0000-4000-8000-000000000001','company','Steel Co');
insert into app.companies(id,workspace_id,legal_name) values
 ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','Steel Co');
insert into app.branches(id,company_id,workspace_id,name) values
 ('30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','North'),
 ('30000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','South');
insert into app.plants(id,branch_id,workspace_id,name) values
 ('40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','Plant A'),
 ('40000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','Plant B');
insert into app.memberships(workspace_id,user_id,role) values
 ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','company_member'),
 ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','company_admin');
insert into app.plant_assignments(workspace_id,plant_id,user_id) values
 ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001');

set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000001',false);
do $$ begin
  if (select count(*) from app.plants)<>1 then raise exception 'member can see unassigned plant'; end if;
  if (select count(*) from app.branches)<>1 then raise exception 'member can see unassigned branch'; end if;
  if (select count(*) from app.wallets)<>1 then raise exception 'member can see company wallet'; end if;
end $$;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000002',false);
do $$ begin
  if (select count(*) from app.plants)<>2 then raise exception 'admin cannot see both plants'; end if;
  if (select count(*) from app.branches)<>2 then raise exception 'admin cannot see both branches'; end if;
end $$;
reset role;
