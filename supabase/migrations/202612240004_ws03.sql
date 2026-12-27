-- WS-03: private storage, scoped upload intents, and verified asset metadata.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('millscope-private','millscope-private',false,16777216,
    array['image/jpeg','image/png','image/webp']::text[])
  on conflict(id) do update set public=false,file_size_limit=16777216,
    allowed_mime_types=array['image/jpeg','image/png','image/webp']::text[];
create policy millscope_private_no_direct_access on storage.objects as restrictive
  for all to anon,authenticated
  using(bucket_id<>'millscope-private') with check(bucket_id<>'millscope-private');

create table app.storage_policies (
  id integer primary key check(id=1),
  intent_ttl_seconds integer not null check(intent_ttl_seconds between 60 and 3600),
  download_ttl_seconds integer not null check(download_ttl_seconds between 1 and 300),
  max_bytes integer not null check(max_bytes between 1 and 16777216),
  min_dimension integer not null check(min_dimension between 1 and 4096),
  max_pixels integer not null check(max_pixels between 1 and 36000000),
  updated_by uuid references app.profiles(user_id),
  updated_at timestamptz not null default now()
);
insert into app.storage_policies(id,intent_ttl_seconds,download_ttl_seconds,max_bytes,min_dimension,max_pixels)
  values(1,900,60,16777216,64,36000000);
grant select on app.storage_policies to authenticated;

alter table app.uploads drop constraint uploads_state_check;
alter table app.uploads add constraint uploads_state_check check(state in ('pending','verified','rejected'));
alter table app.uploads add column storage_key text;
update app.uploads set storage_key='workspaces/'||workspace_id||'/uploads/'||id||'/original';
alter table app.uploads alter column storage_key set not null;
alter table app.uploads add constraint upload_opaque_path check(
  storage_key='workspaces/'||workspace_id||'/uploads/'||id||'/original');
create unique index upload_storage_key_unique on app.uploads(storage_key);
alter table app.uploads add column expected_mime text check(expected_mime in ('image/jpeg','image/png','image/webp'));
alter table app.uploads add column expected_bytes integer check(expected_bytes between 1 and 16777216);
alter table app.uploads add column intent_expires_at timestamptz not null default(now()+interval '15 minutes');
alter table app.uploads add column signed_upload_expires_at timestamptz;
alter table app.uploads add column actual_mime text check(actual_mime in ('image/jpeg','image/png','image/webp'));
alter table app.uploads add column actual_bytes integer check(actual_bytes between 1 and 16777216);
alter table app.uploads add column content_sha256 text check(content_sha256 ~ '^[0-9a-f]{64}$');
alter table app.uploads add column width integer check(width>0);
alter table app.uploads add column height integer check(height>0);
alter table app.uploads add column verified_at timestamptz;
alter table app.uploads add column rejected_at timestamptz;
alter table app.uploads add column rejection_reason text;
alter table app.uploads add column download_requires_mediation boolean not null default true;
alter table app.uploads add constraint upload_verification_complete check(
  state<>'verified' or (actual_mime is not null and actual_bytes is not null and content_sha256 is not null
    and width is not null and height is not null and verified_at is not null));
create function app.upload_metadata_immutable() returns trigger language plpgsql as $$
begin
  if new.inspection_id is distinct from old.inspection_id
    or new.storage_key is distinct from old.storage_key
    or new.expected_mime is distinct from old.expected_mime
    or new.expected_bytes is distinct from old.expected_bytes
    or new.intent_expires_at is distinct from old.intent_expires_at
    or new.download_requires_mediation is distinct from old.download_requires_mediation
  then raise exception 'Upload intent is immutable'; end if;
  if old.state<>'pending' and new is distinct from old then
    raise exception 'Completed upload is immutable'; end if;
  return new;
end $$;
create trigger upload_metadata_before_update before update on app.uploads
  for each row execute function app.upload_metadata_immutable();
create policy update_own_pending_upload on app.uploads for update to authenticated
  using(created_by=app.actor_id() and state='pending' and app.can_create_work(workspace_id,plant_id))
  with check(created_by=app.actor_id() and state in ('pending','verified','rejected')
    and app.can_create_work(workspace_id,plant_id));
grant insert on app.uploads to authenticated;
grant update(state,signed_upload_expires_at,actual_mime,actual_bytes,content_sha256,width,height,verified_at,
  rejected_at,rejection_reason) on app.uploads to authenticated;
