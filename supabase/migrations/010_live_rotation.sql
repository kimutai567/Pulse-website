alter table public.contributions
  add column rotation_amount numeric(12, 2),
  add column savings_amount numeric(12, 2),
  add constraint contributions_allocation_consistency check (
    (rotation_amount is null and savings_amount is null)
    or (
      rotation_amount is not null
      and savings_amount is not null
      and rotation_amount >= 0
      and savings_amount >= 0
      and rotation_amount + savings_amount = amount
    )
  );

create function public.allocate_weekly_contribution()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  previously_submitted numeric(12, 2);
  previously_allocated_savings numeric(12, 2);
begin
  if new.contribution_type = 'WEEKLY' then
    select
      coalesce(sum(contributions.amount), 0),
      coalesce(sum(contributions.savings_amount), 0)
    into previously_submitted, previously_allocated_savings
    from public.contributions
    where contributions.circle_id = new.circle_id
      and contributions.member_id = new.member_id
      and contributions.contribution_year = new.contribution_year
      and contributions.week_number = new.week_number
      and contributions.contribution_type = 'WEEKLY'
      and contributions.status <> 'REJECTED'
      and contributions.rotation_amount is not null;

    new.savings_amount := round((previously_submitted + new.amount) / 6, 2)
      - previously_allocated_savings;
    new.rotation_amount := new.amount - new.savings_amount;
  elsif new.contribution_type = 'RESERVE' then
    new.savings_amount := new.amount;
    new.rotation_amount := 0;
  else
    new.savings_amount := null;
    new.rotation_amount := null;
  end if;
  return new;
end;
$$;

create trigger allocate_weekly_contribution
  before insert
  on public.contributions
  for each row execute function public.allocate_weekly_contribution();

alter table public.rotation_payouts
  add column payout_date date;

drop policy "Accountants can manage rotation payouts" on public.rotation_payouts;

revoke insert, update, delete on public.rotation_payouts from public, anon, authenticated;
grant select on public.rotation_payouts to authenticated;

create or replace function public.submit_contribution(
  target_circle uuid,
  contribution_amount numeric,
  transaction_reference text,
  sender_phone text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_contribution_id uuid;
  normalized_reference text := upper(btrim(transaction_reference));
  normalized_phone text := btrim(sender_phone);
  contribution_timestamp timestamp := now() at time zone 'Africa/Nairobi';
  contribution_year_value integer;
  contribution_week_value integer;
  weekly_due numeric(12, 2);
  already_submitted numeric(12, 2);
begin
  if auth.uid() is null then
    raise exception 'Authentication is required to submit a contribution.';
  end if;
  if not public.is_circle_member(target_circle) then
    raise exception 'You must be a member of this circle to submit a contribution.';
  end if;
  if contribution_amount is null
    or contribution_amount <= 0
    or contribution_amount > 9999999999.99
    or contribution_amount::text = 'NaN'
    or contribution_amount <> round(contribution_amount, 2) then
    raise exception 'Enter a valid contribution amount.';
  end if;
  if normalized_reference is null
    or length(normalized_reference) < 1
    or length(normalized_reference) > 32
    or normalized_reference !~ '^[A-Z0-9]+$' then
    raise exception 'Enter a valid payment transaction reference.';
  end if;
  if normalized_phone is null
    or length(normalized_phone) < 6
    or length(normalized_phone) > 32
    or normalized_phone !~ '^[+0-9 ()-]+$' then
    raise exception 'Enter a valid sender phone number.';
  end if;

  select circles.weekly_contribution
  into weekly_due
  from public.circles
  where circles.id = target_circle;
  if not found or weekly_due is null or weekly_due <= 0 then
    raise exception 'The circle weekly contribution amount is not configured.';
  end if;

  perform 1
  from public.profiles
  where id = auth.uid()
  for update;

  contribution_year_value := extract(isoyear from contribution_timestamp)::integer;
  contribution_week_value := extract(week from contribution_timestamp)::integer;

  select coalesce(sum(contributions.amount), 0)
  into already_submitted
  from public.contributions
  where contributions.circle_id = target_circle
    and contributions.member_id = auth.uid()
    and contributions.contribution_year = contribution_year_value
    and contributions.week_number = contribution_week_value
    and contributions.contribution_type = 'WEEKLY'
    and contributions.status <> 'REJECTED';

  if already_submitted + contribution_amount > weekly_due then
    raise exception 'Your verified and pending payments already total KES %. The weekly contribution is KES %.',
      already_submitted,
      weekly_due;
  end if;

  insert into public.contributions (
    circle_id,
    member_id,
    contribution_year,
    week_number,
    contribution_type,
    amount,
    status
  )
  values (
    target_circle,
    auth.uid(),
    contribution_year_value,
    contribution_week_value,
    'WEEKLY',
    contribution_amount,
    'PENDING'
  )
  returning id into new_contribution_id;

  insert into public.contribution_payment_details (
    contribution_id,
    circle_id,
    member_id,
    payment_reference,
    payment_phone
  )
  values (
    new_contribution_id,
    target_circle,
    auth.uid(),
    normalized_reference,
    normalized_phone
  );

  return new_contribution_id;
end;
$$;

revoke all on function public.submit_contribution(uuid, numeric, text, text) from public, anon;
grant execute on function public.submit_contribution(uuid, numeric, text, text) to authenticated;

create function public.configure_rotation_schedule(
  target_circle uuid,
  recipient_order uuid[],
  first_payout_date date
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  member_count integer;
  ordered_count integer;
  weekly_due numeric(12, 2);
begin
  if auth.uid() is null
    or not public.has_circle_role(target_circle, array['SYSTEM_ADMIN']) then
    raise exception 'Only a circle system admin can configure the rotation.';
  end if;

  perform 1
  from public.circles
  where id = target_circle
  for update;
  if not found then
    raise exception 'Circle not found.';
  end if;

  select circles.weekly_contribution
  into weekly_due
  from public.circles
  where circles.id = target_circle;
  if weekly_due <> 1200 then
    raise exception 'Set the circle weekly contribution to KES 1,200 before configuring the rotation.';
  end if;

  if first_payout_date is null or first_payout_date < current_date then
    raise exception 'Choose a first payout date today or later.';
  end if;

  select count(*)
  into member_count
  from public.circle_members
  where circle_id = target_circle;

  if member_count = 0 or recipient_order is null
    or cardinality(recipient_order) <> member_count then
    raise exception 'The payout order must include every current circle member exactly once.';
  end if;

  select count(distinct selected.member_id)
  into ordered_count
  from unnest(recipient_order) as selected(member_id);
  if ordered_count <> member_count
    or exists (
      select 1
      from unnest(recipient_order) as selected(member_id)
      where not exists (
        select 1
        from public.circle_members
        where circle_members.circle_id = target_circle
          and circle_members.user_id = selected.member_id
      )
    ) then
    raise exception 'The payout order must include every current circle member exactly once.';
  end if;

  if exists (
    select 1
    from public.rotation_payouts
    where circle_id = target_circle
      and status <> 'SCHEDULED'
  ) then
    raise exception 'The rotation order cannot be changed after a payout has started.';
  end if;

  delete from public.rotation_payouts
  where circle_id = target_circle;

  insert into public.rotation_payouts (
    circle_id,
    member_id,
    cycle_number,
    week_number,
    amount,
    status,
    payout_date
  )
  select
    target_circle,
    ordered.member_id,
    ordered.ordinal_position::integer,
    extract(week from first_payout_date + ((ordered.ordinal_position - 1)::integer * 7))::integer,
    member_count * 1000,
    'SCHEDULED',
    first_payout_date + ((ordered.ordinal_position - 1)::integer * 7)
  from unnest(recipient_order) with ordinality as ordered(member_id, ordinal_position);

  insert into public.audit_logs (circle_id, actor_id, action, entity_type, metadata)
  values (
    target_circle,
    auth.uid(),
    'ROTATION_SCHEDULE_CONFIGURED',
    'ROTATION',
    jsonb_build_object(
      'first_payout_date', first_payout_date,
      'member_count', member_count,
      'recipient_order', to_jsonb(recipient_order),
      'payout_per_member', 1000
    )
  );
end;
$$;

revoke all on function public.configure_rotation_schedule(uuid, uuid[], date) from public, anon;
grant execute on function public.configure_rotation_schedule(uuid, uuid[], date) to authenticated;

create function public.mark_rotation_payout_paid(target_payout uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  payout_record public.rotation_payouts%rowtype;
  participant_count integer;
begin
  if auth.uid() is null then
    raise exception 'Authentication is required to record a payout.';
  end if;

  select *
  into payout_record
  from public.rotation_payouts
  where id = target_payout
  for update;
  if not found then
    raise exception 'Rotation payout not found.';
  end if;
  if not public.has_circle_role(payout_record.circle_id, array['ACCOUNTANT', 'SYSTEM_ADMIN']) then
    raise exception 'Accountant access is required to record a rotation payout.';
  end if;
  if payout_record.status <> 'SCHEDULED' then
    raise exception 'This rotation payout has already been processed.';
  end if;
  if payout_record.payout_date is null or payout_record.payout_date > current_date then
    raise exception 'This payout is not due yet.';
  end if;

  select count(distinct member_id)
  into participant_count
  from public.rotation_payouts
  where circle_id = payout_record.circle_id;

  if participant_count = 0 or payout_record.amount <> participant_count * 1000 then
    raise exception 'The saved payout amount does not match the circle rotation.';
  end if;

  if exists (
    select 1
    from (
      select
        participants.member_id,
        coalesce(sum(contributions.amount), 0) as verified_total,
        coalesce(sum(contributions.rotation_amount), 0) as verified_rotation
      from (
        select distinct rotation_payouts.member_id
        from public.rotation_payouts
        where rotation_payouts.circle_id = payout_record.circle_id
      ) as participants
      left join public.contributions
        on contributions.circle_id = payout_record.circle_id
        and contributions.member_id = participants.member_id
        and contributions.contribution_type = 'WEEKLY'
        and contributions.status = 'VERIFIED'
        and contributions.contribution_year = extract(isoyear from payout_record.payout_date)::integer
        and contributions.week_number = extract(week from payout_record.payout_date)::integer
      group by participants.member_id
    ) as funding
    where funding.verified_total < 1200
      or funding.verified_rotation < 1000
  ) then
    raise exception 'Each scheduled member, including the recipient, must have KES 1,200 in verified weekly contributions (KES 1,000 rotation and KES 200 savings) for this payout week.';
  end if;

  update public.rotation_payouts
  set status = 'PAID'
  where id = target_payout;

  insert into public.audit_logs (circle_id, actor_id, action, entity_type, entity_id, metadata)
  values (
    payout_record.circle_id,
    auth.uid(),
    'ROTATION_PAYOUT_RECORDED',
    'ROTATION_PAYOUT',
    payout_record.id,
    jsonb_build_object(
      'member_id', payout_record.member_id,
      'cycle_number', payout_record.cycle_number,
      'amount', payout_record.amount,
      'payout_date', payout_record.payout_date
    )
  );
end;
$$;

revoke all on function public.mark_rotation_payout_paid(uuid) from public, anon;
grant execute on function public.mark_rotation_payout_paid(uuid) to authenticated;
