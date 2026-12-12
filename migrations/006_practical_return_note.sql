-- Manus creative return V2, implemented by Lance/Zero on the existing journal.
-- A user-kept, task-specific note is not an outcome or current availability.
begin;
create or replace function public.journal_practical_note(p_user uuid, p_journal uuid, p_task_label text, p_note text, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; prev public.journal_entry; e public.journal_entry; label text; note text;
begin
 label := btrim(coalesce(p_task_label,'')); note := btrim(coalesce(p_note,''));
 if length(label)<1 or length(label)>120 or length(note)>280 or p_idempotency_key is null or length(btrim(p_idempotency_key))<1 or length(p_idempotency_key)>200 then
  return jsonb_build_object('ok',false,'error','invalid_request');
 end if;
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=p_idempotency_key;
 if found then return jsonb_build_object('ok',true,'entry',to_jsonb(e),'replayed',true); end if;
 select * into prev from public.journal_entry where journal_id=p_journal and user_id=p_user and kind='note' and payload->>'purpose'='practical_return' order by created_at desc,id desc limit 1;
 insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
 values(p_journal,p_user,'note',note,jsonb_build_object('purpose','practical_return','active',length(note)>0,'task_label',label,'task_key',lower(regexp_replace(label,'\s+',' ','g'))),prev.id,p_idempotency_key) returning * into e;
 return jsonb_build_object('ok',true,'entry',to_jsonb(e),'replayed',false);
end $$;

create or replace function public.journal_context(p_user uuid, p_check uuid, p_task_label text) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare found_note jsonb; label text;
begin
 if not exists(select 1 from public.pilot_checks where id=p_check and user_id=p_user) then
  return jsonb_build_object('ok',false,'error','not_found');
 end if;
 label := lower(regexp_replace(btrim(coalesce(p_task_label,'')),'\s+',' ','g'));
 if length(label)>120 then return jsonb_build_object('ok',false,'error','invalid_request'); end if;
 if length(label)=0 then return jsonb_build_object('ok',true,'context',null); end if;
 select jsonb_build_object('journalId',h.id,'checkId',h.check_id,'note',e.value,'taskLabel',e.payload->>'task_label','recordedAt',e.created_at)
 into found_note
 from public.journal_header h
 cross join lateral (
  select n.* from public.journal_entry n where n.journal_id=h.id and n.user_id=p_user and n.kind='note' and n.payload->>'purpose'='practical_return' order by n.created_at desc,n.id desc limit 1
 ) e
 where h.user_id=p_user and h.check_id<>p_check and e.payload->>'active'='true' and e.payload->>'task_key'=label
 order by e.created_at desc,e.id desc limit 1;
 return jsonb_build_object('ok',true,'context',found_note);
end $$;
revoke all on function public.journal_practical_note(uuid,uuid,text,text,text), public.journal_context(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.journal_practical_note(uuid,uuid,text,text,text), public.journal_context(uuid,uuid,text) to service_role;
commit;
