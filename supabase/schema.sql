create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  role text not null default 'student' check (role in ('student', 'teacher')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Profiles are viewable by owner"
on public.profiles
for select
using (auth.uid() = id);

create policy "Teacher profiles are viewable by authenticated users"
on public.profiles
for select
to authenticated
using (role = 'teacher' or auth.uid() = id);

create policy "Profiles are insertable by owner"
on public.profiles
for insert
with check (auth.uid() = id);

create policy "Profiles are updatable by owner"
on public.profiles
for update
using (auth.uid() = id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  desired_role text;
  desired_name text;
begin
  desired_role := coalesce(new.raw_user_meta_data->>'role', 'student');
  if desired_role not in ('student', 'teacher') then
    desired_role := 'student';
  end if;
  desired_name := nullif(trim(coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', '')), '');

  insert into public.profiles (id, email, display_name, role)
  values (new.id, new.email, desired_name, desired_role)
  on conflict (id) do update
  set email = excluded.email,
      display_name = coalesce(excluded.display_name, public.profiles.display_name),
      role = excluded.role,
      updated_at = now();

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute procedure public.handle_new_user();

create extension if not exists pgcrypto;

create table if not exists public.consult_requests (
  id uuid primary key default gen_random_uuid(),
  tutor_id uuid not null references public.profiles (id) on delete cascade,
  tutor_name text,
  student_id uuid not null references auth.users (id) on delete cascade,
  student_email text,
  student_name text,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.consult_requests enable row level security;

create policy "Students can create consult requests"
on public.consult_requests
for insert
to authenticated
with check (auth.uid() = student_id);

create policy "Participants can view consult requests"
on public.consult_requests
for select
to authenticated
using (auth.uid() = student_id or auth.uid() = tutor_id);

create policy "Tutors can update consult request status"
on public.consult_requests
for update
to authenticated
using (auth.uid() = tutor_id)
with check (auth.uid() = tutor_id);
