update public.circles
set weekly_contribution = 1200
where name = 'Upendo Circle'
  and weekly_contribution = 1000;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  new_circle uuid;
  invite record;
begin
  insert into public.profiles (id, full_name, phone)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'full_name', ''), split_part(coalesce(new.email, ''), '@', 1), 'Pulse member'),
    new.phone
  )
  on conflict (id) do nothing;

  if not exists (select 1 from public.circles) then
    insert into public.circles (name, description, weekly_contribution, created_by)
    values ('Upendo Circle', 'Community savings circle', 1200, new.id)
    returning id into new_circle;
    insert into public.circle_members (circle_id, user_id, role)
    values (new_circle, new.id, 'SYSTEM_ADMIN');
  else
    for invite in select circle_id, role from public.circle_invites where email = lower(new.email) loop
      insert into public.circle_members (circle_id, user_id, role)
      values (invite.circle_id, new.id, invite.role)
      on conflict do nothing;
    end loop;
    delete from public.circle_invites where email = lower(new.email);
  end if;

  return new;
end;
$$;
