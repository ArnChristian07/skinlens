-- 0021 · Scheduling enhancements
--
-- Addresses the 4 structural appointment-scheduling limits:
--   1. Per-clinic timezone (`clinics.timezone`, default 'Asia/Manila') instead of
--      hardcoding Asia/Manila in validation errors and notifications.
--   2. Configurable slot length (`clinics.slot_minutes`, default 30) used across
--      overlap, hold, and conflict checks.
--   3. 48-hour TTL on pending slot holds: unconfirmed `'requested'` rows stop
--      blocking other patients after 48 hours of inactivity, while staying in
--      the doctor's inbox.
--   4. Patient-initiated reschedule for upcoming confirmed (`scheduled`) visits:
--      moves the row back to `'requested'` with `scheduled_at = null`, releases
--      the old slot, validates the new preferred time, and notifies the doctor.
--
-- Safe to re-run (idempotent).

-- ── 1 & 2. Per-clinic timezone and slot length ──────────────────────────────
alter table public.clinics
  add column if not exists timezone text not null default 'Asia/Manila';

alter table public.clinics
  add column if not exists slot_minutes integer not null default 30;

alter table public.clinics drop constraint if exists clinics_slot_minutes_check;
alter table public.clinics
  add constraint clinics_slot_minutes_check
  check (slot_minutes between 10 and 120);

create or replace function public.clinic_timezone(p_clinic_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select c.timezone
      from public.clinics c
      where c.id = p_clinic_id
        and c.timezone is not null
        and exists (select 1 from pg_timezone_names n where n.name = c.timezone)
    ),
    'Asia/Manila'
  );
$$;

create or replace function public.clinic_slot_length(p_clinic_id uuid)
returns interval
language sql
stable
security definer
set search_path = public
as $$
  select make_interval(
    mins => coalesce(
      (select c.slot_minutes from public.clinics c where c.id = p_clinic_id),
      30
    )
  );
$$;

revoke execute on function public.clinic_timezone(uuid) from public, anon;
revoke execute on function public.clinic_slot_length(uuid) from public, anon;
grant execute on function public.clinic_timezone(uuid) to authenticated;
grant execute on function public.clinic_slot_length(uuid) to authenticated;

-- ── 3. Pending hold TTL (48 hours) ──────────────────────────────────────────
create or replace function public.appointment_hold_ttl()
returns interval
language sql
immutable
as $$ select interval '48 hours' $$;

-- ── Updated overlap & hold helpers (per-clinic slot length + 48h TTL) ───────
create or replace function public.appointment_doctor_busy(
  p_clinic_id uuid,
  p_doctor_id uuid,
  p_at timestamptz,
  p_exclude_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.appointments a
    where a.clinic_id = p_clinic_id
      and a.status = 'scheduled'
      and a.scheduled_at is not null
      and (p_exclude_id is null or a.id <> p_exclude_id)
      and (a.doctor_id = p_doctor_id or a.doctor_id is null)
      and a.scheduled_at > p_at - public.clinic_slot_length(p_clinic_id)
      and a.scheduled_at < p_at + public.clinic_slot_length(p_clinic_id)
  );
$$;

create or replace function public.appointment_doctor_held(
  p_clinic_id uuid,
  p_doctor_id uuid,
  p_at timestamptz,
  p_exclude_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.appointment_doctor_busy(p_clinic_id, p_doctor_id, p_at, p_exclude_id)
    or exists (
      select 1
      from public.appointments a
      where a.clinic_id = p_clinic_id
        and a.status = 'requested'
        and a.doctor_id = p_doctor_id
        and a.preferred_time is not null
        and coalesce(a.updated_at, a.created_at) > now() - public.appointment_hold_ttl()
        and (p_exclude_id is null or a.id <> p_exclude_id)
        and a.preferred_time > p_at - public.clinic_slot_length(p_clinic_id)
        and a.preferred_time < p_at + public.clinic_slot_length(p_clinic_id)
    );
$$;

create or replace function public.appointment_slot_held(
  p_clinic_id uuid,
  p_doctor_id uuid,
  p_at timestamptz,
  p_exclude_id uuid default null
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_doctors int;
  v_free int;
  v_unassigned int;
  v_slot_len interval := public.clinic_slot_length(p_clinic_id);
  v_hold_cutoff timestamptz := now() - public.appointment_hold_ttl();
begin
  if p_at is null then
    return false;
  end if;

  -- Active pending "first available" requests around this time — each needs a doctor.
  select count(*) into v_unassigned
  from public.appointments a
  where a.clinic_id = p_clinic_id
    and a.status = 'requested'
    and a.doctor_id is null
    and a.preferred_time is not null
    and coalesce(a.updated_at, a.created_at) > v_hold_cutoff
    and (p_exclude_id is null or a.id <> p_exclude_id)
    and a.preferred_time > p_at - v_slot_len
    and a.preferred_time < p_at + v_slot_len;

  select count(*) into v_doctors
  from public.doctors d
  where d.clinic_id = p_clinic_id and d.is_active = true;

  if v_doctors = 0 then
    -- No doctors listed yet: one visit per slot.
    return v_unassigned > 0 or exists (
      select 1 from public.appointments a
      where a.clinic_id = p_clinic_id
        and (p_exclude_id is null or a.id <> p_exclude_id)
        and (
          (a.status = 'scheduled'
            and a.scheduled_at > p_at - v_slot_len
            and a.scheduled_at < p_at + v_slot_len)
          or (a.status = 'requested'
            and coalesce(a.updated_at, a.created_at) > v_hold_cutoff
            and a.preferred_time > p_at - v_slot_len
            and a.preferred_time < p_at + v_slot_len)
        )
    );
  end if;

  if p_doctor_id is not null then
    if public.appointment_doctor_held(p_clinic_id, p_doctor_id, p_at, p_exclude_id) then
      return true;
    end if;
    -- Taking this doctor must still leave a doctor for every active pending
    -- "first available" request at this time.
    select count(*) into v_free
    from public.doctors d
    where d.clinic_id = p_clinic_id
      and d.is_active = true
      and d.user_id <> p_doctor_id
      and not public.appointment_doctor_held(p_clinic_id, d.user_id, p_at, p_exclude_id);
    return v_unassigned > v_free;
  end if;

  select count(*) into v_free
  from public.doctors d
  where d.clinic_id = p_clinic_id
    and d.is_active = true
    and not public.appointment_doctor_held(p_clinic_id, d.user_id, p_at, p_exclude_id);
  return v_unassigned >= v_free;
end $$;

revoke execute on function public.appointment_doctor_busy(uuid, uuid, timestamptz, uuid) from public, anon;
revoke execute on function public.appointment_doctor_held(uuid, uuid, timestamptz, uuid) from public, anon;
revoke execute on function public.appointment_slot_held(uuid, uuid, timestamptz, uuid) from public, anon;
grant execute on function public.appointment_doctor_busy(uuid, uuid, timestamptz, uuid) to authenticated;
grant execute on function public.appointment_doctor_held(uuid, uuid, timestamptz, uuid) to authenticated;
grant execute on function public.appointment_slot_held(uuid, uuid, timestamptz, uuid) to authenticated;

create or replace function public.get_taken_slots(
  p_clinic_id uuid,
  p_doctor_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_exclude_id uuid default null
)
returns setof timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select distinct t.at
  from (
    select a.scheduled_at as at
    from public.appointments a
    where a.clinic_id = p_clinic_id and a.status = 'scheduled'
    union
    select a.preferred_time
    from public.appointments a
    where a.clinic_id = p_clinic_id and a.status = 'requested'
      and coalesce(a.updated_at, a.created_at) > now() - public.appointment_hold_ttl()
      and (p_exclude_id is null or a.id <> p_exclude_id)
  ) t
  where auth.uid() is not null
    and t.at is not null
    and t.at >= p_from - public.clinic_slot_length(p_clinic_id)
    and t.at <= p_to + public.clinic_slot_length(p_clinic_id)
    and p_to - p_from <= interval '62 days'
    and public.appointment_slot_held(p_clinic_id, p_doctor_id, t.at, p_exclude_id)
  order by 1;
$$;

revoke execute on function public.get_taken_slots(uuid, uuid, timestamptz, timestamptz, uuid) from public, anon;
grant execute on function public.get_taken_slots(uuid, uuid, timestamptz, timestamptz, uuid) to authenticated;

-- ── 4. Write guard: patient reschedule of upcoming scheduled visits + clinic TZ ──
create or replace function public.guard_appointment_write()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_is_doctor boolean;
  v_doctor_ok boolean;
  v_patient_ok boolean;
  v_new_slot boolean;
  v_slot_mins int;
  v_rescheduling_scheduled boolean;
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  -- Serialize slot decisions per clinic so two concurrent writes can't both
  -- see the slot as free.
  perform pg_advisory_xact_lock(hashtextextended('appt-slot:' || new.clinic_id::text, 0));

  if tg_op = 'INSERT' then
    -- Patients can only REQUEST a visit; doctors set the schedule.
    if new.patient_id = v_uid then
      new.status := 'requested';
      new.scheduled_at := null;
      if new.report_pdf_path is not null
         and split_part(regexp_replace(new.report_pdf_path, '^/*(reports/)?', ''), '/', 1) <> v_uid::text then
        raise exception 'Reports must come from your own folder.' using errcode = '42501';
      end if;
      if new.preferred_time is not null then
        if new.preferred_time <= now() then
          raise exception 'That time has already passed — please pick a later date & time.';
        end if;
        if public.appointment_slot_taken(new.clinic_id, new.doctor_id, new.preferred_time, null) then
          raise exception 'That time is already booked — please pick another date & time.';
        end if;
      end if;
    end if;
    return new;
  end if;

  -- ── UPDATE ──
  if old.status in ('completed', 'cancelled', 'declined')
     and new.status is distinct from old.status then
    raise exception 'This appointment is already closed and can''t be changed.';
  end if;

  v_is_doctor := exists (
    select 1 from public.doctors d
    where d.user_id = v_uid
      and d.is_active = true
      and d.clinic_id = old.clinic_id
  );

  -- Doctor: may change status / scheduled_at, and claim (or release) the visit.
  v_doctor_ok := v_is_doctor
    and new.patient_id is not distinct from old.patient_id
    and new.clinic_id is not distinct from old.clinic_id
    and new.report_pdf_path is not distinct from old.report_pdf_path
    and new.preferred_time is not distinct from old.preferred_time
    and new.created_at is not distinct from old.created_at
    and (new.doctor_id is not distinct from old.doctor_id
         or new.doctor_id is null
         or new.doctor_id = v_uid)
    and (
      new.status = old.status
      or (old.status in ('requested', 'needs_reschedule') and new.status in ('scheduled', 'declined'))
      or (old.status = 'scheduled' and new.status in ('completed', 'cancelled'))
    );

  v_rescheduling_scheduled := old.status = 'scheduled'
    and new.status = 'requested'
    and new.scheduled_at is null
    and new.preferred_time is not null
    and new.preferred_time is distinct from old.scheduled_at
    and (old.scheduled_at is null or old.scheduled_at > now());

  -- Patient: may cancel, attach a report from their own folder, pick a new
  -- preferred time while pending, or request a reschedule for an upcoming confirmed visit.
  v_patient_ok := old.patient_id = v_uid
    and new.patient_id is not distinct from old.patient_id
    and new.clinic_id is not distinct from old.clinic_id
    and new.doctor_id is not distinct from old.doctor_id
    and new.created_at is not distinct from old.created_at
    and (new.scheduled_at is not distinct from old.scheduled_at or v_rescheduling_scheduled)
    and (new.preferred_time is not distinct from old.preferred_time
         or old.status in ('requested', 'needs_reschedule')
         or v_rescheduling_scheduled)
    and (
      new.status = old.status
      or new.status = 'cancelled'
      or (old.status = 'needs_reschedule' and new.status = 'requested'
          and new.preferred_time is distinct from old.preferred_time)
      or v_rescheduling_scheduled
    )
    and (new.report_pdf_path is not distinct from old.report_pdf_path
         or new.report_pdf_path is null
         or split_part(regexp_replace(new.report_pdf_path, '^/*(reports/)?', ''), '/', 1) = v_uid::text);

  if not (v_doctor_ok or v_patient_ok) then
    raise exception 'You are not allowed to make that change to this appointment.'
      using errcode = '42501';
  end if;

  -- Schedule validation: confirming or moving a visit.
  v_new_slot := new.status = 'scheduled'
    and (old.status <> 'scheduled' or new.scheduled_at is distinct from old.scheduled_at);
  if v_new_slot then
    if new.scheduled_at is null then
      raise exception 'Pick a date & time for this visit.';
    end if;
    if new.scheduled_at <= now() then
      raise exception 'That time has already passed — please pick a later date & time.';
    end if;
    if public.appointment_doctor_busy(new.clinic_id, coalesce(new.doctor_id, v_uid), new.scheduled_at, new.id) then
      select coalesce(c.slot_minutes, 30) into v_slot_mins
      from public.clinics c where c.id = new.clinic_id;
      raise exception 'You already have a visit within % minutes of that time — pick a different date & time.',
        coalesce(v_slot_mins, 30);
    end if;
  end if;

  -- Mark as done: only once the visit time has arrived.
  if new.status = 'completed' and old.status <> 'completed' then
    if old.scheduled_at is null or now() < old.scheduled_at then
      raise exception 'This visit can only be marked done from %.',
        to_char(old.scheduled_at at time zone public.clinic_timezone(old.clinic_id), 'Mon FMDD, FMHH12:MI AM');
    end if;
    if new.scheduled_at is distinct from old.scheduled_at then
      raise exception 'You can''t change the visit time while completing it.';
    end if;
  end if;

  -- Patient picked a new time (including rescheduling a confirmed visit).
  if (new.preferred_time is distinct from old.preferred_time or v_rescheduling_scheduled)
     and new.preferred_time is not null then
    if new.preferred_time <= now() then
      raise exception 'That time has already passed — please pick a later date & time.';
    end if;
    if public.appointment_slot_taken(new.clinic_id, new.doctor_id, new.preferred_time, new.id) then
      raise exception 'That time is already booked — please pick another date & time.';
    end if;
  end if;

  return new;
end $$;

-- ── Booking rules guard (0018 update: slot length + scheduled reschedule) ───
create or replace function public.guard_appointment_booking_rules()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_new_time boolean;
  v_assigned_active boolean;
  v_rescheduling_scheduled boolean;
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  -- ── 1. patient: one pending request per clinic, no overlapping times ──
  if new.patient_id = v_uid then
    perform pg_advisory_xact_lock(hashtextextended('appt-patient:' || v_uid::text, 0));

    v_rescheduling_scheduled := tg_op = 'UPDATE'
      and old.status = 'scheduled'
      and new.status = 'requested';

    if (tg_op = 'INSERT' or v_rescheduling_scheduled) and exists (
      select 1 from public.appointments a
      where a.patient_id = v_uid
        and a.clinic_id = new.clinic_id
        and a.id <> new.id
        and a.status in ('requested', 'needs_reschedule')
    ) then
      raise exception 'You already have a pending request at this clinic — wait for the doctor or cancel it first.';
    end if;

    v_new_time := new.preferred_time is not null
      and (tg_op = 'INSERT'
           or v_rescheduling_scheduled
           or (new.status in ('requested', 'needs_reschedule')
               and new.preferred_time is distinct from old.preferred_time));

    if v_new_time and exists (
      select 1 from public.appointments a
      where a.patient_id = v_uid
        and a.id <> new.id
        and (
          (a.status = 'scheduled'
            and a.scheduled_at > new.preferred_time - greatest(public.clinic_slot_length(a.clinic_id), public.clinic_slot_length(new.clinic_id))
            and a.scheduled_at < new.preferred_time + greatest(public.clinic_slot_length(a.clinic_id), public.clinic_slot_length(new.clinic_id)))
          or (a.status in ('requested', 'needs_reschedule')
            and a.preferred_time > new.preferred_time - greatest(public.clinic_slot_length(a.clinic_id), public.clinic_slot_length(new.clinic_id))
            and a.preferred_time < new.preferred_time + greatest(public.clinic_slot_length(a.clinic_id), public.clinic_slot_length(new.clinic_id)))
        )
    ) then
      raise exception 'You already have another visit or request around that time — pick a different date & time.';
    end if;

    if v_new_time then
      perform pg_advisory_xact_lock(hashtextextended('appt-slot:' || new.clinic_id::text, 0));
      if public.appointment_slot_held(
           new.clinic_id, new.doctor_id, new.preferred_time,
           case when tg_op = 'UPDATE' then new.id else null end) then
        raise exception 'Another patient already asked for that time — please pick another date & time.';
      end if;
    end if;
  end if;

  -- ── 2. doctor: hands off another doctor's request ──
  if tg_op = 'UPDATE'
     and old.patient_id is distinct from v_uid
     and old.doctor_id is not null
     and old.doctor_id <> v_uid
     and (
       new.doctor_id is distinct from old.doctor_id
       or (old.status in ('requested', 'needs_reschedule') and new.status = 'scheduled')
     ) then
    v_assigned_active := exists (
      select 1 from public.doctors d
      where d.user_id = old.doctor_id
        and d.clinic_id = old.clinic_id
        and d.is_active = true
    );
    if v_assigned_active then
      raise exception 'This request is for another doctor at your clinic — only they can schedule it.'
        using errcode = '42501';
    end if;
  end if;

  return new;
end $$;

-- ── Conflict bump uses clinic_slot_length ───────────────────────────────────
create or replace function public.bump_conflicting_requests()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.appointments b
  set status = 'needs_reschedule'
  where b.clinic_id = new.clinic_id
    and b.id <> new.id
    and b.status = 'requested'
    and b.preferred_time is not null
    and b.preferred_time > new.scheduled_at - public.clinic_slot_length(new.clinic_id)
    and b.preferred_time < new.scheduled_at + public.clinic_slot_length(new.clinic_id)
    and (
      (b.doctor_id is not null and b.doctor_id is not distinct from new.doctor_id)
      or (b.doctor_id is null
          and public.appointment_slot_taken(b.clinic_id, null, b.preferred_time, b.id))
    );
  return null;
end $$;

-- ── Timezone-aware notifications + confirmed-visit reschedule notice ────────
drop function if exists public.notification_when(timestamptz);
create or replace function public.notification_when(
  p_at timestamptz,
  p_tz text default 'Asia/Manila'
)
returns text
language sql
immutable
as $$
  select to_char(
    p_at at time zone coalesce(nullif(trim(p_tz), ''), 'Asia/Manila'),
    'Mon FMDD, FMHH12:MI AM'
  )
$$;

create or replace function public.notify_appointment_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_doctor_name text;
  v_patient_name text;
  v_clinic_name text;
  v_tz text;
  v_when text;
  v_doc record;
  v_repick boolean;
  v_reschedule boolean;
begin
  select c.name into v_clinic_name from public.clinics c where c.id = new.clinic_id;
  v_tz := public.clinic_timezone(new.clinic_id);
  v_patient_name := coalesce(nullif(trim(new.patient_name), ''), 'A patient');

  -- ── doctor side: a new request, a re-picked time, or a confirmed reschedule ──
  v_repick := tg_op = 'UPDATE'
    and old.status = 'needs_reschedule'
    and new.status = 'requested';
  v_reschedule := tg_op = 'UPDATE'
    and old.status = 'scheduled'
    and new.status = 'requested';

  if (tg_op = 'INSERT' and new.status = 'requested') or v_repick or v_reschedule then
    v_when := case when new.preferred_time is not null
      then ' for ' || public.notification_when(new.preferred_time, v_tz) else '' end;

    for v_doc in
      select d.user_id
      from public.doctors d
      where d.clinic_id = new.clinic_id
        and d.is_active = true
        and (new.doctor_id is null or d.user_id = new.doctor_id)
    loop
      if v_reschedule then
        perform public.push_notification(
          'apptreq-' || new.id || '-' || v_doc.user_id || '-resched-'
            || coalesce(extract(epoch from new.preferred_time)::bigint::text, '0'),
          v_doc.user_id,
          'appointment_request',
          'Reschedule requested',
          v_patient_name || ' asked to move their '
            || coalesce(public.notification_when(old.scheduled_at, v_tz), 'confirmed')
            || ' visit to '
            || coalesce(public.notification_when(new.preferred_time, v_tz), 'a new time') || '.',
          new.id
        );
      elsif v_repick then
        perform public.push_notification(
          'apptreq-' || new.id || '-' || v_doc.user_id || '-t'
            || coalesce(extract(epoch from new.preferred_time)::bigint::text, '0'),
          v_doc.user_id,
          'appointment_request',
          'New time requested',
          v_patient_name || ' picked a new time' || v_when || ' after their first choice was booked.',
          new.id
        );
      else
        perform public.push_notification(
          'apptreq-' || new.id || '-' || v_doc.user_id,
          v_doc.user_id,
          'appointment_request',
          'New appointment request',
          v_patient_name || ' requested a visit'
            || case when new.doctor_id is not null then ' with you'
                    else ' at ' || coalesce(v_clinic_name, 'your clinic') end
            || v_when || '.',
          new.id
        );
      end if;
    end loop;
  end if;

  if tg_op <> 'UPDATE' then
    return null;
  end if;

  -- ── patient side: the clinic answered ──
  select coalesce(nullif(trim(d.display_name), ''), v_clinic_name, 'The clinic')
    into v_doctor_name
  from public.doctors d
  where d.user_id = new.doctor_id;
  v_doctor_name := coalesce(v_doctor_name, v_clinic_name, 'The clinic');

  if new.status is distinct from old.status then
    if new.status = 'scheduled' then
      perform public.push_notification(
        'apptrepl-' || new.id || '-scheduled',
        new.patient_id, 'appointment_reply', 'Visit confirmed',
        v_doctor_name || ' scheduled your visit for '
          || coalesce(public.notification_when(new.scheduled_at, v_tz), 'a confirmed time') || '.',
        new.id
      );
    elsif new.status = 'declined' then
      perform public.push_notification(
        'apptrepl-' || new.id || '-declined',
        new.patient_id, 'appointment_reply', 'Request declined',
        v_doctor_name || ' declined your visit request. Book another clinic from the map.',
        new.id
      );
    elsif new.status = 'completed' then
      perform public.push_notification(
        'apptrepl-' || new.id || '-completed',
        new.patient_id, 'appointment_reply', 'Visit completed',
        v_doctor_name || ' marked your visit as complete.',
        new.id
      );
    elsif new.status = 'needs_reschedule' then
      perform public.push_notification(
        'apptrepl-' || new.id || '-bumped-'
          || coalesce(extract(epoch from new.preferred_time)::bigint::text, '0'),
        new.patient_id, 'appointment_reply', 'Pick a new time',
        coalesce(public.notification_when(new.preferred_time, v_tz), 'The time you asked for')
          || ' was just booked by another patient. Open My Appointments to choose another schedule.',
        new.id
      );
    elsif new.status = 'cancelled' and old.status = 'scheduled'
          and auth.uid() is distinct from new.patient_id then
      perform public.push_notification(
        'apptrepl-' || new.id || '-cancelled',
        new.patient_id, 'appointment_reply', 'Visit cancelled',
        v_doctor_name || ' cancelled your visit. Book a new time from the map.',
        new.id
      );
    end if;
  elsif new.status = 'scheduled'
        and new.scheduled_at is distinct from old.scheduled_at
        and new.scheduled_at is not null then
    perform public.push_notification(
      'apptrepl-' || new.id || '-moved-' || extract(epoch from new.scheduled_at)::bigint::text,
      new.patient_id, 'appointment_reply', 'Visit moved',
      v_doctor_name || ' moved your visit to ' || public.notification_when(new.scheduled_at, v_tz) || '.',
      new.id
    );
  end if;

  return null;
end $$;

notify pgrst, 'reload schema';
