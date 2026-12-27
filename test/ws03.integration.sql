-- Run after WS-02 fixtures and the WS-03 migration in a disposable database.
do $$ begin
  if (select public from storage.buckets where id='millscope-private') then
    raise exception 'private bucket is public'; end if;
  if (select file_size_limit from storage.buckets where id='millscope-private')<>16777216 then
    raise exception 'bucket limit missing'; end if;
  if exists(select 1 from app.uploads where storage_key<>
    'workspaces/'||workspace_id||'/uploads/'||id||'/original') then
    raise exception 'opaque upload path backfill failed'; end if;
end $$;
insert into storage.objects(bucket_id,name) values('millscope-private','workspaces/example');
set role ordinary;
do $$ begin
  if (select count(*) from storage.objects where bucket_id='millscope-private')<>0 then
    raise exception 'direct private object read allowed'; end if;
  begin
    insert into storage.objects(bucket_id,name) values('millscope-private','unscoped');
    raise exception 'direct private object write allowed';
  exception when others then
    if sqlerrm='direct private object write allowed' then raise; end if;
  end;
end $$;
reset role;

update app.sessions set active_workspace_id='10000000-0000-4000-8000-000000000001'
  where session_id='90000000-0000-4000-8000-000000000003';
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id,storage_key,
  expected_mime,expected_bytes) values
 ('60000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003',
  '50000000-0000-4000-8000-000000000002',
  'workspaces/10000000-0000-4000-8000-000000000001/uploads/60000000-0000-4000-8000-000000000002/original',
  'image/png',100);
do $$ begin
  begin
    insert into app.uploads(workspace_id,plant_id,created_by,inspection_id,storage_key,
      expected_mime,expected_bytes) values
      ('10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001',
       '00000000-0000-4000-8000-000000000003','50000000-0000-4000-8000-000000000002',
       'user-file-name.png','image/png',100);
    raise exception 'nonopaque path accepted';
  exception when others then if sqlerrm='nonopaque path accepted' then raise; end if; end;
  begin
    insert into app.uploads(id,workspace_id,plant_id,created_by,inspection_id,storage_key,
      expected_mime,expected_bytes) values
      ('60000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001',
       '40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003',
       '50000000-0000-4000-8000-000000000001',
       'workspaces/10000000-0000-4000-8000-000000000001/uploads/60000000-0000-4000-8000-000000000003/original',
       'image/png',100);
    raise exception 'other creator inspection accepted';
  exception when others then if sqlerrm='other creator inspection accepted' then raise; end if; end;
  begin
    update app.uploads set state='verified' where id='60000000-0000-4000-8000-000000000002';
    raise exception 'unvalidated upload verified';
  exception when others then if sqlerrm='unvalidated upload verified' then raise; end if; end;
end $$;
reset role;

update app.uploads set state='verified',actual_mime='image/png',actual_bytes=100,
  content_sha256=repeat('0',64),width=100,height=100,verified_at=now()
  where id='60000000-0000-4000-8000-000000000002';
do $$ begin
  begin
    update app.uploads set storage_key='changed' where id='60000000-0000-4000-8000-000000000002';
    raise exception 'completed upload mutated';
  exception when others then if sqlerrm='completed upload mutated' then raise; end if; end;
end $$;
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
do $$ begin
  if (select count(*) from app.uploads where workspace_id='10000000-0000-4000-8000-000000000001')<>1 then
    raise exception 'member upload visibility wrong'; end if;
end $$;
reset role;
update app.sessions set active_workspace_id='10000000-0000-4000-8000-000000000002'
  where session_id='90000000-0000-4000-8000-000000000003';
set role ordinary;
select set_config('app.actor_id','00000000-0000-4000-8000-000000000003',false);
select set_config('app.session_id','90000000-0000-4000-8000-000000000003',false);
do $$ begin
  if (select count(*) from app.uploads)<>0 then raise exception 'upload leaked across selected companies'; end if;
end $$;
reset role;
